"""Unit tests for the autonomous EffortAutoRouter and ModelRouter."""

from __future__ import annotations

import unittest

from backend.core.config import load_config
from backend.core.errors import SovereigntyViolationError
from backend.models.effort_router import EffortAutoRouter
from backend.models.router import ModelRouter
from backend.shared.types import EffortLevel, ModelRole, SubtaskSpec


class TestEffortAutoRouter(unittest.TestCase):
    def setUp(self) -> None:
        self.config = load_config("metal-24gb")
        self.router = EffortAutoRouter(self.config)

    def test_simple_lookup_routes_to_low_fast(self) -> None:
        subtask = SubtaskSpec(id="s1", prompt="quick lookup of SOP title and format as json")
        decision = self.router.decide(subtask)
        self.assertEqual(decision.effort, EffortLevel.LOW)
        self.assertEqual(decision.model_role, ModelRole.FAST)
        self.assertTrue(decision.can_escalate)
        self.assertIn("signals", decision.to_dict())
        self.assertTrue(decision.reason)

    def test_code_and_calc_route_to_medium_coder(self) -> None:
        subtask = SubtaskSpec(
            id="s2",
            prompt="Write a python script to calculate corrosion rate and build xlsx workbook",
        )
        decision = self.router.decide(subtask)
        self.assertEqual(decision.effort, EffortLevel.MEDIUM)
        self.assertEqual(decision.model_role, ModelRole.CODER)
        self.assertFalse(decision.can_escalate)

    def test_approval_note_routes_to_medium_planner(self) -> None:
        subtask = SubtaskSpec(
            id="s3",
            prompt="Draft an approval note docx report with inspection review and recommendations",
        )
        decision = self.router.decide(subtask)
        self.assertEqual(decision.effort, EffortLevel.MEDIUM)
        self.assertEqual(decision.model_role, ModelRole.PLANNER)

    def test_multimodal_attachment_routes_to_medium_vision(self) -> None:
        subtask = SubtaskSpec(
            id="s4",
            prompt="Extract instrument tags from this drawing",
            attachments=("unit2_pid_scan.png",),
        )
        decision = self.router.decide(subtask)
        self.assertEqual(decision.effort, EffortLevel.MEDIUM)
        self.assertEqual(decision.model_role, ModelRole.VISION)

    def test_escalate_low_to_medium_preserves_lineage(self) -> None:
        subtask = SubtaskSpec(id="s5", prompt="quick summary of python error")
        initial = self.router.decide(subtask)
        if initial.effort == EffortLevel.MEDIUM:
            subtask = SubtaskSpec(id="s5b", prompt="quick format output")
            initial = self.router.decide(subtask)
        escalated = self.router.escalate(initial, "low confidence output", subtask)
        self.assertEqual(escalated.effort, EffortLevel.MEDIUM)
        self.assertEqual(escalated.escalated_from, EffortLevel.LOW)
        self.assertFalse(escalated.can_escalate)
        self.assertIn("low confidence", escalated.reason.lower())


class TestModelRouterResidency(unittest.IsolatedAsyncioTestCase):
    async def test_single_active_heavy_swaps_and_exempts_fast(self) -> None:
        config = load_config("metal-24gb")
        router = ModelRouter(config)
        await router.ensure_loaded(ModelRole.VISION)
        await router.ensure_loaded(ModelRole.FAST)
        self.assertEqual(router.swap_count, 0)
        await router.ensure_loaded(ModelRole.PLANNER)
        self.assertEqual(router.swap_count, 1)
        await router.ensure_loaded(ModelRole.CODER)
        self.assertEqual(router.swap_count, 2)
        self.assertEqual(len(router.decision_history), 0)

    async def test_concurrent_resident_never_swaps(self) -> None:
        config = load_config("cuda-48gb")
        router = ModelRouter(config)
        await router.ensure_loaded(ModelRole.VISION)
        await router.ensure_loaded(ModelRole.PLANNER)
        await router.ensure_loaded(ModelRole.CODER)
        await router.ensure_loaded(ModelRole.FAST)
        self.assertEqual(router.swap_count, 0)

    def test_rejects_external_model_url(self) -> None:
        config = load_config("metal-24gb")
        config.models[ModelRole.PLANNER].base_url = "https://api.example.com/v1"
        with self.assertRaises(SovereigntyViolationError):
            config.validate()


if __name__ == "__main__":
    unittest.main()
