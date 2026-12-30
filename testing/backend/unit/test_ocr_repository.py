"""Unit tests for SqliteOcrRepository (content-addressed blobs, review queue, jobs)."""

from __future__ import annotations

import hashlib
import sqlite3
import tempfile
import unittest
from pathlib import Path

from backend.ocr.repository import OcrRepository, SqliteOcrRepository
from backend.ocr.service import dispatch_ocr_action


class SqliteOcrRepositoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="localcodex_ocr_repo_")
        self.root = Path(self._tmp.name)
        self.db_path = self.root / "ocr.db"
        self.blob_root = self.root / "ocr_blobs"
        self.repo = SqliteOcrRepository(db_path=self.db_path, blob_root=self.blob_root)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_implements_protocol_and_creates_expected_wal_schema(self) -> None:
        self.assertIsInstance(self.repo, OcrRepository)
        conn = sqlite3.connect(str(self.db_path))
        try:
            journal_mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            self.assertEqual(str(journal_mode).lower(), "wal")
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            self.assertTrue(
                {"ocr_blobs", "ocr_documents", "ocr_pages", "ocr_jobs"}.issubset(tables)
            )
        finally:
            conn.close()

    def test_store_blob_deduplicates_and_verifies_sha256(self) -> None:
        payload = b"%PDF-1.7\nhello sovereign ocr"
        expected_sha = hashlib.sha256(payload).hexdigest()

        first = self.repo.store_blob(payload, "application/pdf", "SOP_001.PDF")
        self.assertEqual(first["sha256"], expected_sha)
        self.assertEqual(first["size_bytes"], len(payload))
        self.assertFalse(first["deduplicated"])
        self.assertEqual(
            first["storage_relpath"],
            f"{expected_sha[:2]}/{expected_sha}.pdf",
        )
        blob_file = self.blob_root / first["storage_relpath"]
        self.assertTrue(blob_file.exists())
        self.assertEqual(self.repo.verify_blob(expected_sha), blob_file)

        second = self.repo.store_blob(payload, "application/pdf", "SOP_copy.pdf")
        self.assertTrue(second["deduplicated"])
        self.assertEqual(second["storage_relpath"], first["storage_relpath"])

        # Corrupting the stored file must fail SHA-256 verification.
        blob_file.write_bytes(b"corrupted")
        with self.assertRaises(ValueError):
            self.repo.verify_blob(expected_sha)

        # Mismatched expected_sha256 must fail.
        with self.assertRaises(ValueError):
            self.repo.store_blob(
                b"%PDF-1.4\nother",
                "application/pdf",
                "other.pdf",
                expected_sha256="0" * 64,
            )

    def test_document_pages_review_queue_and_correction_rbac(self) -> None:
        blob = self.repo.store_blob(b"%PDF-1.7\npage data", "application/pdf", "pid.pdf")
        doc = self.repo.save_document(
            {
                "ocr_doc_id": "doc-1",
                "blob_sha256": blob["sha256"],
                "filename": "pid.pdf",
                "page_count": 2,
                "status": "needs_review",
                "department": "operations",
                "classification": "confidential",
                "allowed_roles": ["admin", "engineer"],
                "created_by": "eng1",
                "truncated": False,
            }
        )
        self.assertEqual(doc["ocr_doc_id"], "doc-1")

        self.repo.save_page(
            {
                "ocr_doc_id": "doc-1",
                "page_no": 1,
                "route_tier": "digital",
                "engine": "digital",
                "model_id": "native-text",
                "quality": 0.98,
                "qa_passed": True,
                "escalated": False,
                "retries": 0,
                "latency_ms": 1,
                "tokens_out": 0,
                "text_markdown": "Pump PT-101 running normally.",
                "tags": ["PT-101"],
                "tile_refs": [],
                "review_status": "auto_pass",
            }
        )
        self.repo.save_page(
            {
                "ocr_doc_id": "doc-1",
                "page_no": 2,
                "route_tier": "ocr",
                "engine": "glm-ocr",
                "model_id": "glm-ocr:q8_0",
                "quality": 0.35,
                "qa_passed": False,
                "escalated": True,
                "retries": 1,
                "latency_ms": 420,
                "tokens_out": 30,
                "text_markdown": "\ufffd\ufffd\x00###",
                "tags": [],
                "tile_refs": [{"tile_id": "r00_c00", "x": 0, "y": 0, "width": 1024, "height": 1024}],
                "review_status": "quarantined",
            }
        )

        loaded = self.repo.get_document_with_pages("doc-1")
        assert loaded is not None
        self.assertEqual(loaded["page_count"], 2)
        self.assertEqual(len(loaded["pages"]), 2)
        self.assertEqual(loaded["allowed_roles"], ["admin", "engineer"])

        queue = self.repo.list_review_queue()
        self.assertEqual(len(queue), 1)
        self.assertEqual(queue[0]["page_no"], 2)
        self.assertEqual(queue[0]["ocr_doc_id"], "doc-1")
        self.assertEqual(queue[0]["filename"], "pid.pdf")

        self.assertEqual(self.repo.list_review_queue(department="finance"), [])
        self.assertEqual(len(self.repo.list_review_queue(department="operations")), 1)

        # Reviewer role MUST be blocked from submitting corrections.
        with self.assertRaises(PermissionError):
            self.repo.submit_page_correction(
                ocr_doc_id="doc-1",
                page_no=2,
                corrected_text="Valve HCVAA-101 inspected and approved.",
                user_role="reviewer",
                reviewed_by="rev1",
            )

        # Low-quality correction remains quarantined even for engineer.
        still_bad = self.repo.submit_page_correction(
            ocr_doc_id="doc-1",
            page_no=2,
            corrected_text="\ufffd\ufffd\x00\x01###$$$",
            user_role="engineer",
            reviewed_by="eng1",
        )
        self.assertEqual(still_bad["review_status"], "quarantined")
        self.assertFalse(still_bad["qa_passed"])

        # Valid correction approves page, extracts 5-letter tag, clears review queue.
        fixed = self.repo.submit_page_correction(
            ocr_doc_id="doc-1",
            page_no=2,
            corrected_text="Valve HCVAA-101 inspected and calibrated per SOP-014.",
            user_role="engineer",
            reviewed_by="eng1",
        )
        self.assertEqual(fixed["review_status"], "approved")
        self.assertTrue(fixed["qa_passed"])
        self.assertEqual(fixed["route_tier"], "human")
        self.assertIn("HCVAA-101", fixed["tags"])
        self.assertIn("SOP-014", fixed["tags"])
        self.assertEqual(fixed["reviewed_by"], "eng1")
        self.assertIsNotNone(fixed["reviewed_at"])
        self.assertEqual(self.repo.list_review_queue(), [])

        updated_doc = self.repo.get_document_with_pages("doc-1")
        assert updated_doc is not None
        self.assertEqual(updated_doc["status"], "completed")

        # mark_document_indexed updates status.
        indexed = self.repo.mark_document_indexed("doc-1")
        self.assertEqual(indexed["status"], "indexed")

    def test_jobs_and_dispatch_actions(self) -> None:
        blob = self.repo.store_blob(b"%PDF-1.7\njob pdf", "application/pdf", "job.pdf")
        self.repo.save_document(
            {
                "ocr_doc_id": "doc-job",
                "blob_sha256": blob["sha256"],
                "filename": "job.pdf",
                "page_count": 3,
                "status": "needs_review",
            }
        )
        self.repo.save_page(
            {
                "ocr_doc_id": "doc-job",
                "page_no": 1,
                "route_tier": "ocr",
                "engine": "glm-ocr",
                "model_id": "glm-ocr:q8_0",
                "quality": 0.4,
                "qa_passed": False,
                "review_status": "quarantined",
                "text_markdown": "###",
            }
        )

        stored = dispatch_ocr_action(
            "store_ocr_job",
            {
                "db_path": str(self.db_path),
                "blob_root": str(self.blob_root),
                "job": {
                    "job_id": "job-1",
                    "ocr_doc_id": "doc-job",
                    "status": "running",
                    "total_pages": 3,
                    "processed_pages": 1,
                    "quarantined_pages": 1,
                    "failed_pages": 0,
                },
            },
        )
        self.assertTrue(stored["qa_verified"])
        got_job = dispatch_ocr_action(
            "get_ocr_job",
            {
                "db_path": str(self.db_path),
                "blob_root": str(self.blob_root),
                "job_id": "job-1",
            },
        )
        self.assertTrue(got_job["found"])
        self.assertEqual(got_job["job"]["total_pages"], 3)

        got_doc = dispatch_ocr_action(
            "get_ocr_doc",
            {
                "db_path": str(self.db_path),
                "blob_root": str(self.blob_root),
                "ocr_doc_id": "doc-job",
            },
        )
        self.assertTrue(got_doc["found"])
        self.assertEqual(len(got_doc["document"]["pages"]), 1)

        queue = dispatch_ocr_action(
            "list_review_queue",
            {"db_path": str(self.db_path), "blob_root": str(self.blob_root)},
        )
        self.assertEqual(queue["count"], 1)

        with self.assertRaises(PermissionError):
            dispatch_ocr_action(
                "submit_page_correction",
                {
                    "db_path": str(self.db_path),
                    "blob_root": str(self.blob_root),
                    "ocr_doc_id": "doc-job",
                    "page_no": 1,
                    "corrected_text": "Valid corrected text PT-101.",
                    "user_role": "reviewer",
                },
            )

        corrected = dispatch_ocr_action(
            "submit_page_correction",
            {
                "db_path": str(self.db_path),
                "blob_root": str(self.blob_root),
                "ocr_doc_id": "doc-job",
                "page_no": 1,
                "corrected_text": "Valid corrected text PT-101 and HCVAA-102.",
                "user_role": "admin",
                "reviewed_by": "admin1",
            },
        )
        self.assertTrue(corrected["qa_verified"])
        self.assertEqual(corrected["review_status"], "approved")


if __name__ == "__main__":
    unittest.main()
