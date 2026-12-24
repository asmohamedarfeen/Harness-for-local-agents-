"""Isolated parallel swarm worker with timeouts, spans, and LOW->MEDIUM escalation."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any

from backend.core.debug import DebugTracer, trace_span
from backend.core.errors import WorkerTimeoutError
from backend.core.logging import bind_trace_context, get_logger, log_event
from backend.models.adapters.base import AdapterRequest, AdapterResponse, ModelAdapter
from backend.models.router import ModelRouter
from backend.shared.types import (
    RoutingDecision,
    SubtaskResult,
    SubtaskSpec,
    TaskStatus,
)
from backend.shared.utils import new_id
from backend.swarm.events import SwarmEventBus

WorkerExecutor = Callable[[SubtaskSpec, RoutingDecision, ModelAdapter], Awaitable[Any]]


def _extract_confidence(output: Any) -> float | None:
    if isinstance(output, AdapterResponse):
        return float(output.confidence)
    if isinstance(output, dict) and isinstance(output.get("confidence"), (int, float)):
        return float(output["confidence"])
    attr = getattr(output, "confidence", None)
    if isinstance(attr, (int, float)):
        return float(attr)
    return None


def _normalize_output(output: Any) -> Any:
    if isinstance(output, AdapterResponse):
        return output.to_dict()
    return output


class SwarmWorker:
    """Executes one ``SubtaskSpec`` inside an isolated worker context with auto-escalation."""

    def __init__(
        self,
        router: ModelRouter,
        *,
        event_bus: SwarmEventBus | None = None,
        tracer: DebugTracer | None = None,
        logger: logging.Logger | None = None,
    ) -> None:
        self.router = router
        self.event_bus = event_bus
        self.tracer = tracer
        self.logger = logger or get_logger("localcodex.worker", level=router.config.log_level)

    async def _default_executor(
        self,
        subtask: SubtaskSpec,
        decision: RoutingDecision,
        adapter: ModelAdapter,
    ) -> AdapterResponse:
        request = AdapterRequest(
            model_id=decision.model_id,
            prompt=subtask.prompt,
            effort=decision.effort,
            max_tokens=decision.token_budget,
            attachments=subtask.attachments,
            metadata=dict(subtask.metadata),
        )
        return await adapter.generate(request)

    async def run(
        self,
        subtask: SubtaskSpec,
        decision: RoutingDecision,
        *,
        trace_id: str,
        task_id: str,
        executor: WorkerExecutor | None = None,
    ) -> SubtaskResult:
        """Execute ``subtask`` with timeout enforcement and optional ``LOW -> MEDIUM`` escalation."""
        worker_id = new_id("wrk")
        active_executor = executor or self._default_executor
        current_decision = decision
        attempts = 0
        failures = 0
        escalated = False
        last_error: str | None = None
        last_output: Any = None
        start_perf = time.perf_counter()

        with bind_trace_context(trace_id=trace_id, task_id=task_id, worker_id=worker_id):
            if self.event_bus is not None:
                await self.event_bus.emit_worker_spawned(
                    trace_id=trace_id,
                    task_id=task_id,
                    worker_id=worker_id,
                    payload={
                        "subtask_id": subtask.id,
                        "effort": current_decision.effort.value,
                        "model_role": current_decision.model_role.value,
                        "model_id": current_decision.model_id,
                    },
                )

            with trace_span(
                self.tracer,
                f"worker.execute:{subtask.id}",
                trace_id=trace_id,
                metadata={
                    "worker_id": worker_id,
                    "subtask_id": subtask.id,
                    "initial_effort": decision.effort.value,
                    "initial_role": decision.model_role.value,
                },
            ) as worker_span:
                final_status = TaskStatus.FAILED

                while True:
                    attempts += 1
                    attempt_meta = {
                        "worker_id": worker_id,
                        "subtask_id": subtask.id,
                        "attempt": attempts,
                        "effort": current_decision.effort.value,
                        "model_role": current_decision.model_role.value,
                        "model_id": current_decision.model_id,
                    }

                    try:
                        with trace_span(
                            self.tracer,
                            f"worker.attempt:{subtask.id}#{attempts}",
                            trace_id=trace_id,
                            metadata=attempt_meta,
                        ):
                            spec, adapter, evicted = await self.router.ensure_loaded(
                                current_decision.model_role,
                                reason=f"subtask:{subtask.id}#attempt:{attempts}",
                            )
                            if evicted and self.event_bus is not None:
                                await self.event_bus.emit_model_switched(
                                    trace_id=trace_id,
                                    task_id=task_id,
                                    worker_id=worker_id,
                                    payload={
                                        "subtask_id": subtask.id,
                                        "role": spec.role.value,
                                        "model_id": spec.model_id,
                                        "evicted_model_ids": evicted,
                                        "swap_count": self.router.swap_count,
                                    },
                                )

                            raw_output = await asyncio.wait_for(
                                active_executor(subtask, current_decision, adapter),
                                timeout=current_decision.timeout_s,
                            )

                        last_output = _normalize_output(raw_output)
                        last_confidence = _extract_confidence(raw_output)
                        should_up, up_reason = self.router.effort_router.should_escalate(
                            current_decision,
                            failure_count=failures,
                            last_confidence=last_confidence,
                            last_error=None,
                        )
                        if should_up:
                            previous = current_decision
                            current_decision = self.router.effort_router.escalate(
                                current_decision, up_reason, subtask
                            )
                            escalated = True
                            log_event(
                                self.logger,
                                "worker_escalated",
                                subtask_id=subtask.id,
                                from_effort=previous.effort.value,
                                to_effort=current_decision.effort.value,
                                from_role=previous.model_role.value,
                                to_role=current_decision.model_role.value,
                                reason=up_reason,
                            )
                            if self.event_bus is not None:
                                await self.event_bus.emit_worker_escalated(
                                    trace_id=trace_id,
                                    task_id=task_id,
                                    worker_id=worker_id,
                                    payload={
                                        "subtask_id": subtask.id,
                                        "from_effort": previous.effort.value,
                                        "to_effort": current_decision.effort.value,
                                        "from_role": previous.model_role.value,
                                        "to_role": current_decision.model_role.value,
                                        "reason": up_reason,
                                    },
                                )
                            continue

                        final_status = TaskStatus.SUCCEEDED
                        last_error = None
                        break

                    except TimeoutError as exc:
                        failures += 1
                        timeout_err = WorkerTimeoutError(
                            f"Worker '{worker_id}' timed out after {current_decision.timeout_s}s "
                            f"on subtask '{subtask.id}'",
                            context={
                                "worker_id": worker_id,
                                "subtask_id": subtask.id,
                                "timeout_s": current_decision.timeout_s,
                            },
                            cause=exc,
                        )
                        last_error = timeout_err.message
                        should_up, up_reason = self.router.effort_router.should_escalate(
                            current_decision,
                            failure_count=failures,
                            last_confidence=None,
                            last_error=last_error,
                        )
                        if should_up:
                            previous = current_decision
                            current_decision = self.router.effort_router.escalate(
                                current_decision, up_reason, subtask
                            )
                            escalated = True
                            if self.event_bus is not None:
                                await self.event_bus.emit_worker_escalated(
                                    trace_id=trace_id,
                                    task_id=task_id,
                                    worker_id=worker_id,
                                    payload={
                                        "subtask_id": subtask.id,
                                        "from_effort": previous.effort.value,
                                        "to_effort": current_decision.effort.value,
                                        "from_role": previous.model_role.value,
                                        "to_role": current_decision.model_role.value,
                                        "reason": up_reason,
                                    },
                                )
                            continue

                        final_status = TaskStatus.TIMED_OUT
                        break

                    except Exception as exc:  # noqa: BLE001
                        failures += 1
                        last_error = f"{type(exc).__name__}: {exc}"
                        should_up, up_reason = self.router.effort_router.should_escalate(
                            current_decision,
                            failure_count=failures,
                            last_confidence=None,
                            last_error=last_error,
                        )
                        if should_up:
                            previous = current_decision
                            current_decision = self.router.effort_router.escalate(
                                current_decision, up_reason, subtask
                            )
                            escalated = True
                            log_event(
                                self.logger,
                                "worker_escalated",
                                subtask_id=subtask.id,
                                from_effort=previous.effort.value,
                                to_effort=current_decision.effort.value,
                                from_role=previous.model_role.value,
                                to_role=current_decision.model_role.value,
                                reason=up_reason,
                            )
                            if self.event_bus is not None:
                                await self.event_bus.emit_worker_escalated(
                                    trace_id=trace_id,
                                    task_id=task_id,
                                    worker_id=worker_id,
                                    payload={
                                        "subtask_id": subtask.id,
                                        "from_effort": previous.effort.value,
                                        "to_effort": current_decision.effort.value,
                                        "from_role": previous.model_role.value,
                                        "to_role": current_decision.model_role.value,
                                        "reason": up_reason,
                                    },
                                )
                            continue

                        final_status = TaskStatus.FAILED
                        break

                worker_span.metadata["final_status"] = final_status.value
                worker_span.metadata["attempts"] = attempts
                worker_span.metadata["escalated"] = escalated
                worker_span.metadata["final_effort"] = current_decision.effort.value
                worker_span.metadata["final_role"] = current_decision.model_role.value

        duration_ms = (time.perf_counter() - start_perf) * 1000.0
        result = SubtaskResult(
            subtask_id=subtask.id,
            worker_id=worker_id,
            status=final_status,
            routing=current_decision,
            output=last_output,
            error=last_error,
            attempts=attempts,
            duration_ms=duration_ms,
            escalated=escalated,
            trace_id=trace_id,
        )

        if self.event_bus is not None:
            await self.event_bus.emit_worker_completed(
                trace_id=trace_id,
                task_id=task_id,
                worker_id=worker_id,
                payload={
                    "subtask_id": subtask.id,
                    "status": final_status.value,
                    "attempts": attempts,
                    "escalated": escalated,
                    "duration_ms": round(duration_ms, 3),
                    "effort": current_decision.effort.value,
                    "model_role": current_decision.model_role.value,
                },
            )

        return result
