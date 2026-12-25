"""Pure Python stdlib contract schema verification tests for LocalCodex."""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent.parent
STREAM_EVENT_SCHEMA_PATH = ROOT / "contracts" / "events" / "stream_event.schema.json"
WORKER_RPC_SCHEMA_PATH = ROOT / "contracts" / "workers" / "worker_rpc.schema.json"

EXPECTED_STREAM_EVENTS = [
    "model_selected",
    "thought_delta",
    "tool_call",
    "permission_ask",
    "tool_result",
    "artifact_ready",
    "egress_snapshot",
    "task_completed",
]

EVENT_TO_DEF = {
    "model_selected": "ModelSelectedPayload",
    "thought_delta": "ThoughtDeltaPayload",
    "tool_call": "ToolCallPayload",
    "permission_ask": "PermissionAskPayload",
    "tool_result": "ToolResultPayload",
    "artifact_ready": "ArtifactReadyPayload",
    "egress_snapshot": "EgressSnapshotPayload",
    "task_completed": "TaskCompletedPayload",
}

EXPECTED_WORKERS = {"ocr", "rag", "deliverables", "sandbox"}


def _matches_json_type(value: Any, expected_type: str) -> bool:
    if expected_type == "string":
        return isinstance(value, str)
    if expected_type == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected_type == "number":
        return (isinstance(value, (int, float)) and not isinstance(value, bool))
    if expected_type == "boolean":
        return isinstance(value, bool)
    if expected_type == "object":
        return isinstance(value, dict)
    if expected_type == "array":
        return isinstance(value, list)
    return False


def _validate_object(instance: dict[str, Any], obj_schema: dict[str, Any]) -> list[str]:
    """Validate an object dict against a flat JSON Schema object definition."""
    errors: list[str] = []
    if not isinstance(instance, dict):
        return [f"expected object, got {type(instance).__name__}"]

    required = obj_schema.get("required", [])
    properties = obj_schema.get("properties", {})

    for key in required:
        if key not in instance:
            errors.append(f"missing required key: {key}")

    if obj_schema.get("additionalProperties") is False:
        extra = set(instance.keys()) - set(properties.keys())
        if extra:
            errors.append(f"unexpected additionalProperties: {sorted(extra)}")

    for key, val in instance.items():
        if key not in properties:
            continue
        prop_schema = properties[key]
        expected_type = prop_schema.get("type")
        if expected_type and not _matches_json_type(val, expected_type):
            errors.append(f"{key}: expected {expected_type}, got {type(val).__name__}")
            continue
        if "enum" in prop_schema and val not in prop_schema["enum"]:
            errors.append(f"{key}: {val!r} not in enum {prop_schema['enum']}")
        if (
            "minLength" in prop_schema
            and isinstance(val, str)
            and len(val) < prop_schema["minLength"]
        ):
            errors.append(f"{key}: length {len(val)} < minLength {prop_schema['minLength']}")
        if (
            "minimum" in prop_schema
            and isinstance(val, (int, float))
            and val < prop_schema["minimum"]
        ):
            errors.append(f"{key}: value {val} < minimum {prop_schema['minimum']}")
        if "pattern" in prop_schema and isinstance(val, str):
            if not re.match(prop_schema["pattern"], val):
                errors.append(f"{key}: {val!r} does not match pattern {prop_schema['pattern']}")

    return errors


