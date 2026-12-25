"""Unit tests for Windows and macOS built-in hardware profiles and auto-detection."""

from __future__ import annotations

import os
import unittest
from unittest.mock import patch

from backend.core.config import detect_default_profile, load_config
from backend.shared.types import HardwareBackend, ModelRole, SwapPolicy


class TestWinMacProfiles(unittest.TestCase):
    """Verify OS/GPU profile auto-detection and Windows Ollama built-in profiles."""

    def test_detect_default_profile_macos_arm64(self) -> None:
        self.assertEqual(
            detect_default_profile(platform_name="darwin", machine="arm64", has_cuda=False),
            "metal-24gb",
        )
        self.assertEqual(
            detect_default_profile(platform_name="darwin", machine="aarch64", has_cuda=True),
            "metal-24gb",
        )

    def test_detect_default_profile_windows_with_cuda(self) -> None:
        self.assertEqual(
            detect_default_profile(platform_name="win32", machine="AMD64", has_cuda=True),
            "win-cuda-ollama",
        )

    def test_detect_default_profile_windows_without_cuda(self) -> None:
        self.assertEqual(
            detect_default_profile(platform_name="win32", machine="AMD64", has_cuda=False),
            "win-cpu-ollama",
        )

    def test_detect_default_profile_linux_with_cuda(self) -> None:
        self.assertEqual(
            detect_default_profile(platform_name="linux", machine="x86_64", has_cuda=True),
            "cuda-24gb",
        )

    def test_win_cuda_ollama_profile_validates_and_is_loopback_only(self) -> None:
        cfg = load_config("win-cuda-ollama")
        self.assertEqual(cfg.hardware.profile, "win-cuda-ollama")
        self.assertEqual(cfg.hardware.backend, HardwareBackend.CUDA)
        self.assertEqual(cfg.hardware.swap_policy, SwapPolicy.SINGLE_ACTIVE_HEAVY)
        self.assertEqual(cfg.hardware.max_concurrency, 1)
        self.assertTrue(cfg.hardware.prefix_caching)
        self.assertEqual(cfg.hardware.memory_budget_gb, 16.0)
        self.assertEqual(set(cfg.models.keys()), set(ModelRole))
        for role, spec in cfg.models.items():
            self.assertEqual(spec.provider, "ollama", msg=f"role={role}")
            self.assertEqual(spec.base_url, "http://127.0.0.1:11434", msg=f"role={role}")
        self.assertEqual(cfg.models[ModelRole.PLANNER].model_id, "qwen3:14b-q4_K_M")
        self.assertEqual(cfg.models[ModelRole.CODER].model_id, "qwen2.5-coder:14b-q4_K_M")
        self.assertEqual(cfg.models[ModelRole.VISION].model_id, "qwen2.5vl:7b-q4_K_M")
        self.assertEqual(cfg.models[ModelRole.FAST].model_id, "qwen2.5:3b-instruct-q4_K_M")
        self.assertEqual(cfg.models[ModelRole.EMBEDDER].model_id, "nomic-embed-text")

    def test_win_cpu_ollama_profile_validates_and_is_loopback_only(self) -> None:
        cfg = load_config("win-cpu-ollama")
        self.assertEqual(cfg.hardware.profile, "win-cpu-ollama")
        self.assertEqual(cfg.hardware.backend, HardwareBackend.CPU)
        self.assertEqual(cfg.hardware.swap_policy, SwapPolicy.SINGLE_ACTIVE_HEAVY)
        self.assertEqual(cfg.hardware.max_concurrency, 1)
        self.assertFalse(cfg.hardware.prefix_caching)
        self.assertEqual(cfg.hardware.memory_budget_gb, 16.0)
        self.assertEqual(set(cfg.models.keys()), set(ModelRole))
        for role, spec in cfg.models.items():
            self.assertEqual(spec.provider, "ollama", msg=f"role={role}")
            self.assertEqual(spec.base_url, "http://127.0.0.1:11434", msg=f"role={role}")
        self.assertEqual(cfg.models[ModelRole.PLANNER].model_id, "qwen2.5:7b-instruct-q4_K_M")
        self.assertEqual(cfg.models[ModelRole.CODER].model_id, "qwen2.5-coder:7b-instruct-q4_K_M")
        self.assertEqual(cfg.models[ModelRole.VISION].model_id, "qwen2.5vl:3b-q4_K_M")
        self.assertEqual(cfg.models[ModelRole.FAST].model_id, "qwen2.5:3b-instruct-q4_K_M")
        self.assertEqual(cfg.models[ModelRole.EMBEDDER].model_id, "nomic-embed-text")

    def test_hardware_profile_env_override_takes_precedence(self) -> None:
        with (
            patch.dict(os.environ, {"HARDWARE_PROFILE": "cuda-48gb"}, clear=False),
            patch("backend.core.config.detect_default_profile", return_value="win-cpu-ollama") as mock_detect,
        ):
            cfg = load_config()
            self.assertEqual(cfg.hardware.profile, "cuda-48gb")
            mock_detect.assert_not_called()

    def test_load_config_uses_auto_detection_when_env_unset(self) -> None:
        env = {k: v for k, v in os.environ.items() if k != "HARDWARE_PROFILE"}
        with (
            patch.dict(os.environ, env, clear=True),
            patch("backend.core.config.detect_default_profile", return_value="win-cuda-ollama") as mock_detect,
        ):
            cfg = load_config()
            self.assertEqual(cfg.hardware.profile, "win-cuda-ollama")
            mock_detect.assert_called_once()


if __name__ == "__main__":
    unittest.main()
