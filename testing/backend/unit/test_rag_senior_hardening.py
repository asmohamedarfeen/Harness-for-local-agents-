"""TDD tests for S5 senior RAG hardening: provenance, table-aware chunking,
embedding isolation, WAL/caching, RBAC pre-filtering, abstention, and backfill.
"""

from __future__ import annotations

import base64
import io
import json
import math
import os
import sqlite3
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from backend.rag.extractors import extract_pdf_text
from backend.rag.service import (
    _apply_tag_boost,
    bm25_scores,
    chunk_document,
    cosine_similarity,
    dispatch_rag_action,
)
from backend.rag.store import (
    _sanitize_fts5_query,
    count_documents,
    fetch_local_embeddings_batch,
    fts_search,
    kb_stats,
    pack_vector,
    upsert_document,
)


class RagProvenanceAndQuarantineTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self._tmp.name) / "s5_prov.db")
        self._old_embed = os.environ.get("LC_RAG_EMBED")
        os.environ["LC_RAG_EMBED"] = "0"

    def tearDown(self) -> None:
        if self._old_embed is None:
            os.environ.pop("LC_RAG_EMBED", None)
        else:
            os.environ["LC_RAG_EMBED"] = self._old_embed
        self._tmp.cleanup()

    def test_provenance_roundtrips_through_upsert_and_hybrid_search(self) -> None:
        bbox = json.dumps({"x": 10, "y": 20, "w": 500, "h": 400})
        chunks = [
            {
                "chunk_id": "doc-p1_p2_c000",
                "document_id": "doc-p1",
                "page_no": 2,
                "content": "Relief valve HCVAA-101 set pressure 14.5 bar.",
                "tags": ["HCVAA-101"],
                "embedding_model": "nomic-embed-text",
                "ocr_engine": "glm-ocr:q8_0",
                "ocr_quality": 0.91,
                "route_tier": "ocr",
                "review_status": "auto_pass",
                "section_path": "Safety > Relief Valves",
                "tile_id": "r01_c02",
                "bbox_json": bbox,
            }
        ]
        meta = upsert_document(
            "doc-p1",
            "pid_scan.pdf",
            chunks[0]["content"],
            chunks,
            embed=False,
            ocr_doc_id="ocr-doc-123",
            blob_sha256="a" * 64,
            db_path=self.db_path,
        )
        self.assertEqual(meta["ocr_doc_id"], "ocr-doc-123")
        self.assertEqual(meta["blob_sha256"], "a" * 64)
        self.assertNotEqual(meta["blob_sha256"], meta["sha256"])

        res = dispatch_rag_action(
            "hybrid_search",
            {"query": "HCVAA-101", "db_path": self.db_path, "top_k": 5},
        )
        self.assertEqual(res["count"], 1)
        hit = res["hits"][0]
        self.assertEqual(hit["ocr_engine"], "glm-ocr:q8_0")
        self.assertAlmostEqual(hit["ocr_quality"], 0.91, places=4)
        self.assertEqual(hit["route_tier"], "ocr")
        self.assertEqual(hit["section_path"], "Safety > Relief Valves")
        self.assertEqual(hit["tile_id"], "r01_c02")
        self.assertEqual(hit["bbox_json"], bbox)
        self.assertEqual(hit["blob_sha256"], "a" * 64)
        self.assertEqual(hit["ocr_doc_id"], "ocr-doc-123")

    def test_quarantined_and_rejected_chunks_hard_refused(self) -> None:
        for bad_status in ("quarantined", "rejected", "QUARANTINED"):
            with self.subTest(status=bad_status):
                chunks = [
                    {
                        "chunk_id": "bad_c0",
                        "page_no": 1,
                        "content": "Unverified OCR text",
                        "tags": [],
                        "review_status": bad_status,
                    }
                ]
                with self.assertRaises(ValueError):
                    upsert_document(
                        "bad-doc",
                        "bad.pdf",
                        "Unverified OCR text",
                        chunks,
                        embed=False,
                        db_path=self.db_path,
                    )

        # Also refused via chunk_provenance argument
        with self.assertRaises(ValueError):
            upsert_document(
                "bad-doc-2",
                "bad2.pdf",
                "Unverified OCR text",
                [{"chunk_id": "b2_c0", "page_no": 1, "content": "Unverified", "tags": []}],
                embed=False,
                chunk_provenance={"review_status": "quarantined"},
                db_path=self.db_path,
            )

    def test_reocr_same_ocr_doc_id_purges_stale_chunks_atomically(self) -> None:
        old_chunks = [
            {
                "chunk_id": "old-id_p1_c000",
                "page_no": 1,
                "content": "OBSOLETE_VALUE_9999 valve PSV-101.",
                "tags": ["PSV-101"],
                "review_status": "auto_pass",
            }
        ]
        upsert_document(
            "old-id",
            "drawing.pdf",
            old_chunks[0]["content"],
            old_chunks,
            embed=False,
            ocr_doc_id="ocr-shared-1",
            blob_sha256="b" * 64,
            db_path=self.db_path,
        )

        new_chunks = [
            {
                "chunk_id": "new-id_p1_c000",
                "page_no": 1,
                "content": "CORRECTED_VALUE_1234 valve PSV-101.",
                "tags": ["PSV-101"],
                "review_status": "approved",
            }
        ]
        upsert_document(
            "new-id",
            "drawing.pdf",
            new_chunks[0]["content"],
            new_chunks,
            embed=False,
            ocr_doc_id="ocr-shared-1",
            blob_sha256="b" * 64,
            db_path=self.db_path,
        )

        old_hits = fts_search("OBSOLETE_VALUE_9999", role="admin", db_path=self.db_path)
        self.assertEqual(old_hits, [])
        new_hits = fts_search("CORRECTED_VALUE_1234", role="admin", db_path=self.db_path)
        self.assertEqual(len(new_hits), 1)
        self.assertEqual(count_documents(role="admin", db_path=self.db_path), 1)

    def test_wal_enabled_and_sql_stats_counts(self) -> None:
        upsert_document(
            "w1",
            "w1.md",
            "Pump P-101A details",
            [{"chunk_id": "w1_c0", "page_no": 1, "content": "Pump P-101A", "tags": ["P-101A"]}],
            embed=False,
            db_path=self.db_path,
        )
        conn = sqlite3.connect(self.db_path)
        try:
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            self.assertEqual(str(mode).lower(), "wal")
        finally:
            conn.close()

        stats = kb_stats(role="admin", db_path=self.db_path)
        self.assertEqual(stats["documents"], 1)
        self.assertEqual(stats["chunks"], 1)
        self.assertEqual(stats["embedded_documents"], 0)
        self.assertEqual(count_documents(role="admin", db_path=self.db_path), 1)