class TestContractSchemas(unittest.TestCase):
    """Verify structure and sample payloads for shared JSON Schema Draft 2020-12 contracts."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.stream_schema = json.loads(STREAM_EVENT_SCHEMA_PATH.read_text(encoding="utf-8"))
        cls.worker_schema = json.loads(WORKER_RPC_SCHEMA_PATH.read_text(encoding="utf-8"))

    def test_schemas_are_valid_json_draft_2020_12(self) -> None:
        self.assertIn("2020-12", self.stream_schema.get("$schema", ""))
        self.assertIn("2020-12", self.worker_schema.get("$schema", ""))

    def test_stream_event_top_level_and_enum(self) -> None:
        self.assertIs(self.stream_schema.get("additionalProperties"), False)
        self.assertEqual(
            self.stream_schema.get("required"),
            ["trace_id", "task_id", "timestamp", "event", "payload"],
        )
        event_enum = self.stream_schema["properties"]["event"]["enum"]
        self.assertEqual(event_enum, EXPECTED_STREAM_EVENTS)
        self.assertEqual(len(event_enum), 8)

    def test_stream_event_sample_payloads_match_schema(self) -> None:
        sha = "a" * 64
        samples = [
            {
                "trace_id": "tr_001",
                "task_id": "tsk_001",
                "timestamp": "2026-12-25T05:40:00Z",
                "event": "model_selected",
                "payload": {"role": "vision", "model": "qwen2.5vl:7b-q4_K_M", "vram_gb": 6.5},
            },
            {
                "trace_id": "tr_001",
                "task_id": "tsk_001",
                "timestamp": "2026-12-25T05:40:01Z",
                "event": "thought_delta",
                "payload": {"turn": 2, "text": "Page 3 table confidence is 0.64; routing to VLM."},
            },
            {
                "trace_id": "tr_001",
                "task_id": "tsk_001",
                "timestamp": "2026-12-25T05:40:02Z",
                "event": "tool_call",
                "payload": {"call_id": "tc_09", "tool": "ocr.analyze_tile", "mode": "read_safe"},
            },
            {
                "trace_id": "tr_001",
                "task_id": "tsk_001",
                "timestamp": "2026-12-25T05:40:03Z",
                "event": "permission_ask",
                "payload": {
                    "call_id": "tc_14",
                    "tool": "docx.create_from_template",
                    "reason": "Write final approval note",
                },
            },
            {
                "trace_id": "tr_001",
                "task_id": "tsk_001",
                "timestamp": "2026-12-25T05:40:04Z",
                "event": "tool_result",
                "payload": {
                    "call_id": "tc_09",
                    "status": "ok",
                    "summary": "Extracted 6 defects, 2 critical.",
                    "artifact_ref": "ocr_p3.json",
                },
            },
            {
                "trace_id": "tr_001",
                "task_id": "tsk_001",
                "timestamp": "2026-12-25T05:40:05Z",
                "event": "artifact_ready",
                "payload": {
                    "artifact_id": "art_01",
                    "filename": "approval_note_final.docx",
                    "qa_verified": True,
                    "sha256": sha,
                },
            },
            {
                "trace_id": "tr_001",
                "task_id": "tsk_001",
                "timestamp": "2026-12-25T05:40:06Z",
                "event": "egress_snapshot",
                "payload": {
                    "external_calls": 0,
                    "allowed_local_calls": 18,
                    "blocked_attempts": 0,
                },
            },
            {
                "trace_id": "tr_001",
                "task_id": "tsk_001",
                "timestamp": "2026-12-25T05:40:07Z",
                "event": "task_completed",
                "payload": {"turns": 6, "elapsed_ms": 48200, "audit_hash": sha},
            },
        ]

        defs = self.stream_schema["$defs"]
        for sample in samples:
            envelope_errors = _validate_object(sample, self.stream_schema)
            self.assertEqual(
                envelope_errors,
                [],
                f"Envelope failed for {sample['event']}: {envelope_errors}",
            )

            payload_def = defs[EVENT_TO_DEF[sample["event"]]]
            self.assertIs(payload_def.get("additionalProperties"), False)
            payload_errors = _validate_object(sample["payload"], payload_def)
            self.assertEqual(
                payload_errors,
                [],
                f"Payload failed for {sample['event']}: {payload_errors}",
            )

    def test_worker_rpc_structure_and_samples(self) -> None:
        defs = self.worker_schema.get("$defs", {})
        self.assertIn("WorkerRequest", defs)
        self.assertIn("WorkerResponse", defs)
        self.assertEqual(
            self.worker_schema.get("oneOf"),
            [{"$ref": "#/$defs/WorkerRequest"}, {"$ref": "#/$defs/WorkerResponse"}],
        )

        req_schema = defs["WorkerRequest"]
        resp_schema = defs["WorkerResponse"]

        self.assertIs(req_schema.get("additionalProperties"), False)
        self.assertEqual(
            req_schema.get("required"),
            ["trace_id", "task_id", "worker", "action", "args"],
        )
        self.assertEqual(set(req_schema["properties"]["worker"]["enum"]), EXPECTED_WORKERS)

        self.assertIs(resp_schema.get("additionalProperties"), False)
        self.assertEqual(
            resp_schema.get("required"),
            ["trace_id", "task_id", "status", "qa_verified"],
        )
        self.assertEqual(set(resp_schema["properties"]["status"]["enum"]), {"ok", "error"})

        sample_req = {
            "trace_id": "tr_100",
            "task_id": "tsk_100",
            "worker": "ocr",
            "action": "analyze_pid_tiles",
            "args": {"pdf_path": "fixtures/pid_sample.pdf", "tile_px": 1024, "overlap": 0.15},
        }
        self.assertEqual(_validate_object(sample_req, req_schema), [])

        sample_resp = {
            "trace_id": "tr_100",
            "task_id": "tsk_100",
            "status": "ok",
            "qa_verified": True,
            "artifact_path": "artifacts/approval_note_final.docx",
            "sha256": "b" * 64,
            "result": {"tags_detected": ["PT-101", "FCV-204"]},
        }
        self.assertEqual(_validate_object(sample_resp, resp_schema), [])

        sample_err = {
            "trace_id": "tr_101",
            "task_id": "tsk_101",
            "status": "error",
            "qa_verified": False,
            "error": "QA verification failed: #REF! found in sheet Summary",
        }
        self.assertEqual(_validate_object(sample_err, resp_schema), [])


if __name__ == "__main__":
    unittest.main()
