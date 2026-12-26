"""Unit tests for zero-egress sandbox runner and OOXML deliverable builders."""

from __future__ import annotations

import re
import tempfile
import unittest
import zipfile
from unittest.mock import patch
from pathlib import Path

from backend.deliverables.service import (
    FORMULA_ERROR_TOKENS,
    DeliverableService,
    build_docx_approval_note,
    build_xlsx_workbook,
    check_xlsx_formulas,
    dispatch_deliverables_action,
    libreoffice_available,
    load_deliverable_template,
    sha256_file,
    verify_deliverable_qa,
)
from backend.sandbox.service import (
    SandboxService,
    _InMemorySandboxRepository,
    build_docker_sandbox_cmd,
    check_script_safety,
    dispatch_sandbox_action,
    run_python_calc,
)

SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")


class TestSandboxService(unittest.TestCase):
    """Tests for Docker command hardening, static safety scanning, and isolated calc execution."""

    def test_build_docker_sandbox_cmd_enforces_hardening_flags(self) -> None:
        cmd = build_docker_sandbox_cmd(
            script_path="/tmp/calc.py",
            image="localcodex-sandbox:local",
            memory_mb=1024,
            cpus=1.5,
            pids_limit=64,
        )
        self.assertEqual(cmd[0:2], ["docker", "run"])
        for flag, value in (
            ("--network", "none"),
            ("--cap-drop", "ALL"),
            ("--security-opt", "no-new-privileges"),
            ("--memory", "1024m"),
            ("--cpus", "1.5"),
            ("--pids-limit", "64"),
        ):
            idx = cmd.index(flag)
            self.assertEqual(cmd[idx + 1], value)
        self.assertIn("--read-only", cmd)

    def test_check_script_safety_blocks_forbidden_imports_and_calls(self) -> None:
        for bad_code, expected in (
            ("import socket\n", "socket"),
            ("import requests\nrequests.get('http://example.com')\n", "requests"),
            ("import os\nos.system('id')\n", "os.system"),
            ("import shutil\nshutil.rmtree('/tmp/x')\n", "shutil.rmtree"),
            ("import urllib.request\n", "urllib"),
            ("import http.client\n", "http.client"),
            ("import httpx\n", "httpx"),
            ("import subprocess\n", "subprocess"),
        ):
            safe, violations = check_script_safety(bad_code)
            self.assertFalse(safe, f"Expected unsafe for: {bad_code!r}")
            self.assertTrue(any(expected in v for v in violations), violations)

    def test_run_python_calc_executes_engineering_math(self) -> None:
        code = (
            "p = 15.0\n"
            "r = 500.0\n"
            "s = 138.0\n"
            "e = 0.85\n"
            "t_mm = (p * r) / (s * e - 0.6 * p)\n"
            "print(f'{t_mm:.2f}')\n"
        )
        res = run_python_calc(code, timeout_s=5.0)
        self.assertTrue(res["ok"])
        self.assertFalse(res["rejected"])
        self.assertFalse(res["timed_out"])
        self.assertEqual(res["exit_code"], 0)
        self.assertEqual(res["stdout"].strip(), "69.25")
        self.assertGreaterEqual(res["duration_ms"], 0.0)

    def test_run_python_calc_times_out_cleanly(self) -> None:
        res = run_python_calc("import time\ntime.sleep(5)\n", timeout_s=0.15)
        self.assertFalse(res["ok"])
        self.assertTrue(res["timed_out"])
        self.assertIsNone(res["exit_code"])

    def test_run_python_calc_rejects_unsafe_script_without_executing(self) -> None:
        res = run_python_calc("import socket\nprint('should_not_run')\n", timeout_s=5.0)
        self.assertFalse(res["ok"])
        self.assertTrue(res["rejected"])
        self.assertEqual(res["stdout"], "")
        self.assertIsNone(res["exit_code"])
        self.assertTrue(any("socket" in v for v in res["violations"]))

    def test_dispatch_sandbox_action(self) -> None:
        safety = dispatch_sandbox_action("check_safety", {"code": "x = 1 + 1"})
        self.assertTrue(safety["safe"])
        self.assertEqual(safety["violations"], [])

        cmd_res = dispatch_sandbox_action("docker_cmd", {"script_path": "/tmp/s.py"})
        self.assertIn("none", cmd_res["command"])

        calc_res = dispatch_sandbox_action("run_calc", {"code": "print(6 * 7)"})
        self.assertTrue(calc_res["ok"])
        self.assertEqual(calc_res["stdout"].strip(), "42")
        self.assertIn("isolation_mode", calc_res)

        status_res = dispatch_sandbox_action("runtime_status", {})
        self.assertIn("available", status_res)
        self.assertIn("allow_subprocess_fallback", status_res)

        with self.assertRaises(ValueError):
            dispatch_sandbox_action("unknown_action", {})

    def test_build_docker_sandbox_cmd_supports_runtime_and_non_root_user(self) -> None:
        cmd = build_docker_sandbox_cmd(
            script_path="/tmp/calc.py",
            runtime="runsc",
        )
        rt_idx = cmd.index("--runtime")
        self.assertEqual(cmd[rt_idx + 1], "runsc")
        user_idx = cmd.index("--user")
        self.assertEqual(cmd[user_idx + 1], "65534:65534")

    def test_check_script_safety_blocks_dynamic_bypasses(self) -> None:
        for bad_code, expected in (
            ("eval('1+1')\n", "eval"),
            ("exec('x=1')\n", "exec"),
            ("getattr(object, '__class__')\n", "getattr"),
            ("globals()\n", "globals"),
        ):
            safe, violations = check_script_safety(bad_code)
            self.assertFalse(safe, f"Expected unsafe for: {bad_code!r}")
            self.assertTrue(any(expected in v for v in violations), violations)

    def test_run_python_calc_fail_closed_when_fallback_disabled(self) -> None:
        with (
            patch(
                "backend.sandbox.service.detect_docker_runtime",
                return_value={"available": False, "runtime": None, "image": "localcodex-sandbox:local"},
            ),
            patch.dict("os.environ", {"LC_ALLOW_SUBPROCESS_SANDBOX": "0"}),
        ):
            res = run_python_calc("print(1 + 1)", timeout_s=5.0)
        self.assertFalse(res["ok"])
        self.assertTrue(res["rejected"])
        self.assertEqual(res["isolation_mode"], "blocked")
        self.assertIn("LC_ALLOW_SUBPROCESS_SANDBOX=0", res["stderr"])

    def test_shadow_git_checkpoint_create_mutate_delete_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ws = Path(tmpdir)
            target = ws / "spec.txt"
            target.write_text("original content\n", encoding="utf-8")

            service = SandboxService(repository=_InMemorySandboxRepository())
            ckpt = service.create_checkpoint(task_id="task-1", workspace_path=str(ws), label="before edits")
            self.assertTrue((ws / ".shadow_git").is_dir())
            self.assertFalse((ws / ".git").exists())
            self.assertTrue(len(ckpt.shadow_git_commit) >= 7)

            target.write_text("mutated content\n", encoding="utf-8")
            extra = ws / "unwanted.txt"
            extra.write_text("delete me\n", encoding="utf-8")

            restored = service.rollback_checkpoint(task_id="task-1", checkpoint_id=ckpt.checkpoint_id)
            self.assertEqual(restored.checkpoint_id, ckpt.checkpoint_id)
            self.assertEqual(target.read_text(encoding="utf-8"), "original content\n")
            self.assertFalse(extra.exists())
            self.assertTrue((ws / ".shadow_git").is_dir())


