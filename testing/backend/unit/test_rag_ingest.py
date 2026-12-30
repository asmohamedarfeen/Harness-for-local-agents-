"""Phase 3 tests: bulk folder ingestion queue, OCR fallback, dedup, RBAC, and job ledger."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend.rag.ingest_queue import (
    MAX_FILE_BYTES,
    _build_document_id,
    _decode_job_errors,
    classify_ingest_error,
    ingest_folder,
)
from backend.rag.service import dispatch_rag_action


class RagIngestQueueTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.corpus = self.root / "corpus"
        self.corpus.mkdir(parents=True, exist_ok=True)
        self.db_path = str(self.root / "ingest_test.db")
        self._old_embed = os.environ.get("LC_RAG_EMBED")
        os.environ["LC_RAG_EMBED"] = "0"

    def tearDown(self) -> None:
        if self._old_embed is None:
            os.environ.pop("LC_RAG_EMBED", None)
        else:
            os.environ["LC_RAG_EMBED"] = self._old_embed
        self._tmp.cleanup()

    def test_multi_format_corpus_nested_dup_names_and_equipment_tags(self) -> None:
        dir_a = self.corpus / "unit_a"
        dir_b = self.corpus / "unit_b"
        dir_a.mkdir()
        dir_b.mkdir()

        # Duplicate filename "sop.md" in different folders must not collide.
        (dir_a / "sop.md").write_text(
            "# Unit A Startup\n\nInspect pump P-101A before opening suction valve.\f"
            "Page 2 verification for SOP-204 checklist.",
            encoding="utf-8",
        )
        (dir_b / "sop.md").write_text(
            "# Unit B Shutdown\n\nIsolate compressor K-301B and log pressure.",
            encoding="utf-8",
        )
        (self.corpus / "notes.txt").write_text(
            "Maintenance log referencing P-101A seal replacement.",
            encoding="utf-8",
        )
        (self.corpus / "limits.csv").write_text(
            "tag,max_bar\nP-101A,8.5\nSOP-204,4.2\n",
            encoding="utf-8",
        )

        # Noisy dirs must be skipped.
        git_dir = self.corpus / ".git"
        nm_dir = self.corpus / "node_modules"
        git_dir.mkdir()
        nm_dir.mkdir()
        (git_dir / "config.txt").write_text("should be ignored git", encoding="utf-8")
        (nm_dir / "pkg.json").write_text('{"name":"ignored"}', encoding="utf-8")

        res = dispatch_rag_action(
            "ingest_folder",
            {
                "folder_path": str(self.corpus),
                "department": "operations",
                "classification": "internal",
                "embed": False,
                "ocr_fallback": False,
                "db_path": self.db_path,
            },
        )
        self.assertEqual(res["status"], "completed")
        self.assertEqual(res["total_files"], 4)
        self.assertEqual(res["processed_files"], 4)
        self.assertEqual(res["indexed_files"], 4)
        self.assertEqual(res["skipped_files"], 0)
        self.assertEqual(res["failed_files"], 0)
        self.assertEqual(res["summary"]["indexed_files"], 4)

        # Confirm both duplicate filenames were indexed distinctly.
        docs_res = dispatch_rag_action("list_docs", {"db_path": self.db_path})
        self.assertEqual(docs_res["count"], 4)
        doc_ids = {d["document_id"] for d in docs_res["documents"]}
        self.assertIn(_build_document_id("unit_a/sop.md"), doc_ids)
        self.assertIn(_build_document_id("unit_b/sop.md"), doc_ids)

        # Equipment tag search finds P-101A and SOP-204 chunks.
        hits_p101 = dispatch_rag_action(
            "hybrid_search",
            {"query": "P-101A", "db_path": self.db_path},
        )
        self.assertGreaterEqual(hits_p101["count"], 2)

        hits_sop204 = dispatch_rag_action(
            "hybrid_search",
            {"query": "SOP-204", "db_path": self.db_path},
        )
        self.assertGreaterEqual(hits_sop204["count"], 1)
        # Form-feed split should place SOP-204 on page 2 for unit_a/sop.md.
        unit_a_hits = [
            h for h in hits_sop204["hits"] if h["document_id"] == _build_document_id("unit_a/sop.md")
        ]
        self.assertTrue(any(h["page_no"] == 2 for h in unit_a_hits))

    def test_reingest_deduplicates_unchanged_files(self) -> None:
        (self.corpus / "alpha.md").write_text("Pump P-101A checklist.", encoding="utf-8")
        (self.corpus / "beta.txt").write_text("Valve PSV-102 test.", encoding="utf-8")

        first = ingest_folder(self.corpus, embed=False, db_path=self.db_path)
        self.assertEqual(first["indexed_files"], 2)
        self.assertEqual(first["skipped_files"], 0)

        second = ingest_folder(self.corpus, embed=False, db_path=self.db_path)
        self.assertEqual(second["status"], "completed")
        self.assertEqual(second["total_files"], 2)
        self.assertEqual(second["skipped_files"], 2)
        self.assertEqual(second["indexed_files"], 0)
        self.assertEqual(second["failed_files"], 0)

    def test_reviewer_role_blocked_and_missing_folder_rejected(self) -> None:
        with self.assertRaises(PermissionError):
            ingest_folder(self.corpus, user_role="reviewer", db_path=self.db_path)

        with self.assertRaises(ValueError):
            ingest_folder(self.root / "does_not_exist", db_path=self.db_path)

        single_file = self.root / "not_a_dir.txt"
        single_file.write_text("hello", encoding="utf-8")
        with self.assertRaises(ValueError):
            ingest_folder(single_file, db_path=self.db_path)

    def test_scanned_pdf_ocr_fallback_and_graceful_error_handling(self) -> None:
        (self.corpus / "good.md").write_text("Digital SOP-204 operating note.", encoding="utf-8")
        # Minimal PDF header with no selectable text -> triggers OCR fallback.
        (self.corpus / "scanned.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
        # Image that fails OCR should record an error without aborting the batch.
        (self.corpus / "broken.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")

        def fake_ocr(action: str, args: dict) -> dict:
            if action == "inspect_pdf":
                return {
                    "pages": [
                        {"page_no": 1, "text": "Scanned OCR text for pump P-101A bearing check."},
                    ],
                    "text": "Scanned OCR text for pump P-101A bearing check.",
                }
            raise RuntimeError("OCR model offline")

        with patch("backend.ocr.service.dispatch_ocr_action", side_effect=fake_ocr):
            res = ingest_folder(
                self.corpus,
                embed=False,
                ocr_fallback=True,
                db_path=self.db_path,
            )

        self.assertEqual(res["status"], "completed")
        self.assertEqual(res["total_files"], 3)
        self.assertEqual(res["indexed_files"], 2)
        self.assertEqual(res["failed_files"], 1)
        self.assertEqual(len(res["errors"]), 1)
        self.assertEqual(res["errors"][0]["file"], "broken.png")
        self.assertIn("OCR model offline", res["errors"][0]["error"])

        # Verify scanned PDF OCR text is searchable.
        hits = dispatch_rag_action(
            "hybrid_search",
            {"query": "bearing check P-101A", "db_path": self.db_path},
        )
        self.assertGreaterEqual(hits["count"], 1)

    def test_job_ledger_list_and_get_actions(self) -> None:
        (self.corpus / "doc.md").write_text("Compressor K-402B log.", encoding="utf-8")
        res = dispatch_rag_action(
            "ingest_folder",
            {"folder_path": str(self.corpus), "embed": False, "db_path": self.db_path},
        )
        job_id = res["job_id"]

        listed = dispatch_rag_action("list_jobs", {"limit": 10, "db_path": self.db_path})
        self.assertEqual(listed["count"], 1)
        self.assertEqual(listed["jobs"][0]["job_id"], job_id)

        fetched = dispatch_rag_action("get_job", {"job_id": job_id, "db_path": self.db_path})
        self.assertTrue(fetched["found"])
        self.assertEqual(fetched["job"]["job_id"], job_id)
        self.assertEqual(fetched["job"]["indexed_files"], 1)

        missing = dispatch_rag_action("get_job", {"job_id": "job-missing", "db_path": self.db_path})
        self.assertFalse(missing["found"])
        self.assertIsNone(missing["job"])

    def test_max_file_bytes_is_50mb(self) -> None:
        self.assertEqual(MAX_FILE_BYTES, 50 * 1024 * 1024)

    def test_classify_ingest_error_covers_all_reason_codes(self) -> None:
        cases = [
            ("File size 60000000 bytes exceeds limit of 52428800 bytes", "file_too_large"),
            ("Payload is too large for indexing", "file_too_large"),
            ("PDF is password-protected", "encrypted_pdf"),
            ("Document requires a password to open", "encrypted_pdf"),
            ("Cannot decrypt without a password", "encrypted_pdf"),
            ("File is not a valid PDF document", "invalid_pdf"),
            ("Header error: missing %PDF signature", "invalid_pdf"),
            ("OCR fallback disabled for image file 'scan.png'", "ocr_disabled"),
            ("OCR extraction unavailable/failed: timeout", "ocr_failed"),
            ("PDF text extraction insufficient and OCR failed: offline", "ocr_failed"),
            ("OCR returned no text for image 'blank.png'", "ocr_failed"),
            ("PDF has no selectable text", "scanned_or_no_text"),
            ("No readable text extracted from 'empty.md'", "scanned_or_no_text"),
            ("Format .dwg is not supported offline", "unsupported_format"),
            ("Unsupported archive format", "unsupported_format"),
            ("Symlink target escapes root folder", "symlink_escape"),
            ("Unexpected parser crash", "extraction_error"),
        ]
        for msg, expected_reason in cases:
            with self.subTest(msg=msg):
                reason, label, hint = classify_ingest_error(msg)
                self.assertEqual(reason, expected_reason)
                self.assertTrue(label)
                self.assertTrue(hint)

    def test_decode_job_errors_enriches_legacy_entries_and_builds_breakdown(self) -> None:
        import json

        legacy_job = {
            "job_id": "job-legacy",
            "errors": [
                json.dumps({"file": "a.pdf", "error": "PDF is password-protected"}),
                json.dumps({"file": "b.pdf", "error": "Document requires a password"}),
                {"file": "c.png", "error": "OCR fallback disabled for image file 'c.png'"},
            ],
        }
        decoded = _decode_job_errors(legacy_job)
        self.assertIsNotNone(decoded)
        assert decoded is not None
        self.assertEqual(len(decoded["errors"]), 3)
        self.assertEqual(decoded["errors"][0]["reason"], "encrypted_pdf")
        self.assertEqual(decoded["errors"][0]["reason_label"], "Password-Protected PDF")
        self.assertEqual(decoded["errors"][2]["reason"], "ocr_disabled")
        self.assertEqual(
            decoded["error_breakdown"],
            [
                {
                    "reason": "encrypted_pdf",
                    "label": "Password-Protected PDF",
                    "count": 2,
                    "hint": "Remove the PDF open password and re-ingest.",
                },
                {
                    "reason": "ocr_disabled",
                    "label": "OCR Disabled",
                    "count": 1,
                    "hint": (
                        "Enable the OCR fallback checkbox and re-ingest "
                        "to extract text from images."
                    ),
                },
            ],
        )

    def test_password_protected_pdf_skips_ocr_fallback(self) -> None:
        (self.corpus / "locked.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
        with (
            patch(
                "backend.rag.ingest_queue.extract_text_from_bytes",
                side_effect=ValueError("PDF is password-protected"),
            ),
            patch("backend.ocr.service.dispatch_ocr_action") as mock_ocr,
        ):
            res = ingest_folder(
                self.corpus,
                embed=False,
                ocr_fallback=True,
                db_path=self.db_path,
            )

        mock_ocr.assert_not_called()
        self.assertEqual(res["failed_files"], 1)
        self.assertEqual(res["errors"][0]["reason"], "encrypted_pdf")
        self.assertEqual(res["error_breakdown"][0]["reason"], "encrypted_pdf")
        self.assertEqual(res["error_breakdown"][0]["count"], 1)

    def test_ingest_folder_passes_max_pages_zero_and_records_truncated_warning(self) -> None:
        (self.corpus / "scanned_multi.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
        seen_args: list[dict] = []

        def fake_ocr(action: str, args: dict) -> dict:
            seen_args.append(dict(args))
            return {
                "pages": [{"page_no": 1, "text": "Pump P-101A long scan."}],
                "truncated": True,
                "total_pages": 25,
            }

        with patch("backend.ocr.service.dispatch_ocr_action", side_effect=fake_ocr):
            res = ingest_folder(
                self.corpus,
                embed=False,
                ocr_fallback=True,
                db_path=self.db_path,
            )

        self.assertEqual(len(seen_args), 1)
        self.assertEqual(seen_args[0].get("max_pages"), 0)
        self.assertEqual(res["indexed_files"], 1)
        self.assertTrue(res.get("warnings"))
        self.assertIn("truncat", " ".join(str(w).lower() for w in res["warnings"]))


if __name__ == "__main__":
    unittest.main()
