"""Parallel swarm orchestrator uniting auto-routing, batch scheduling, and isolated workers."""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Any

from backend.core.config import WorkbenchConfig
from backend.core.debug import DebugTracer, trace_span
from backend.core.errors import SwarmExecutionError
from backend.core.logging import bind_trace_context, get_logger, log_event
from backend.models.router import ModelRouter
from backend.shared.types import RoutingDecision, SubtaskResult, SubtaskSpec
from backend.shared.utils import new_id
from backend.swarm.events import SwarmEventBus
from backend.swarm.scheduler import ExecutionBatch, SwarmScheduler
from backend.swarm.worker import SwarmWorker, WorkerExecutor


@dataclass(slots=True)
class SwarmRunReport:
    """Aggregated summary and full debug payload for a completed swarm run."""

    trace_id: str
    task_id: str
    profile: str
    swap_policy: str
    results: list[SubtaskResult]
    batches: list[ExecutionBatch]
    status_counts: dict[str, int]
    escalations: int
    swap_count: int
    total_duration_ms: float
    spans: list[dict[str, Any]] = field(default_factory=list)
    events: list[dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        """Serialize the complete swarm run report for APIs, logs, and diagnostics."""
        return {
            "trace_id": self.trace_id,
            "task_id": self.task_id,
            "profile": self.profile,
            "swap_policy": self.swap_policy,
            "status_counts": dict(self.status_counts),
            "escalations": self.escalations,
            "swap_count": self.swap_count,
            "total_duration_ms": round(self.total_duration_ms, 3),
            "batches": [batch.to_dict() for batch in self.batches],
            "results": [result.to_dict() for result in self.results],
            "spans": list(self.spans),
            "events": list(self.events),
        }


class SwarmOrchestrator:
    """Coordinates autonomous routing, hardware-aware batching, and parallel execution."""

    def __init__(
        self,
        config: WorkbenchConfig,
        router: ModelRouter,
        *,
        scheduler: SwarmScheduler | None = None,
        event_bus: SwarmEventBus | None = None,
        tracer: DebugTracer | None = None,
        logger: logging.Logger | None = None,
    ) -> None:
        self.config = config
        self.router = router
        self.scheduler = scheduler or SwarmScheduler(config)
        self.event_bus = event_bus or SwarmEventBus(max_history=config.swarm.event_history_size)
        self.tracer = tracer or DebugTracer()
        self.logger = logger or get_logger("localcodex.swarm", level=config.log_level)
        self.worker = SwarmWorker(
            router,
            event_bus=self.event_bus,
            tracer=self.tracer,
            logger=self.logger,
        )

    def _validate_subtasks(self, subtasks: list[SubtaskSpec]) -> None:
        seen: set[str] = set()
        for item in subtasks:
            if item.id in seen:
                raise SwarmExecutionError(
                    f"Duplicate subtask id '{item.id}' in swarm run",
                    context={"subtask_id": item.id},
                )
            seen.add(item.id)

    def explain_plan(self, subtasks: list[SubtaskSpec]) -> dict[str, Any]:
        """Preview routing decisions, hardware-aware batches, and estimated swaps without inference."""
        self._validate_subtasks(subtasks)
        decisions: dict[str, RoutingDecision] = {
            item.id: self.router.effort_router.decide(item) for item in subtasks
        }
        batches = self.scheduler.plan_batches(subtasks, decisions)
        estimated_swaps = self.scheduler.estimate_model_swaps(batches, decisions)
        return {
            "profile": self.config.hardware.profile,
            "backend": self.config.hardware.backend.value,
            "swap_policy": self.config.hardware.swap_policy.value,
            "subtask_count": len(subtasks),
            "estimated_model_swaps": estimated_swaps,
            "decisions": {
                subtask_id: decision.to_dict() for subtask_id, decision in decisions.items()
            },
            "batches": [batch.to_dict() for batch in batches],
        }

    async def run(
        self,
        subtasks: list[SubtaskSpec],
        *,
        task_id: str | None = None,
        trace_id: str | None = None,
        executor: WorkerExecutor | None = None,
        max_workers: int | None = None,
    ) -> SwarmRunReport:
        """Route, batch, execute, and aggregate a list of ``SubtaskSpec`` items."""
        self._validate_subtasks(subtasks)
        resolved_trace_id = trace_id or new_id("trc")
        resolved_task_id = task_id or new_id("tsk")
        worker_limit = max(1, max_workers if max_workers is not None else self.config.swarm.max_workers)
        semaphore = asyncio.Semaphore(worker_limit)
        swaps_before = self.router.swap_count
        start_perf = time.perf_counter()

        with bind_trace_context(trace_id=resolved_trace_id, task_id=resolved_task_id):
            with trace_span(
                self.tracer,
                "swarm.run",
                trace_id=resolved_trace_id,
                metadata={
                    "task_id": resolved_task_id,
                    "subtask_count": len(subtasks),
                    "profile": self.config.hardware.profile,
                    "swap_policy": self.config.hardware.swap_policy.value,
                    "max_workers": worker_limit,
                },
            ):
                await self.event_bus.emit_swarm_started(
                    trace_id=resolved_trace_id,
                    task_id=resolved_task_id,
                    payload={
                        "profile": self.config.hardware.profile,
                        "swap_policy": self.config.hardware.swap_policy.value,
                        "subtask_count": len(subtasks),
                        "max_workers": worker_limit,
                    },
                )

                decisions: dict[str, RoutingDecision] = {}
                for item in subtasks:
                    decision = self.router.route(item)
                    decisions[item.id] = decision
                    await self.event_bus.emit_effort_routed(
                        trace_id=resolved_trace_id,
                        task_id=resolved_task_id,
                        payload={"subtask_id": item.id, **decision.to_dict()},
                    )

                batches = self.scheduler.plan_batches(subtasks, decisions)
                results_by_id: dict[str, SubtaskResult] = {}

                for batch in batches:
                    with trace_span(
                        self.tracer,
                        f"swarm.batch:{batch.batch_index}",
                        trace_id=resolved_trace_id,
                        metadata=batch.to_dict(),
                    ):
                        async def _run_bounded(spec: SubtaskSpec) -> SubtaskResult:
                            async with semaphore:
                                return await self.worker.run(
                                    spec,
                                    decisions[spec.id],
                                    trace_id=resolved_trace_id,
                                    task_id=resolved_task_id,
                                    executor=executor,
                                )

                        if batch.parallel and len(batch.subtasks) > 1:
                            batch_results = await asyncio.gather(
                                *(_run_bounded(spec) for spec in batch.subtasks)
                            )
                        else:
                            batch_results = []
                            for spec in batch.subtasks:
                                batch_results.append(await _run_bounded(spec))

                        for res in batch_results:
                            results_by_id[res.subtask_id] = res

                ordered_results = [results_by_id[item.id] for item in subtasks]
                status_counts: dict[str, int] = {}
                for res in ordered_results:
                    key = res.status.value
                    status_counts[key] = status_counts.get(key, 0) + 1

                escalations = sum(1 for res in ordered_results if res.escalated)
                swaps_used = self.router.swap_count - swaps_before
                total_duration_ms = (time.perf_counter() - start_perf) * 1000.0

                log_event(
                    self.logger,
                    "swarm_aggregated",
                    subtask_count=len(ordered_results),
                    status_counts=status_counts,
                    escalations=escalations,
                    swap_count=swaps_used,
                    total_duration_ms=round(total_duration_ms, 3),
                )
                await self.event_bus.emit_swarm_aggregated(
                    trace_id=resolved_trace_id,
                    task_id=resolved_task_id,
                    payload={
                        "subtask_count": len(ordered_results),
                        "status_counts": status_counts,
                        "escalations": escalations,
                        "swap_count": swaps_used,
                        "total_duration_ms": round(total_duration_ms, 3),
                    },
                )

        return SwarmRunReport(
            trace_id=resolved_trace_id,
            task_id=resolved_task_id,
            profile=self.config.hardware.profile,
            swap_policy=self.config.hardware.swap_policy.value,
            results=ordered_results,
            batches=batches,
            status_counts=status_counts,
            escalations=escalations,
            swap_count=swaps_used,
            total_duration_ms=total_duration_ms,
            spans=self.tracer.spans_for_trace(resolved_trace_id),
            events=self.event_bus.history(trace_id=resolved_trace_id),
        )
