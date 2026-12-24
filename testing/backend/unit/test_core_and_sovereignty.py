"""Unit tests for core config loading, sovereignty URL guards, and debug tracing."""

from __future__ import annotations

import unittest

from backend.core.config import available_profiles, load_config
from backend.core.debug import DebugTracer, trace_span
from backend.main import create_app_context
from backend.shared.utils import is_allowed_local_url


class TestCoreAndSovereignty(unittest.TestCase):
    def test_all_builtin_profiles_load_and_validate(self) -> None:
        profiles = available_profiles()
        for expected in ("metal-24gb", "cuda-24gb", "cuda-48gb", "cuda-80gb"):
            self.assertIn(expected, profiles)
            cfg = load_config(expected)
            cfg.validate()

    def test_is_allowed_local_url_policy(self) -> None:
        self.assertTrue(is_allowed_local_url("http://127.0.0.1:11434"))
        self.assertTrue(is_allowed_local_url("http://localhost:8000/v1"))
        self.assertTrue(is_allowed_local_url("http://host.docker.internal:11434"))
        self.assertTrue(is_allowed_local_url("http://vllm-text:8000/v1"))
        self.assertFalse(is_allowed_local_url("https://api.openai.com/v1"))
        self.assertFalse(is_allowed_local_url("http://127.0.0.1.evil.com"))
        self.assertFalse(is_allowed_local_url("https://8.8.8.8/dns"))
        self.assertFalse(is_allowed_local_url("ftp://localhost/file"))

    def test_debug_tracer_records_nested_spans(self) -> None:
        tracer = DebugTracer()
        with trace_span(tracer, "parent", trace_id="trc_1") as parent:
            with trace_span(tracer, "child", trace_id="trc_1", metadata={"step": 1}) as child:
                self.assertEqual(child.parent_span_id, parent.span_id)
        spans = tracer.to_list()
        self.assertEqual(len(spans), 2)
        names = {s["name"] for s in spans}
        self.assertEqual(names, {"parent", "child"})

    def test_create_app_context_wires_components(self) -> None:
        ctx = create_app_context("metal-24gb")
        self.assertEqual(ctx.config.hardware.profile, "metal-24gb")
        self.assertIsNotNone(ctx.swarm_orchestrator)
        self.assertIsNotNone(ctx.model_router)


if __name__ == "__main__":
    unittest.main()