class RagTableChunkingAndMultipageTests(unittest.TestCase):
    def test_long_markdown_table_repeats_header_and_never_splits_mid_row(self) -> None:
        header = "| Tag | Description | Setpoint Bar |"
        sep = "| --- | ----------- | ------------ |"
        rows = [f"| PSV-{i:03d} | Safety relief valve line {i} service | {10 + i * 0.5:.1f} |" for i in range(1, 36)]
        md = "## Relief Valve Schedule\n\n" + "\n".join([header, sep, *rows])

        chunks = chunk_document(md, document_id="rv_doc", page_no=1, max_chars=450)
        self.assertGreaterEqual(len(chunks), 3)

        # Row 25 must live in a continuation chunk that still carries header + separator.
        row25_chunks = [c for c in chunks if "| PSV-025 |" in c["content"]]
        self.assertEqual(len(row25_chunks), 1)
        row25_text = row25_chunks[0]["content"]
        self.assertIn(header, row25_text)
        self.assertIn(sep, row25_text)
        self.assertIn("Relief Valve Schedule", row25_text)

        # Every emitted table row must remain complete (starts and ends with '|').
        for chunk in chunks:
            for line in chunk["content"].splitlines():
                if line.lstrip().startswith("|"):
                    self.assertTrue(
                        line.rstrip().endswith("|"),
                        f"Table row split mid-row: {line!r}",
                    )

    def test_consecutive_headings_preserve_section_path_and_do_not_swallow(self) -> None:
        md = (
            "## Hydrocracker Unit\n"
            "### Reactor Feed Pumps\n"
            "Verify seal flush pressure for HCVAA-101 before startup."
        )
        chunks = chunk_document(md, document_id="hc_doc", page_no=4, max_chars=900)
        self.assertEqual(len(chunks), 1)
        chunk = chunks[0]
        self.assertIn("Hydrocracker Unit", chunk["section_path"])
        self.assertIn("Reactor Feed Pumps", chunk["section_path"])
        self.assertIn("HCVAA-101", chunk["tags"])
        self.assertIn("[", chunk["content"])
        self.assertIn("p.4", chunk["content"])

    def test_prose_chunking_includes_overlap(self) -> None:
        sentences = [
            f"Operating step {i:02d} checks bearing temperature and vibration on Train 1."
            for i in range(1, 20)
        ]
        text = " ".join(sentences)
        chunks = chunk_document(text, document_id="ov_doc", page_no=1, max_chars=350, overlap_chars=80)
        self.assertGreaterEqual(len(chunks), 3)
        # Adjacent chunks must share overlapping prose text.
        overlap_found = any(
            step in chunks[i]["content"] and step in chunks[i + 1]["content"]
            for i in range(len(chunks) - 1)
            for step in [f"Operating step {n:02d}" for n in range(1, 20)]
        )
        self.assertTrue(overlap_found, "Expected prose overlap between adjacent chunks")

    def test_index_file_preserves_multipage_form_feed_and_flags_truncation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = str(Path(td) / "mp.db")
            old = os.environ.get("LC_RAG_EMBED")
            os.environ["LC_RAG_EMBED"] = "0"
            try:
                content = (
                    "Page one operating overview for Unit 1.\f"
                    "Page two valve table mentioning HCVAA-101.\f"
                    "Page three shutdown note for Train 2."
                )
                b64 = base64.b64encode(content.encode("utf-8")).decode("ascii")
                res = dispatch_rag_action(
                    "index_file",
                    {
                        "document_id": "mp-1",
                        "filename": "manual.txt",
                        "content_b64": b64,
                        "embed": False,
                        "db_path": db_path,
                    },
                )
                self.assertFalse(res["truncated"])
                pages = {c["page_no"] for c in res["chunks"]}
                self.assertEqual(pages, {1, 2, 3})

                huge = "A" * 205_000
                b64_huge = base64.b64encode(huge.encode("utf-8")).decode("ascii")
                res_huge = dispatch_rag_action(
                    "index_file",
                    {
                        "document_id": "huge-1",
                        "filename": "huge.txt",
                        "content_b64": b64_huge,
                        "embed": False,
                        "db_path": db_path,
                    },
                )
                self.assertTrue(res_huge["truncated"])
            finally:
                if old is None:
                    os.environ.pop("LC_RAG_EMBED", None)
                else:
                    os.environ["LC_RAG_EMBED"] = old


