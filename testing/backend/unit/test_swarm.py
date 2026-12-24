"""Unit tests for hardware-aware SwarmScheduler, SwarmWorker, and SwarmOrchestrator."""

from __future__ import annotations

import asyncio
import unittest

from backend.core.config import load_config
from backend.core.errors import SwarmExecutionError
from backend.models.router import ModelRouter
from backend.shared.types import (
    AccessMode,
    EffortLevel,
    ModelRole,
    SubtaskSpec,
    TaskStatus,
)
from backend.swarm.orchestrator import SwarmOrchestrator


class TestSwarmOrchestrator(unittest.IsolatedAsyncioTestCase):
    def _sample_subtasks(self) -> list[SubtaskSpec]:
        return [
            SubtaskSpec(id="ocr", prompt="Read tags from drawing", attachments=("pid.png",)),
            SubtaskSpec(id="plan", prompt="Draft approval note docx report"),
            SubtaskSpec(id="calc", prompt="Write python script for corrosion calculation"),
            SubtaskSpec(id="fast", prompt="quick lookup and format json"),
            SubtaskSpec(
                id="write",
                prompt="Draft final approval note docx deliverable",
                access_mode=AccessMode.MUTATING,
            ),
        ]

    async def test_metal_24gb_batches_reads_by_role_and_serializes_writes(self) -> None:
        config = load_config("metal-24gb")
        orchestrator = SwarmOrchestrator(config, ModelRouter(config))
        plan = orchestrator.explain_plan(self._sample_subtasks())
        self.assertEqual(plan["swap_policy"], "single_active_heavy")
        batches = plan["batches"]
        # 4 read-safe role batches + 1 serial mutating batch
        self.assertEqual(len(batches), 5)
        self.assertEqual(batches[0]["role_group"], ModelRole.VISION.value)
        self.assertEqual(batches[-1]["access_mode"], AccessMode.MUTATING.value)
        self.assertEqual(batches[-1]["subtask_ids"], ["write"])

    async def test_cuda_48gb_runs_reads_in_single_parallel_batch(self) -> None:
        config = load_config("cuda-48gb")
        orchestrator = SwarmOrchestrator(config, ModelRouter(config))
        subtasks = self._sample_subtasks()
        plan = orchestrator.explain_plan(subtasks)
        self.assertEqual(plan["swap_policy"], "concurrent_resident")
        self.assertEqual(plan["estimated_model_swaps"], 0)
        self.assertEqual(len(plan["batches"]), 2)
        self.assertEqual(plan["batches"][0]["access_mode"], AccessMode.READ_SAFE.value)
        self.assertEqual(len(plan["batches"][0]["subtask_ids"]), 4)
        self.assertEqual(plan["batches"][1]["subtask_ids"], ["write"])

        report = await orchestrator.run(subtasks, max_workers=4)
        self.assertEqual(report.swap_count, 0)
        self.assertEqual(report.status_counts.get(TaskStatus.SUCCEEDED.value), 5)
        self.assertTrue(len(report.spans) > 0)
        event_names = {e["event"] for e in report.events}
        for expected in (
            "swarm_started",
            "effort_routed",
            "worker_spawned",
            "worker_completed",
            "swarm_aggregated",
        ):
            self.assertIn(expected, event_names)

    async def test_auto_escalation_on_low_effort_failure(self) -> None:
        config = load_config("cuda-48gb")
        orchestrator = SwarmOrchestrator(config, ModelRouter(config))
        calls: list[EffortLevel] = []

        async def flaky_executor(subtask, decision, adapter):
            calls.append(decision.effort)
            if decision.effort == EffortLevel.LOW:
                raise RuntimeError("fast model failed to parse output")
            return {"ok": True, "confidence": 0.92}

        subtask = SubtaskSpec(id="escalate_me", prompt="quick lookup and format json")
        report = await orchestrator.run([subtask], executor=flaky_executor)
        self.assertEqual(calls, [EffortLevel.LOW, EffortLevel.MEDIUM])
        self.assertEqual(report.escalations, 1)
        result = report.results[0]
        self.assertTrue(result.escalated)
        self.assertEqual(result.attempts, 2)
        self.assertEqual(result.status, TaskStatus.SUCCEEDED)
        self.assertEqual(result.routing.escalated_from, EffortLevel.LOW)
        self.assertIn("worker_escalated", {e["event"] for e in report.events})

    async def test_auto_escalation_on_low_confidence(self) -> None:
        config = load_config("cuda-48gb")
        orchestrator = SwarmOrchestrator(config, ModelRouter(config))

        async def low_conf_executor(subtask, decision, adapter):
            if decision.effort == EffortLevel.LOW:
                return {"text": "unsure", "confidence": 0.2}
            return {"text": "verified", "confidence": 0.95}

        report = await orchestrator.run(
            [SubtaskSpec(id="low_conf", prompt="quick classify item")],
            executor=low_conf_executor,
        )
        self.assertEqual(report.escalations, 1)
        self.assertEqual(report.results[0].status, TaskStatus.SUCCEEDED)
        self.assertEqual(report.results[0].output["text"], "verified")

    async def test_duplicate_subtask_id_rejected(self) -> None:
        config = load_config("metal-24gb")
        orchestrator = SwarmOrchestrator(config, ModelRouter(config))
        dup = [
            SubtaskSpec(id="dup", prompt="quick lookup"),
            SubtaskSpec(id="dup", prompt="quick format"),
        ]
        with self.assertRaises(SwarmExecutionError):
            await orchestrator.run(dup)

    async def test_worker_timeout_handled_cleanly(self) -> None:
        config = load_config("cuda-48gb")
        config.effort.low_timeout_s = 0.05
        config.effort.medium_timeout_s = 0.05
        orchestrator = SwarmOrchestrator(config, ModelRouter(config))

        async def slow_executor(subtask, decision, adapter):
            await asyncio.sleep(0.5)
            return {"ok": True}

        report = await orchestrator.run(
            [SubtaskSpec(id="slow", prompt="Draft approval note docx report")],
            executor=slow_executor,
        )
        self.assertEqual(report.results[0].status, TaskStatus.TIMED_OUT)


if __name__ == "__main__":
    unittest.main()
