"""End-to-end unit tests for the full sovereign OCR -> Review -> RAG pipeline (S8)."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from backend.ocr.repository import SqliteOcrRepository
from backend.ocr.service import (
    _extract_equipment_tags,
    _extract_image_with_escalation,
    estimate_ocr_quality,
    validate_upload_header,
)
from backend.rag.service import chunk_document, dispatch_rag_action
from backend.rag.store import pack_vector, upsert_document


def _make_unit_vector(dim: int, hot_index: int = 0) -> list[float]:
    vec = [0.0] * dim
    vec[hot_index % dim] = 1.0
    return vec


class OcrPipelineE2ETests(unittest.TestCase):
    """Full in-process pipeline verification using isolated temp dirs & SQLite DBs."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="lc_ocr_e2e_")
        self.root = Path(self._tmp.name)
        self.ocr_db = self.root / "ocr.db"
        self.blob_root = self.root / "ocr_blobs"
        self.rag_db = str(self.root / "rag.db")
        self.repo = SqliteOcrRepository(db_path=self.ocr_db, blob_root=self.blob_root)
        self._old_embed = os.environ.get("LC_RAG_EMBED")
        os.environ["LC_RAG_EMBED"] = "0"

    def tearDown(self) -> None:
        if self._old_embed is None:
            os.environ.pop("LC_RAG_EMBED", None)
        else:
            os.environ["LC_RAG_EMBED"] = self._old_embed
        self._tmp.cleanup()

    def test_full_chain_magic_blob_keep_best_review_rag_provenance_and_purge(self) -> None:
        # 1. Magic-byte validation: accept HEIC & WebP & PNG; reject spoofed PDF.
        heic_bytes = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1" + b"\x00" * 16
        webp_bytes = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 16
        png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        self.assertEqual(validate_upload_header(heic_bytes, "valve.heic"), "image/heic")
        self.assertEqual(validate_upload_header(webp_bytes, "tag.webp"), "image/webp")
        self.assertEqual(validate_upload_header(png_bytes, "pid.png"), "image/png")
        with self.assertRaises(ValueError):
            validate_upload_header(b"NOT_A_PDF_HEADER", "spoof.pdf")

        # 2. Content-addressed blob store: dedupe + SHA-256 verification.
        expected_sha = hashlib.sha256(png_bytes).hexdigest()
        blob1 = self.repo.store_blob(png_bytes, "image/png", "pid_unit4.png")
        blob2 = self.repo.store_blob(png_bytes, "image/png", "pid_unit4_copy.png")
        self.assertEqual(blob1["sha256"], expected_sha)
        self.assertFalse(blob1["deduplicated"])
        self.assertTrue(blob2["deduplicated"])
        self.assertEqual(self.repo.verify_blob(expected_sha).exists(), True)

        # 3. Route/extract with mocked Ollama:
        #    cheap OCR (~0.78) triggers escalation, VLM downgrade (~0.30) must NOT overwrite.
        # Craft texts with deterministic estimate_ocr_quality scores.
        cheap_text = "Valve HCVAA-101 and TICVS-204B " + "\ufffd" * 2
        vlm_text = "\ufffd" * 10 + "\x00" * 2 + "bad"
        cheap_q = estimate_ocr_quality(cheap_text)
        vlm_q = estimate_ocr_quality(vlm_text)
        self.assertGreater(cheap_q, vlm_q)
        self.assertLess(cheap_q, 0.80)

        def _fake_ollama(image_b64: str, prompt: str, model_id: str, **_: object) -> dict[str, object]:
            if model_id == "glm-ocr:q8_0":
                return {"response": cheap_text, "eval_count": 24}
            return {"response": vlm_text, "eval_count": 48}

        with mock.patch("backend.ocr.service.call_local_ollama_vision", side_effect=_fake_ollama):
            extracted = _extract_image_with_escalation(
                image_b64=base64.b64encode(png_bytes).decode("ascii"),
                filename="pid_unit4.png",
                model_id="glm-ocr:q8_0",
                vlm_model="qwen3.5:9b",
                auto_escalate=True,
                threshold=0.80,
            )

        self.assertTrue(extracted["escalated"])
        self.assertEqual(extracted["text"], cheap_text)
        self.assertFalse(extracted["qa_verified"])
        self.assertEqual(extracted["review_status"], "quarantined")
        self.assertIn("HCVAA-101", extracted["tags"])
        self.assertIn("TICVS-204B", extracted["tags"])

        # Persist document and quarantined page.
        self.repo.save_document(
            {
                "ocr_doc_id": "ocr-e2e-1",
                "blob_sha256": expected_sha,
                "filename": "pid_unit4.png",
                "page_count": 1,
                "status": "needs_review",
                "department": "operations",
                "classification": "internal",
                "allowed_roles": ["admin", "engineer"],
                "created_by": "eng1",
                "truncated": False,
            }
        )
        self.repo.save_page(
            {
                "ocr_doc_id": "ocr-e2e-1",
                "page_no": 1,
                "route_tier": extracted["route_tier"],
                "engine": extracted["engine"],
                "model_id": extracted["model"],
                "quality": extracted["quality"],
                "qa_passed": False,
                "escalated": True,
                "retries": extracted["retries"],
                "latency_ms": extracted["latency_ms"],
                "tokens_out": 72,
                "text_markdown": extracted["text"],
                "tags": extracted["tags"],
                "tile_refs": [{"tile_id": "r00_c01", "x": 512, "y": 0, "width": 1024, "height": 1024}],
                "review_status": "quarantined",
            }
        )

        # 4. Refuse indexing quarantined page into RagStore.
        with self.assertRaises(ValueError):
            upsert_document(
                "rag-e2e-q",
                "pid_unit4.png",
                extracted["text"],
                [
                    {
                        "chunk_id": "rag-e2e-q_p1_c000",
                        "page_no": 1,
                        "content": extracted["text"],
                        "tags": extracted["tags"],
                        "review_status": "quarantined",
                    }
                ],
                embed=False,
                ocr_doc_id="ocr-e2e-1",
                blob_sha256=expected_sha,
                db_path=self.rag_db,
            )

        # 5. Human correction RBAC: blocks reviewer, allows engineer, re-validates -> approved.
        corrected_text = (
            "Unit 4 P&ID inspection: Relief valve HCVAA-101 set at 14.5 bar. "
            "Controller TICVS-204B regulates outlet temperature at 185 C. "
            "OBSOLETE_NONE."
        )
        with self.assertRaises(PermissionError):
            self.repo.submit_page_correction(
                ocr_doc_id="ocr-e2e-1",
                page_no=1,
                corrected_text=corrected_text,
                user_role="reviewer",
                reviewed_by="rev1",
                validator=lambda t: (estimate_ocr_quality(t), _extract_equipment_tags(t)),
            )

        corr = self.repo.submit_page_correction(
            ocr_doc_id="ocr-e2e-1",
            page_no=1,
            corrected_text=corrected_text,
            user_role="engineer",
            reviewed_by="eng1",
            validator=lambda t: (estimate_ocr_quality(t), _extract_equipment_tags(t)),
        )
        self.assertEqual(corr["review_status"], "approved")
        self.assertIn("HCVAA-101", corr["tags"])
        self.assertIn("TICVS-204B", corr["tags"])

        # 6. Index approved page preserving 5-letter MRPL tags and full provenance.
        bbox_json = json.dumps({"x": 512, "y": 0, "width": 1024, "height": 1024})
        upsert_document(
            "rag-e2e-v1",
            "pid_unit4.png",
            corrected_text,
            [
                {
                    "chunk_id": "rag-e2e-v1_p1_c000",
                    "page_no": 1,
                    "content": corrected_text,
                    "tags": corr["tags"],
                    "ocr_engine": "glm-ocr",
                    "ocr_quality": corr["quality"],
                    "route_tier": "human",
                    "review_status": "approved",
                    "tile_id": "r00_c01",
                    "bbox_json": bbox_json,
                }
            ],
            embed=False,
            ocr_doc_id="ocr-e2e-1",
            blob_sha256=expected_sha,
            db_path=self.rag_db,
        )

        # 7. Hybrid search returns provenance and boosts lowercase "hcvaa-101".
        search_res = dispatch_rag_action(
            "hybrid_search",
            {"query": "hcvaa-101 set pressure", "db_path": self.rag_db, "top_k": 5},
        )
        self.assertGreaterEqual(search_res["count"], 1)
        top_hit = search_res["hits"][0]
        self.assertEqual(top_hit["ocr_engine"], "glm-ocr")
        self.assertEqual(top_hit["route_tier"], "human")
        self.assertEqual(top_hit["blob_sha256"], expected_sha)
        self.assertEqual(top_hit["tile_id"], "r00_c01")
        self.assertAlmostEqual(top_hit["ocr_quality"], corr["quality"], places=4)
        self.assertIn("HCVAA-101", top_hit["tags"])
        self.assertIn("TICVS-204B", top_hit["tags"])

        # 8. Re-OCR/correction with same ocr_doc_id purges stale chunks atomically.
        updated_text = (
            "Unit 4 revised: Relief valve HCVAA-101 recalibrated to 15.2 bar. "
            "Controller TICVS-204B verified."
        )
        upsert_document(
            "rag-e2e-v2",
            "pid_unit4.png",
            updated_text,
            [
                {
                    "chunk_id": "rag-e2e-v2_p1_c000",
                    "page_no": 1,
                    "content": updated_text,
                    "tags": ["HCVAA-101", "TICVS-204B"],
                    "ocr_engine": "glm-ocr",
                    "ocr_quality": 0.99,
                    "route_tier": "human",
                    "review_status": "approved",
                    "tile_id": "r00_c01",
                    "bbox_json": bbox_json,
                }
            ],
            embed=False,
            ocr_doc_id="ocr-e2e-1",
            blob_sha256=expected_sha,
            db_path=self.rag_db,
        )
        stale_check = dispatch_rag_action(
            "hybrid_search",
            {"query": "OBSOLETE_NONE", "db_path": self.rag_db, "top_k": 5},
        )
        self.assertTrue(
            all("OBSOLETE_NONE" not in h["content"] for h in stale_check["hits"]),
            "stale chunk survived re-OCR atomic purge",
        )

    def test_tag_boundary_mixed_dim_backfill_table_header_multipage_and_abstention(self) -> None:
        # 1. PSV-10 must NOT boost PSV-101.
        upsert_document(
            "doc-psv101",
            "psv_list.md",
            "Safety valve PSV-101 handles Train 1 reactor discharge at 22 bar.",
            [
                {
                    "chunk_id": "doc-psv101_p1_c000",
                    "page_no": 1,
                    "content": "Safety valve PSV-101 handles Train 1 reactor discharge at 22 bar.",
                    "tags": ["PSV-101"],
                    "review_status": "auto_pass",
                }
            ],
            embed=False,
            db_path=self.rag_db,
        )
        upsert_document(
            "doc-psv10",
            "psv10_note.md",
            "Drain valve PSV-10 inspection report for auxiliary utility line.",
            [
                {
                    "chunk_id": "doc-psv10_p1_c000",
                    "page_no": 1,
                    "content": "Drain valve PSV-10 inspection report for auxiliary utility line.",
                    "tags": ["PSV-10"],
                    "review_status": "auto_pass",
                }
            ],
            embed=False,
            db_path=self.rag_db,
        )
        res_psv10 = dispatch_rag_action(
            "hybrid_search",
            {"query": "PSV-10", "db_path": self.rag_db, "top_k": 5},
        )
        self.assertGreaterEqual(res_psv10["count"], 1)
        self.assertEqual(res_psv10["hits"][0]["document_id"], "doc-psv10")

        # 2. Mixed 768 / 1024 embedding dimensions must NOT crash hybrid_search.
        conn = sqlite3.connect(self.rag_db)
        try:
            conn.execute(
                "UPDATE document_chunks SET embedding_blob = ?, embedding_dim = 768, embedding_model = 'nomic-embed-text' "
                "WHERE document_id = 'doc-psv10'",
                (pack_vector(_make_unit_vector(768, 0)),),
            )
            conn.execute(
                "UPDATE document_chunks SET embedding_blob = ?, embedding_dim = 1024, embedding_model = 'bge-m3' "
                "WHERE document_id = 'doc-psv101'",
                (pack_vector(_make_unit_vector(1024, 1)),),
            )
            conn.commit()
        finally:
            conn.close()

        with mock.patch(
            "backend.rag.store.fetch_local_embeddings_batch",
            return_value=[_make_unit_vector(768, 0)],
        ):
            mixed_res = dispatch_rag_action(
                "hybrid_search",
                {
                    "query": "valve inspection",
                    "db_path": self.rag_db,
                    "top_k": 5,
                    "embed": True,
                    "profile_embed_model": "nomic-embed-text",
                },
            )
        self.assertGreaterEqual(mixed_res["count"], 1)

        # 3. embedded=0 backfills cleanly via backfill_embeddings action.
        upsert_document(
            "doc-unembedded",
            "pending.md",
            "Compressor K-301 vibration baseline recorded at 2.1 mm/s.",
            [
                {
                    "chunk_id": "doc-unembedded_p1_c000",
                    "page_no": 1,
                    "content": "Compressor K-301 vibration baseline recorded at 2.1 mm/s.",
                    "tags": ["K-301"],
                    "review_status": "auto_pass",
                }
            ],
            embed=False,
            db_path=self.rag_db,
        )
        with mock.patch(
            "backend.rag.store.fetch_local_embeddings_batch",
            side_effect=lambda texts, **_: [_make_unit_vector(768, idx) for idx in range(len(texts))],
        ):
            bf = dispatch_rag_action(
                "backfill_embeddings",
                {
                    "db_path": self.rag_db,
                    "profile_embed_model": "nomic-embed-text",
                },
            )
        self.assertGreaterEqual(bf.get("backfilled_docs", 0), 1)

        # 4. Long Markdown table row-25 retains header row.
        table_lines = [
            "| Tag | Service | Set Pressure (bar) | Material |",
            "| :--- | :--- | :---: | :--- |",
        ]
        for i in range(1, 35):
            table_lines.append(f"| PSV-{200 + i} | Refinery Line {i} | {10 + i}.5 | SS316 |")
        table_doc = "\n".join(table_lines)
        chunks = chunk_document(
            text=table_doc,
            document_id="doc-table",
            page_no=1,
            max_chars=550,
            filename="relief_schedule.md",
        )
        row25_chunks = [c for c in chunks if "PSV-225" in c["content"]]
        self.assertTrue(row25_chunks, "expected chunk containing table row 25 (PSV-225)")
        self.assertIn("| Tag | Service | Set Pressure (bar) | Material |", row25_chunks[0]["content"])

        # 5. Multi-page index_file preserves page_no > 1 via form-feed page breaks.
        mp_text = (
            "Page one introduces startup checklist for Train 1.\f"
            "Page two covers emergency shutdown for valve HCVAA-202.\f"
            "Page three records post-shutdown purge pressure."
        )
        idx_res = dispatch_rag_action(
            "index_file",
            {
                "document_id": "doc-mp",
                "filename": "multipage_sop.txt",
                "content_b64": base64.b64encode(mp_text.encode("utf-8")).decode("ascii"),
                "embed": False,
                "db_path": self.rag_db,
            },
        )
        self.assertGreaterEqual(idx_res.get("chunk_count", 0), 3)
        mp_hit = dispatch_rag_action(
            "hybrid_search",
            {"query": "HCVAA-202", "db_path": self.rag_db, "top_k": 3},
        )
        self.assertGreaterEqual(mp_hit["count"], 1)
        self.assertEqual(mp_hit["hits"][0]["page_no"], 2)

        # 6. Unanswerable query sets low_confidence=True.
        abst_res = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "quantum teleportation recipe for lunar cheese",
                "db_path": self.rag_db,
                "top_k": 5,
            },
        )
        self.assertTrue(abst_res.get("low_confidence"), f"expected low_confidence=True: {abst_res}")


if __name__ == "__main__":
    unittest.main()