class RagEmbeddingIsolationBackfillAndSafetyTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self._tmp.name) / "s5_emb.db")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_pack_vector_rejects_nan_inf_and_zero_norm(self) -> None:
        for bad in ([0.0, 0.0, 0.0], [1.0, float("nan")], [1.0, float("inf")], [float("-inf")]):
            with self.subTest(vec=bad):
                with self.assertRaises(ValueError):
                    pack_vector(bad)

    def test_cosine_similarity_guards_nonfinite(self) -> None:
        self.assertEqual(cosine_similarity([1.0, float("nan")], [1.0, 0.0]), 0.0)
        self.assertEqual(cosine_similarity([1.0, float("inf")], [1.0, 0.0]), 0.0)
        self.assertEqual(cosine_similarity([0.0, 0.0], [1.0, 0.0]), 0.0)

    def test_hybrid_search_isolates_mixed_768_and_1024_embeddings_without_crash(self) -> None:
        vec_768 = [1.0] + [0.0] * 767
        vec_1024 = [1.0] + [0.0] * 1023
        upsert_document(
            "d768",
            "old_nomic.md",
            "Pump startup sequence alpha.",
            [{"chunk_id": "d768_c0", "page_no": 1, "content": "Pump startup sequence alpha.", "tags": []}],
            embed=False,
            embeddings=[vec_768],
            embedding_model="nomic-embed-text",
            db_path=self.db_path,
        )
        upsert_document(
            "d1024",
            "new_bge.md",
            "Pump startup sequence beta.",
            [{"chunk_id": "d1024_c0", "page_no": 1, "content": "Pump startup sequence beta.", "tags": []}],
            embed=False,
            embeddings=[vec_1024],
            embedding_model="BAAI/bge-m3",
            db_path=self.db_path,
        )

        res = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "completely unrelated zzzqqq",
                "query_embedding": vec_1024,
                "profile_embed_model": "BAAI/bge-m3",
                "db_path": self.db_path,
                "top_k": 5,
            },
        )
        self.assertEqual(res["count"], 1)
        self.assertEqual(res["hits"][0]["document_id"], "d1024")
        self.assertFalse(math.isnan(res["hits"][0]["vector_score"]))

    def test_skip_if_unchanged_reingests_embedded_zero_and_model_drift(self) -> None:
        text = "Valve PSV-202 inspection."
        chunks = [{"chunk_id": "u1_c0", "page_no": 1, "content": text, "tags": ["PSV-202"]}]
        # Initially stored unembedded (embedded=0).
        upsert_document(
            "u1",
            "psv.md",
            text,
            chunks,
            embed=False,
            skip_if_unchanged=True,
            db_path=self.db_path,
        )

        # Calling with embed=True & skip_if_unchanged=True must NOT skip!
        vec = [0.6, 0.8]
        with mock.patch(
            "backend.rag.store.fetch_local_embeddings_batch",
            return_value=[vec],
        ) as mock_batch:
            res = upsert_document(
                "u1",
                "psv.md",
                text,
                chunks,
                embed=True,
                embedding_model="nomic-embed-text",
                skip_if_unchanged=True,
                db_path=self.db_path,
            )
        mock_batch.assert_called_once()
        self.assertFalse(res["skipped"])
        self.assertTrue(res["embedded"])

        # Same model + embedded=1 -> SHOULD skip.
        with mock.patch("backend.rag.store.fetch_local_embeddings_batch") as mock_batch2:
            res2 = upsert_document(
                "u1",
                "psv.md",
                text,
                chunks,
                embed=True,
                embedding_model="nomic-embed-text",
                skip_if_unchanged=True,
                db_path=self.db_path,
            )
        mock_batch2.assert_not_called()
        self.assertTrue(res2["skipped"])

        # Different embedding_model -> MUST NOT skip!
        vec2 = [0.0, 0.6, 0.8]
        with mock.patch(
            "backend.rag.store.fetch_local_embeddings_batch",
            return_value=[vec2],
        ) as mock_batch3:
            res3 = upsert_document(
                "u1",
                "psv.md",
                text,
                chunks,
                embed=True,
                embedding_model="BAAI/bge-m3",
                skip_if_unchanged=True,
                db_path=self.db_path,
            )
        mock_batch3.assert_called_once()
        self.assertFalse(res3["skipped"])
        self.assertTrue(res3["embedded"])

    def test_backfill_embeddings_action_reembeds_missing_and_stale(self) -> None:
        upsert_document(
            "bf-1",
            "a.md",
            "Pump A unembedded doc",
            [{"chunk_id": "bf-1_c0", "page_no": 1, "content": "Pump A unembedded doc", "tags": []}],
            embed=False,
            db_path=self.db_path,
        )
        upsert_document(
            "bf-2",
            "b.md",
            "Pump B stale model doc",
            [{"chunk_id": "bf-2_c0", "page_no": 1, "content": "Pump B stale model doc", "tags": []}],
            embed=False,
            embeddings=[[1.0, 0.0]],
            embedding_model="old-model",
            db_path=self.db_path,
        )

        with mock.patch(
            "backend.rag.store.fetch_local_embeddings_batch",
            side_effect=lambda texts, **_kw: [[0.5, 0.5, 0.5] for _ in texts],
        ):
            res = dispatch_rag_action(
                "backfill_embeddings",
                {
                    "profile_embed_model": "BAAI/bge-m3",
                    "db_path": self.db_path,
                },
            )
        self.assertEqual(res["backfilled_docs"], 2)
        self.assertEqual(res["failed_docs"], 0)
        stats = kb_stats(role="admin", db_path=self.db_path)
        self.assertEqual(stats["embedded_documents"], 2)

    def test_fetch_embeddings_retries_transient_error_and_supports_openai_api(self) -> None:
        class _FakeResp:
            def __init__(self, payload: dict) -> None:
                self._raw = json.dumps(payload).encode("utf-8")

            def read(self) -> bytes:
                return self._raw

            def __enter__(self) -> "_FakeResp":
                return self

            def __exit__(self, *args: object) -> None:
                return None

        calls = {"n": 0}

        def fake_urlopen(req, timeout=20.0):
            calls["n"] += 1
            if calls["n"] == 1:
                raise urllib.error.URLError("transient reset")
            return _FakeResp({"embeddings": [[0.3, 0.4]]})

        with (
            mock.patch.dict(os.environ, {"LC_RAG_EMBED": "1"}),
            mock.patch("backend.rag.store.urllib.request.urlopen", side_effect=fake_urlopen),
            mock.patch("backend.rag.store.time.sleep"),
        ):
            vecs = fetch_local_embeddings_batch(
                ["hello"],
                base_url="http://127.0.0.1:11434",
                model_id="nomic-embed-text",
                max_retries=2,
            )
        self.assertEqual(calls["n"], 2)
        self.assertEqual(vecs, [[0.3, 0.4]])

        # OpenAI-compatible /v1/embeddings
        seen_urls: list[str] = []

        def fake_openai(req, timeout=20.0):
            seen_urls.append(req.full_url)
            return _FakeResp({"data": [{"index": 1, "embedding": [0.0, 1.0]}, {"index": 0, "embedding": [1.0, 0.0]}]})

        with (
            mock.patch.dict(os.environ, {"LC_RAG_EMBED": "1"}),
            mock.patch("backend.rag.store.urllib.request.urlopen", side_effect=fake_openai),
        ):
            vecs_oai = fetch_local_embeddings_batch(
                ["first", "second"],
                base_url="http://127.0.0.1:8000",
                model_id="BAAI/bge-m3",
                embed_api="openai",
            )
        self.assertEqual(seen_urls, ["http://127.0.0.1:8000/v1/embeddings"])
        self.assertEqual(vecs_oai, [[1.0, 0.0], [0.0, 1.0]])


