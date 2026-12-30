"""Integration tests for ``python3 -m backend.worker_runner`` RPC dispatch."""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from backend import worker_runner

REPO_ROOT = Path(__file__).resolve().parents[3]
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def _invoke_worker(payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """Run ``backend.worker_runner`` in a subprocess and return ``(returncode, json)``."""
    proc = subprocess.run(
        [sys.executable, "-m", "backend.worker_runner"],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        cwd=str(REPO_ROOT),
        check=False,
    )
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    assert len(lines) == 1, f"expected single-line JSON stdout, got: {proc.stdout!r} (stderr={proc.stderr!r})"
    return proc.returncode, json.loads(lines[0])


class TestWorkerRpcRunner(unittest.TestCase):
    """End-to-end subprocess RPC tests for all 4 specialist workers."""

    def test_ocr_plan_pid_tiles(self) -> None:
        code, resp = _invoke_worker(
            {
                "trace_id": "tr-ocr-1",
                "task_id": "task-ocr-1",
                "worker": "ocr",
                "action": "plan_pid_tiles",
                "args": {
                    "image_width": 2048,
                    "image_height": 1536,
                    "tile_size": 1024,
                    "overlap_ratio": 0.15,
                },
            }
        )
        self.assertEqual(code, 0)
        self.assertEqual(resp["trace_id"], "tr-ocr-1")
        self.assertEqual(resp["task_id"], "task-ocr-1")
        self.assertEqual(resp["status"], "ok")
        self.assertTrue(resp["qa_verified"])
        self.assertGreater(resp["result"]["count"], 0)
        self.assertEqual(len(resp["result"]["tiles"]), resp["result"]["count"])

    def test_rag_hybrid_search(self) -> None:
        code, resp = _invoke_worker(
            {
                "trace_id": "tr-rag-1",
                "task_id": "task-rag-1",
                "worker": "rag",
                "action": "hybrid_search",
                "args": {
                    "query": "pump P-101 cavitation",
                    "top_k": 2,
                    "chunks": [
                        {
                            "chunk_id": "c1",
                            "document_id": "doc-1",
                            "page_no": 1,
                            "content": "Pump P-101 suction pressure drop indicates cavitation.",
                            "tags": ["P-101"],
                        },
                        {
                            "chunk_id": "c2",
                            "document_id": "doc-1",
                            "page_no": 2,
                            "content": "Routine valve lubrication schedule for V-204.",
                            "tags": ["V-204"],
                        },
                    ],
                },
            }
        )
        self.assertEqual(code, 0)
        self.assertEqual(resp["status"], "ok")
        self.assertTrue(resp["qa_verified"])
        self.assertEqual(resp["result"]["hits"][0]["chunk_id"], "c1")

    def test_sandbox_run_calc(self) -> None:
        code, resp = _invoke_worker(
            {
                "trace_id": "tr-sb-1",
                "task_id": "task-sb-1",
                "worker": "sandbox",
                "action": "run_calc",
                "args": {
                    "code": "print(6 * 7)",
                    "timeout_s": 5.0,
                },
            }
        )
        self.assertEqual(code, 0)
        self.assertEqual(resp["status"], "ok")
        self.assertTrue(resp["qa_verified"])
        self.assertTrue(resp["result"]["ok"])
        self.assertEqual(resp["result"]["stdout"].strip(), "42")

    def test_deliverables_create_workbook(self) -> None:
        with tempfile.TemporaryDirectory(prefix="localcodex_rpc_xlsx_") as tmpdir:
            xlsx_path = Path(tmpdir) / "pump_summary.xlsx"
            code, resp = _invoke_worker(
                {
                    "trace_id": "tr-del-1",
                    "task_id": "task-del-1",
                    "worker": "deliverables",
                    "action": "create_workbook",
                    "args": {
                        "output_path": str(xlsx_path),
                        "sheet_name": "Summary",
                        "rows": [
                            ["Metric", "Value"],
                            ["Flow", 120],
                            ["Head", 45],
                        ],
                        "formulas": {"B4": "=SUM(B2:B3)"},
                    },
                }
            )
            self.assertEqual(code, 0)
            self.assertEqual(resp["status"], "ok")
            self.assertTrue(resp["qa_verified"])
            self.assertEqual(resp["artifact_path"], str(xlsx_path))
            self.assertRegex(resp["sha256"], SHA256_RE)
            self.assertTrue(xlsx_path.exists())
            self.assertEqual(resp["result"]["formula_count"], 1)

    def test_invalid_worker_returns_error_and_exit_1(self) -> None:
        code, resp = _invoke_worker(
            {
                "trace_id": "tr-bad-1",
                "task_id": "task-bad-1",
                "worker": "unknown_worker",
                "action": "do_something",
                "args": {},
            }
        )
        self.assertEqual(code, 1)
        self.assertEqual(resp["trace_id"], "tr-bad-1")
        self.assertEqual(resp["task_id"], "task-bad-1")
        self.assertEqual(resp["status"], "error")
        self.assertFalse(resp["qa_verified"])
        self.assertIn("Unsupported worker", resp["error"])

    def test_ocr_missing_qa_verified_fails_closed(self) -> None:
        with patch.dict(
            worker_runner._DISPATCHERS,
            {"ocr": lambda _action, _args: {"pages": []}},
        ):
            resp = worker_runner.handle_request(
                {
                    "trace_id": "tr-ocr-qa-1",
                    "task_id": "task-ocr-qa-1",
                    "worker": "ocr",
                    "action": "mock_action",
                    "args": {},
                }
            )
        self.assertEqual(resp["status"], "ok")
        self.assertFalse(resp["qa_verified"])

    def test_ocr_explicit_qa_verified_true_passes(self) -> None:
        with patch.dict(
            worker_runner._DISPATCHERS,
            {"ocr": lambda _action, _args: {"qa_verified": True, "pages": []}},
        ):
            resp = worker_runner.handle_request(
                {
                    "trace_id": "tr-ocr-qa-2",
                    "task_id": "task-ocr-qa-2",
                    "worker": "ocr",
                    "action": "mock_action",
                    "args": {},
                }
            )
        self.assertEqual(resp["status"], "ok")
        self.assertTrue(resp["qa_verified"])

    def test_ocr_explicit_qa_verified_false_fails(self) -> None:
        with patch.dict(
            worker_runner._DISPATCHERS,
            {"ocr": lambda _action, _args: {"qa_verified": False, "pages": []}},
        ):
            resp = worker_runner.handle_request(
                {
                    "trace_id": "tr-ocr-qa-3",
                    "task_id": "task-ocr-qa-3",
                    "worker": "ocr",
                    "action": "mock_action",
                    "args": {},
                }
            )
        self.assertEqual(resp["status"], "ok")
        self.assertFalse(resp["qa_verified"])


if __name__ == "__main__":
    unittest.main()