class TestDeliverablesService(unittest.TestCase):
    """Tests for pure-stdlib DOCX/XLSX OOXML generation, formula QA, and SHA-256 sealing."""

    def test_build_docx_approval_note_creates_valid_escaped_zip(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out = Path(tmpdir) / "note.docx"
            result = build_docx_approval_note(
                output_path=out,
                title="CDU-1 Line <A> & <B> Approval",
                summary="Wall thickness < min & requires remediation.",
                findings=[{"title": "TML-12", "severity": "HIGH", "detail": "3.2mm < 4.0mm"}],
                references=["API-570 §7.1", "P&ID-CDU1-04"],
                recommendation="Schedule turnaround repair.",
            )
            self.assertEqual(result["format"], "docx")
            self.assertTrue(result["qa_verified"])
            self.assertRegex(result["sha256"], SHA256_HEX_RE)
            self.assertEqual(result["sha256"], sha256_file(out))

            with zipfile.ZipFile(out, "r") as zf:
                names = set(zf.namelist())
                self.assertTrue({"[Content_Types].xml", "_rels/.rels", "word/document.xml"} <= names)
                doc_xml = zf.read("word/document.xml").decode("utf-8")
                self.assertIn("CDU-1 Line &lt;A&gt; &amp; &lt;B&gt; Approval", doc_xml)
                self.assertIn("3.2mm &lt; 4.0mm", doc_xml)
                self.assertIn("P&amp;ID-CDU1-04", doc_xml)
                self.assertIn("CONFIDENTIAL — ON-PREMISE ONLY", doc_xml)

    def test_build_xlsx_workbook_preserves_live_formula_and_passes_qa(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out = Path(tmpdir) / "corrosion.xlsx"
            result = build_xlsx_workbook(
                output_path=out,
                sheet_name="Summary",
                rows=[
                    ["Item", "Loss (mm)"],
                    ["TML-01", 1.2],
                    ["TML-02", 0.8],
                    ["Total", None],
                ],
                formulas={"B4": "SUM(B2:B3)"},
            )
            self.assertEqual(result["format"], "xlsx")
            self.assertTrue(result["qa_verified"])
            self.assertEqual(result["formula_count"], 1)
            self.assertEqual(result["formula_errors"], [])
            self.assertRegex(result["sha256"], SHA256_HEX_RE)

            with zipfile.ZipFile(out, "r") as zf:
                sheet_xml = zf.read("xl/worksheets/sheet1.xml").decode("utf-8")
                self.assertIn("<f>SUM(B2:B3)</f>", sheet_xml)

            qa = check_xlsx_formulas(out)
            self.assertTrue(qa["qa_verified"])
            self.assertEqual(qa["formula_count"], 1)

    def test_build_xlsx_workbook_flags_formula_error_tokens(self) -> None:
        self.assertIn("#DIV/0!", FORMULA_ERROR_TOKENS)
        with tempfile.TemporaryDirectory() as tmpdir:
            out = Path(tmpdir) / "broken.xlsx"
            result = build_xlsx_workbook(
                output_path=out,
                sheet_name="Errors",
                rows=[["Label", "Value"], ["Bad", 10]],
                formulas={"B3": "#DIV/0!"},
            )
            self.assertFalse(result["qa_verified"])
            self.assertEqual(result["formula_count"], 1)
            self.assertEqual(result["formula_errors"][0]["token"], "#DIV/0!")

    def test_libreoffice_available_returns_bool(self) -> None:
        self.assertIsInstance(libreoffice_available(), bool)

    def test_load_deliverable_templates_and_fallback(self) -> None:
        approval = load_deliverable_template("approval_note")
        self.assertEqual(approval["format"], "docx")
        self.assertEqual(approval["classification"], "CONFIDENTIAL — ON-PREMISE ONLY")
        self.assertEqual(approval["header"], "LocalCodex · Engineering Approval Note")
        self.assertEqual(
            approval["sign_off_fields"],
            ["Prepared By", "Reviewed By", "Approved By"],
        )

        sheet = load_deliverable_template("engineering_sheet")
        self.assertEqual(sheet["format"], "xlsx")
        self.assertEqual(sheet["classification"], "CONFIDENTIAL — ON-PREMISE ONLY")
        self.assertIn("formula_qa_policy", sheet)

        deck = load_deliverable_template("board_deck")
        self.assertEqual(deck["format"], "pptx")
        self.assertEqual(deck["classification"], "CONFIDENTIAL — ON-PREMISE ONLY")
        self.assertIsInstance(deck["slide_structure"], list)
        self.assertGreater(len(deck["slide_structure"]), 0)

        fallback = load_deliverable_template("nonexistent_template")
        self.assertEqual(fallback["classification"], "CONFIDENTIAL — ON-PREMISE ONLY")

    def test_verify_deliverable_qa_structural_only_when_libreoffice_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            docx_path = Path(tmpdir) / "note.docx"
            build_docx_approval_note(
                output_path=docx_path,
                title="Offline Check",
                summary="No LibreOffice installed.",
                findings=[],
            )
            with patch("backend.deliverables.service.libreoffice_available", return_value=False):
                qa = verify_deliverable_qa(docx_path)
            self.assertTrue(qa["qa_verified"])
            self.assertEqual(qa["qa_mode"], "structural_only")
            self.assertFalse(qa["libreoffice_available"])
            self.assertEqual(qa["format"], "docx")
            self.assertRegex(qa["sha256"], SHA256_HEX_RE)
            self.assertFalse(qa["pdf_verified"])
            self.assertEqual(qa["formula_errors"], [])
            self.assertEqual(qa["formula_count"], 0)

    def test_verify_deliverable_qa_calls_soffice_when_available(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            docx_path = Path(tmpdir) / "note.docx"
            build_docx_approval_note(
                output_path=docx_path,
                title="LO Check",
                summary="Headless LibreOffice mocked.",
                findings=[],
            )

            captured: dict[str, object] = {}

            def fake_run(cmd, env=None, capture_output=True, text=True, timeout=60.0, check=False):
                captured["cmd"] = cmd
                captured["env"] = env
                captured["timeout"] = timeout
                outdir_idx = cmd.index("--outdir")
                outdir = Path(cmd[outdir_idx + 1])
                (outdir / "note.pdf").write_bytes(b"%PDF-1.4\n%fake\n")

                class _Res:
                    returncode = 0
                    stdout = ""
                    stderr = ""

                return _Res()

            with (
                patch("backend.deliverables.service.libreoffice_available", return_value=True),
                patch("backend.deliverables.service.shutil.which", return_value="/usr/bin/soffice"),
                patch("backend.deliverables.service.subprocess.run", side_effect=fake_run),
            ):
                qa = verify_deliverable_qa(docx_path, timeout_s=30.0)

            self.assertTrue(qa["qa_verified"])
            self.assertEqual(qa["qa_mode"], "libreoffice_verified")
            self.assertTrue(qa["libreoffice_available"])
            self.assertTrue(qa["pdf_verified"])
            self.assertEqual(qa["format"], "docx")
            self.assertRegex(qa["sha256"], SHA256_HEX_RE)
            cmd = captured["cmd"]
            assert isinstance(cmd, list)
            self.assertEqual(cmd[0], "/usr/bin/soffice")
            self.assertIn("--headless", cmd)
            self.assertTrue(any(str(a).startswith("-env:UserInstallation=file://") for a in cmd))
            env = captured["env"]
            assert isinstance(env, dict)
            self.assertEqual(env["DO_NOT_TRACK"], "1")
            self.assertEqual(env["HF_HUB_OFFLINE"], "1")
            self.assertEqual(captured["timeout"], 30.0)

    def test_deliverable_service_verify_with_libreoffice_returns_report(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            xlsx_path = Path(tmpdir) / "sheet.xlsx"
            build_xlsx_workbook(
                output_path=xlsx_path,
                sheet_name="Data",
                rows=[["A", 1], ["B", 2]],
                formulas={"B3": "SUM(B1:B2)"},
            )
            service = DeliverableService(repository=None)  # type: ignore[arg-type]
            with patch("backend.deliverables.service.libreoffice_available", return_value=False):
                report = service.verify_with_libreoffice(str(xlsx_path))
            self.assertTrue(report.passed)
            self.assertEqual(report.formula_errors, [])
            self.assertIn("qa_mode=structural_only", report.notes)

    def test_dispatch_deliverables_action(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            docx_path = Path(tmpdir) / "approval.docx"
            xlsx_path = Path(tmpdir) / "calc.xlsx"

            docx_res = dispatch_deliverables_action(
                "create_approval_note",
                {
                    "output_path": str(docx_path),
                    "title": "Pump Seal Note",
                    "summary": "Inspection complete.",
                    "findings": [{"title": "Leak", "detail": "None"}],
                },
            )
            self.assertTrue(docx_res["qa_verified"])
            self.assertTrue(docx_path.exists())

            xlsx_res = dispatch_deliverables_action(
                "create_workbook",
                {
                    "output_path": str(xlsx_path),
                    "sheet_name": "Rates",
                    "rows": [["K", "V"], ["A", 2], ["B", 3]],
                    "formulas": {"B4": "=SUM(B2:B3)"},
                },
            )
            self.assertTrue(xlsx_res["qa_verified"])

            verify_res = dispatch_deliverables_action("verify_workbook", {"path": str(xlsx_path)})
            self.assertTrue(verify_res["qa_verified"])
            self.assertEqual(verify_res["formula_count"], 1)

            qa_res = dispatch_deliverables_action("verify_qa", {"path": str(xlsx_path)})
            self.assertIn("qa_mode", qa_res)
            self.assertRegex(qa_res["sha256"], SHA256_HEX_RE)

            with self.assertRaises(ValueError):
                dispatch_deliverables_action("unknown_action", {})


if __name__ == "__main__":
    unittest.main()
