"""Unit tests for the VRAM-aware ModelRouter and OllamaAdapter."""

from __future__ import annotations

import unittest
from pathlib import Path

from backend.core.config import load_config
from backend.core.errors import SovereigntyViolationError
from backend.models.adapters.base import AdapterRequest
from backend.models.adapters.ollama import OllamaAdapter
from backend.models.router import ModelRouter
from backend.shared.types import ModelRole

_REPO_ROOT = Path(__file__).resolve().parents[3]


class TestModelRouterResidency(unittest.IsolatedAsyncioTestCase):
    async def test_single_active_heavy_shares_qwen35_and_swaps_for_heavy(self) -> None:
        config = load_config(
            "metal-24gb",
            config_path=_REPO_ROOT / "config/profiles/metal-24gb.yaml",
        )
        router = ModelRouter(config)

        await router.ensure_loaded(ModelRole.PLANNER)
        await router.ensure_loaded(ModelRole.CODER)
        await router.ensure_loaded(ModelRole.VISION)
        await router.ensure_loaded(ModelRole.FAST)
        await router.ensure_loaded(ModelRole.OCR)
        self.assertEqual(router.swap_count, 0)

        await router.ensure_loaded(ModelRole.HEAVY)
        self.assertEqual(router.swap_count, 1)
        await router.ensure_loaded(ModelRole.CODER)
        self.assertEqual(router.swap_count, 2)

    async def test_cuda_8gb_profile_loads_and_swaps_between_models(self) -> None:
        config = load_config("cuda-8gb", config_path=_REPO_ROOT / "config/profiles/cuda-8gb.yaml")
        self.assertEqual(config.models[ModelRole.PLANNER].model_id, "qwen3.5:9b")
        self.assertEqual(config.models[ModelRole.FAST].model_id, "qwen3.5:4b")
        self.assertIs(config.models[ModelRole.FAST].think, False)
        self.assertEqual(config.models[ModelRole.OCR].model_id, "glm-ocr:q8_0")
        self.assertEqual(config.models[ModelRole.EMBEDDER].model_id, "nomic-embed-text")

        router = ModelRouter(config)
        await router.ensure_loaded(ModelRole.PLANNER)
        await router.ensure_loaded(ModelRole.FAST)
        self.assertEqual(router.swap_count, 1)
        await router.ensure_loaded(ModelRole.OCR)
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

    async def test_ollama_adapter_dry_run_and_payload(self) -> None:
        adapter = OllamaAdapter(dry_run=True)
        req = AdapterRequest(
            model_id="qwen3.5:4b",
            prompt="Classify this task",
            attachments=("base64img",),
            metadata={"think": False, "num_ctx": 8192, "effort": "low"},
        )
        resp = await adapter.generate(req)
        self.assertTrue(resp.dry_run)
        self.assertIn("effort=low", resp.text)

        payload = adapter._build_generate_payload(req)
        self.assertEqual(payload["model"], "qwen3.5:4b")
        self.assertIs(payload["think"], False)
        self.assertEqual(payload["images"], ["base64img"])
        self.assertEqual(payload["options"]["num_ctx"], 8192)  # type: ignore[index]


if __name__ == "__main__":
    unittest.main()
