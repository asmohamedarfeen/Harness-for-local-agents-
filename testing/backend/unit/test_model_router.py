"""Unit tests for the VRAM-aware ModelRouter."""

from __future__ import annotations

import unittest

from backend.core.config import load_config
from backend.core.errors import SovereigntyViolationError
from backend.models.router import ModelRouter
from backend.shared.types import ModelRole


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