class RagTagBoostRbacAndAbstentionTests(unittest.TestCase):
    def test_lowercase_tag_boost_and_boundary_psv10_vs_psv101(self) -> None:
        chunks = [
            {"chunk_id": "c_101", "content": "Safety relief valve PSV-101 discharge header.", "tags": ["PSV-101"]},
            {"chunk_id": "c_10", "content": "Safety relief valve PSV-10 pilot line.", "tags": ["PSV-10"]},
            {"chunk_id": "c_hcvaa", "content": "Control valve HCVAA-101 trim inspection.", "tags": ["HCVAA-101"]},
        ]
        # Query PSV-10 must boost c_10 and NOT c_101.
        base = {"c_101": 0.0, "c_10": 0.0, "c_hcvaa": 0.0}
        by_id = {c["chunk_id"]: c for c in chunks}
        boosted = _apply_tag_boost(base, "check psv-10 status", by_id, tag_boost=2.0)
        self.assertGreater(boosted["c_10"], 0.0)
        self.assertEqual(boosted["c_101"], 0.0)

        # Lowercase 5-letter MRPL tag must boost HCVAA-101 in bm25_scores.
        scores = bm25_scores("inspect hcvaa-101 valve", chunks)
        self.assertGreater(scores["c_hcvaa"], scores["c_101"])

    def test_single_digit_unit_ids_retained_in_fts_query(self) -> None:
        expr = _sanitize_fts5_query("Train 1 Unit 2 startup")
        self.assertIn('"1"', expr)
        self.assertIn('"2"', expr)
        self.assertIn('"Train"', expr)
        self.assertIn('"Unit"', expr)

    def test_rbac_prefilter_prevents_restricted_docs_starving_authorized_user(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = str(Path(td) / "rbac_starve.db")
            old = os.environ.get("LC_RAG_EMBED")
            os.environ["LC_RAG_EMBED"] = "0"
            try:
                # 15 high-scoring internal docs restricted ONLY to admin
                for i in range(15):
                    text = "hydrocracker catalyst hydrocracker catalyst hydrocracker catalyst " * 5
                    upsert_document(
                        f"admin-only-{i}",
                        f"secret_{i}.md",
                        text,
                        [{"chunk_id": f"ao-{i}", "page_no": 1, "content": text, "tags": []}],
                        classification="internal",
                        allowed_roles=["admin"],
                        embed=False,
                        db_path=db_path,
                    )
                # 1 authorized reviewer doc with weaker term frequency
                upsert_document(
                    "rev-ok",
                    "public_note.md",
                    "Overview note mentioning hydrocracker once.",
                    [{"chunk_id": "rev-0", "page_no": 1, "content": "Overview note mentioning hydrocracker once.", "tags": []}],
                    classification="internal",
                    allowed_roles=["admin", "engineer", "reviewer"],
                    embed=False,
                    db_path=db_path,
                )

                hits = fts_search("hydrocracker", role="reviewer", limit=5, db_path=db_path)
                self.assertEqual([h[0] for h in hits], ["rev-0"])
            finally:
                if old is None:
                    os.environ.pop("LC_RAG_EMBED", None)
                else:
                    os.environ["LC_RAG_EMBED"] = old

    def test_irrelevant_query_returns_low_confidence_abstention(self) -> None:
        chunks = [
            {
                "chunk_id": "c1",
                "document_id": "d1",
                "content": "Refinery boiler feedwater deaerator SOP.",
                "embedding": [1.0, 0.0],
            }
        ]
        res = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "quantum banana spaceship",
                "chunks": chunks,
                "query_embedding": [0.05, 0.998],
                "top_k": 3,
            },
        )
        self.assertTrue(res["low_confidence"])
        self.assertIsNotNone(res["abstention_reason"])

    def test_extractors_log_fallback_errors_to_stderr(self) -> None:
        fake_pdf = b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"
        stderr_buf = io.StringIO()
        with (
            mock.patch("backend.rag.extractors.shutil.which", return_value="/usr/bin/pdftotext"),
            mock.patch("backend.rag.extractors.subprocess.run", side_effect=OSError("boom")),
            mock.patch("sys.stderr", stderr_buf),
        ):
            with self.assertRaises(ValueError):
                extract_pdf_text(fake_pdf)
        self.assertIn("pdftotext", stderr_buf.getvalue())


if __name__ == "__main__":
    unittest.main()
