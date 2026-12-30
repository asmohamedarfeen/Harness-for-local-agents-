"""TDD tests for v4.3 zero-silent-fallback RAG hardening and ML optimizations."""

from __future__ import annotations

import base64
import io
import json
import math
import os
import sqlite3
import struct
import tempfile
import time
import unittest
import urllib.error
import zlib
from pathlib import Path
from unittest import mock

from backend.rag.extractors import extract_pdf_text, extract_text_from_bytes, get_extract_engine
from backend.rag.ingest_queue import ingest_folder
from backend.rag.pgvector_store import PgVectorStore
from backend.rag.service import (
    _chunk_multipage_text,
    dispatch_rag_action,
    rerank_hits,
    verify_citations,
)
from backend.rag.store import (
    fetch_local_embeddings_batch,
    pack_vector,
    rag_health,
    unpack_vector,
    upsert_document,
)


def _make_minimal_flate_pdf(page_texts: list[str]) -> bytes:
    """Build a minimal valid PDF with one FlateDecode stream per page (pure stdlib)."""
    parts: list[bytes] = [b"%PDF-1.4\n"]
    for idx, text in enumerate(page_texts, start=1):
        escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        raw_stream = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1")
        comp = zlib.compress(raw_stream)
        parts.append(
            f"{idx} 0 obj\n<< /Length {len(comp)} /Filter /FlateDecode >>\nstream\n".encode("ascii")
            + comp
            + b"\nendstream\nendobj\n"
        )
    parts.append(b"%%EOF\n")
    return b"".join(parts)


class EmbeddingCircuitBreakerTests(unittest.TestCase):
    def test_batch_connection_refused_fails_fast_without_99_call_storm(self) -> None:
        calls = {"n": 0}
        stderr_buf = io.StringIO()

        def fake_urlopen(req, timeout=20.0):
            calls["n"] += 1
            raise urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))

        texts = [f"chunk text {i}" for i in range(64)]  # 2 full 32-chunk batches
        with (
            mock.patch.dict(os.environ, {"LC_RAG_EMBED": "1"}),
            mock.patch("backend.rag.store.urllib.request.urlopen", side_effect=fake_urlopen),
            mock.patch("backend.rag.store.time.sleep"),
            mock.patch("sys.stderr", stderr_buf),
        ):
            vecs = fetch_local_embeddings_batch(
                texts,
                base_url="http://127.0.0.1:11434",
                model_id="nomic-embed-text",
                batch_size=32,
                max_retries=2,
            )

        self.assertEqual(len(vecs), 64)
        self.assertTrue(all(v is None for v in vecs))
        # Must probe once and trip breaker — NOT 64*3 + 6 = 198 calls!
        self.assertLessEqual(calls["n"], 3)
        self.assertIn("circuit breaker", stderr_buf.getvalue().lower())

    def test_batch_timeout_trips_breaker_after_single_batch_probe(self) -> None:
        calls = {"n": 0}
        stderr_buf = io.StringIO()

        def fake_urlopen(req, timeout=20.0):
            calls["n"] += 1
            raise TimeoutError("timed out")

        texts = [f"chunk text {i}" for i in range(32)]
        with (
            mock.patch.dict(os.environ, {"LC_RAG_EMBED": "1"}),
            mock.patch("backend.rag.store.urllib.request.urlopen", side_effect=fake_urlopen),
            mock.patch("backend.rag.store.time.sleep"),
            mock.patch("sys.stderr", stderr_buf),
        ):
            vecs = fetch_local_embeddings_batch(
                texts,
                base_url="http://127.0.0.1:11434",
                model_id="nomic-embed-text",
                batch_size=32,
                max_retries=2,
            )

        self.assertEqual(vecs, [None] * 32)
        # Only the 3 batch probe attempts, never the 32 * 3 = 96 per-chunk fallback calls.
        self.assertEqual(calls["n"], 3)
        self.assertIn("circuit breaker", stderr_buf.getvalue().lower())

    def test_openai_batch_outage_trips_breaker_across_remaining_batches(self) -> None:
        calls = {"n": 0}
        stderr_buf = io.StringIO()

        def fake_urlopen(req, timeout=20.0):
            calls["n"] += 1
            raise urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))

        texts = [f"chunk {i}" for i in range(96)]
        with (
            mock.patch.dict(os.environ, {"LC_RAG_EMBED": "1"}),
            mock.patch("backend.rag.store.urllib.request.urlopen", side_effect=fake_urlopen),
            mock.patch("backend.rag.store.time.sleep"),
            mock.patch("sys.stderr", stderr_buf),
        ):
            vecs = fetch_local_embeddings_batch(
                texts,
                base_url="http://127.0.0.1:8000",
                model_id="BAAI/bge-m3",
                embed_api="openai",
                batch_size=32,
                max_retries=2,
            )

        self.assertEqual(len(vecs), 96)
        self.assertTrue(all(v is None for v in vecs))
        self.assertLessEqual(calls["n"], 3)
        self.assertIn("circuit breaker", stderr_buf.getvalue().lower())


class UnpackVectorFiniteGuardTests(unittest.TestCase):
    def test_unpack_vector_returns_none_for_nan_and_inf(self) -> None:
        for bad_val in (float("nan"), float("inf"), float("-inf")):
            with self.subTest(bad=bad_val):
                blob = struct.pack("<3f", 0.5, bad_val, 0.25)
                self.assertIsNone(unpack_vector(blob))

    def test_unpack_vector_roundtrip_valid_and_empty(self) -> None:
        self.assertEqual(unpack_vector(b""), [])
        blob = pack_vector([0.25, -0.5, 1.0])
        out = unpack_vector(blob)
        self.assertIsNotNone(out)
        assert out is not None
        for a, b in zip([0.25, -0.5, 1.0], out):
            self.assertAlmostEqual(a, b, places=5)

    def test_load_candidate_chunks_skips_corrupt_nan_blob_without_crash(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = str(Path(td) / "nan_blob.db")
            upsert_document(
                "d1",
                "d1.md",
                "Compressor K-101 seal gas SOP.",
                [{"chunk_id": "d1_c0", "page_no": 1, "content": "Compressor K-101 seal gas SOP.", "tags": ["K-101"]}],
                embed=False,
                db_path=db_path,
            )
            bad_blob = struct.pack("<2f", 1.0, float("nan"))
            conn = sqlite3.connect(db_path)
            try:
                conn.execute(
                    "UPDATE document_chunks SET embedding_blob = ?, embedding_dim = 2, embedding_model = 'nomic-embed-text' "
                    "WHERE chunk_id = 'd1_c0'",
                    (bad_blob,),
                )
                conn.commit()
            finally:
                conn.close()

            res = dispatch_rag_action(
                "hybrid_search",
                {
                    "query": "K-101",
                    "query_embedding": [1.0, 0.0],
                    "db_path": db_path,
                    "top_k": 5,
                },
            )
            self.assertEqual(res["count"], 1)
            self.assertEqual(res["hits"][0]["vector_score"], 0.0)


class IngestDegradedAndQuarantineTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.corpus = self.root / "corpus"
        self.corpus.mkdir()
        self.db_path = str(self.root / "ingest_v43.db")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_embed_failure_surfaces_degraded_bm25_status_and_warning(self) -> None:
        (self.corpus / "sop.md").write_text("Hydrocracker pump P-201A startup note.", encoding="utf-8")
        stderr_buf = io.StringIO()
        with (
            mock.patch("backend.rag.ingest_queue.fetch_local_embeddings_batch", side_effect=lambda texts, **_: [None] * len(texts)),
            mock.patch("sys.stderr", stderr_buf),
        ):
            res = ingest_folder(
                self.corpus,
                embed=True,
                db_path=self.db_path,
            )

        self.assertEqual(res["indexed_files"], 1)  # backwards-compatible
        self.assertEqual(res["degraded_files"], 1)
        self.assertEqual(res["ingest_status"], "indexed_degraded_bm25")
        self.assertEqual(res["summary"]["degraded_files"], 1)
        self.assertEqual(res["summary"]["ingest_status"], "indexed_degraded_bm25")
        self.assertTrue(any("indexed_degraded_bm25" in w for w in res["warnings"]))
        self.assertIn("indexed_degraded_bm25", stderr_buf.getvalue())

    def test_quarantined_and_rejected_ocr_output_is_held_and_not_indexed(self) -> None:
        (self.corpus / "bad_scan.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        (self.corpus / "rejected_scan.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
        (self.corpus / "good_scan.png").write_bytes(b"\x89PNG\r\n\x1a\nvalid")
        seen_calls: list[tuple[str, dict]] = []

        def fake_ocr(action: str, args: dict) -> dict:
            seen_calls.append((action, dict(args)))
            if action == "inspect_pdf":
                return {
                    "pages": [
                        {
                            "page_no": 1,
                            "text": "Garbled rejected PDF text.",
                            "engine": "vlm-escalated",
                            "quality": 0.25,
                            "route_tier": "vlm",
                            "review_status": "rejected",
                            "qa_verified": False,
                            "tile_refs": [{"tile_id": "r00_c00", "x": 0, "y": 0, "width": 512, "height": 512}],
                        }
                    ],
                    "review_status": "rejected",
                    "qa_verified": False,
                }
            b64 = args["image_b64"]
            raw = base64.b64decode(b64)
            if raw.endswith(b"fake"):
                return {
                    "text": "Low confidence quarantined OCR PSV-999.",
                    "engine": "glm-ocr",
                    "quality": 0.42,
                    "route_tier": "ocr",
                    "review_status": "quarantined",
                    "qa_verified": False,
                    "tile_refs": [{"tile_id": "r01_c00", "x": 0, "y": 512, "width": 512, "height": 512}],
                }
            return {
                "text": "Verified OCR valve HCVAA-301 set pressure 12 bar.",
                "engine": "glm-ocr:q8_0",
                "quality": 0.94,
                "route_tier": "ocr",
                "review_status": "auto_pass",
                "qa_verified": True,
                "tile_refs": [{"tile_id": "r00_c01", "x": 512, "y": 0, "width": 512, "height": 512}],
            }

        with mock.patch("backend.ocr.service.dispatch_ocr_action", side_effect=fake_ocr):
            res = ingest_folder(
                self.corpus,
                embed=False,
                ocr_fallback=True,
                profile_ocr_model="custom-ocr:q8",
                profile_vlm_model="custom-vlm:9b",
                db_path=self.db_path,
            )

        # Verify profile models were forwarded to OCR worker.
        for _, call_args in seen_calls:
            self.assertEqual(call_args.get("profile_ocr_model"), "custom-ocr:q8")
            self.assertEqual(call_args.get("profile_vlm_model"), "custom-vlm:9b")

        self.assertEqual(res["indexed_files"], 1)
        self.assertEqual(res["quarantined_files"], 2)
        self.assertEqual(res["skipped_files"], 2)
        self.assertEqual(res["summary"]["quarantined_files"], 2)

        # Quarantined/rejected text must NOT be in RAG index.
        q_hits = dispatch_rag_action("hybrid_search", {"query": "PSV-999", "db_path": self.db_path})
        self.assertEqual(q_hits["count"], 0)
        r_hits = dispatch_rag_action("hybrid_search", {"query": "Garbled rejected", "db_path": self.db_path})
        self.assertEqual(r_hits["count"], 0)

        # Approved OCR text MUST be indexed with full provenance preserved.
        g_hits = dispatch_rag_action("hybrid_search", {"query": "HCVAA-301", "db_path": self.db_path})
        self.assertEqual(g_hits["count"], 1)
        hit = g_hits["hits"][0]
        self.assertEqual(hit["ocr_engine"], "glm-ocr:q8_0")
        self.assertAlmostEqual(hit["ocr_quality"], 0.94, places=3)
        self.assertEqual(hit["route_tier"], "ocr")
        self.assertEqual(hit["tile_id"], "r00_c01")


class ExtractorStdlibFallbackTests(unittest.TestCase):
    def test_stdlib_pdf_fallback_joins_pages_with_form_feed_and_surfaces_engine(self) -> None:
        pdf_bytes = _make_minimal_flate_pdf(["Page One Alpha", "Page Two Beta", "Page Three Gamma"])
        # Force stdlib fallback by hiding fitz, pypdf, and pdftotext.
        with (
            mock.patch.dict("sys.modules", {"fitz": None, "pypdf": None}),
            mock.patch("backend.rag.extractors.shutil.which", return_value=None),
        ):
            text, meta = extract_pdf_text(pdf_bytes)

        self.assertIn("\f", text)
        pages = text.split("\f")
        self.assertEqual(len(pages), 3)
        self.assertIn("Page One Alpha", pages[0])
        self.assertIn("Page Two Beta", pages[1])
        self.assertIn("Page Three Gamma", pages[2])
        self.assertEqual(meta["engine"], "stdlib")
        self.assertEqual(meta["extract_engine"], "stdlib")
        self.assertEqual(get_extract_engine(meta), "stdlib")
        self.assertTrue(meta["degraded"])

    def test_extract_text_from_bytes_surfaces_extract_engine_for_text(self) -> None:
        text, meta = extract_text_from_bytes("notes.md", b"Hello refinery")
        self.assertEqual(text, "Hello refinery")
        self.assertTrue(get_extract_engine(meta))
        self.assertEqual(meta["extract_engine"], get_extract_engine(meta))


class RetrievalFloorConfidenceAndTileTests(unittest.TestCase):
    def test_negative_and_noise_cosine_excluded_from_vector_ids_and_rrf(self) -> None:
        chunks = [
            {
                "chunk_id": "good",
                "document_id": "d1",
                "content": "Valve PSV-101 calibration procedure.",
                "embedding": [0.95, 0.312],
            },
            {
                "chunk_id": "noise",
                "document_id": "d2",
                "content": "Cafeteria lunch menu Thursday.",
                "embedding": [0.05, 0.998],
            },
            {
                "chunk_id": "neg",
                "document_id": "d3",
                "content": "Parking lot badge policy.",
                "embedding": [-0.9, 0.435],
            },
        ]
        res = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "unrelated xyzzy",
                "chunks": chunks,
                "query_embedding": [1.0, 0.0],
                "min_cosine": 0.15,
                "min_bm25": 1.5,
                "top_k": 5,
            },
        )
        hit_ids = [h["chunk_id"] for h in res["hits"]]
        self.assertEqual(hit_ids, ["good"])
        self.assertNotIn("noise", hit_ids)
        self.assertNotIn("neg", hit_ids)

    def test_weak_fts5_match_does_not_bypass_low_confidence(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = str(Path(td) / "weak_bm25.db")
            upsert_document(
                "d1",
                "manual.md",
                "Boiler feedwater system note with incidental common word pressure repeated once.",
                [
                    {
                        "chunk_id": "d1_c0",
                        "page_no": 1,
                        "content": "Boiler feedwater system note with incidental common word pressure repeated once.",
                        "tags": [],
                    }
                ],
                embed=False,
                embeddings=[[0.05, 0.998]],
                embedding_model="nomic-embed-text",
                db_path=db_path,
            )
            # Single weak FTS5 match produces bm25 ~ 0.0..0.5 (< 1.5) and cosine ~ 0.05 (< 0.15).
            res = dispatch_rag_action(
                "hybrid_search",
                {
                    "query": "pressure",
                    "query_embedding": [1.0, 0.0],
                    "min_cosine": 0.15,
                    "min_bm25": 1.5,
                    "db_path": db_path,
                    "top_k": 5,
                },
            )
            self.assertTrue(res["low_confidence"])
            self.assertEqual(res["abstention_reason"], "below_confidence_threshold")

    def test_chunk_multipage_text_preserves_tile_segments(self) -> None:
        text = "Page one fallback text.\fPage two fallback text."
        tile_segments = [
            {
                "page_no": 1,
                "text": "Tile 1A PSV-101 header line.",
                "tile_id": "r00_c00",
                "ocr_engine": "glm-ocr:q8_0",
                "ocr_quality": 0.95,
                "bbox_json": '{"x":0,"y":0,"w":500,"h":500}',
            },
            {
                "page_no": 2,
                "text": "Tile 2B HCVAA-202 relief line.",
                "tile_id": "r01_c01",
                "ocr_engine": "glm-ocr:q8_0",
                "ocr_quality": 0.88,
                "bbox_json": '{"x":500,"y":500,"w":500,"h":500}',
            },
        ]
        chunks = _chunk_multipage_text(
            text,
            "pid-mp",
            default_page_no=1,
            max_chars=900,
            filename="pid.pdf",
            tile_segments=tile_segments,
        )
        tile_ids = {c.get("tile_id") for c in chunks}
        self.assertEqual(tile_ids, {"r00_c00", "r01_c01"})
        by_tile = {c["tile_id"]: c for c in chunks}
        self.assertEqual(by_tile["r00_c00"]["page_no"], 1)
        self.assertEqual(by_tile["r01_c01"]["page_no"], 2)
        self.assertIn("PSV-101", by_tile["r00_c00"]["tags"])
        self.assertIn("HCVAA-202", by_tile["r01_c01"]["tags"])

    def test_chunk_multipage_text_preserves_tile_segments_without_page_no(self) -> None:
        text = "Page one fallback.\fPage two fallback."
        tile_segments = [
            {
                "text": "Unnumbered tile segment for PSV-500.",
                "tile_id": "r00_c02",
                "ocr_engine": "glm-ocr",
                "ocr_quality": 0.91,
            }
        ]
        chunks = _chunk_multipage_text(
            text,
            "pid-mp2",
            default_page_no=1,
            max_chars=900,
            tile_segments=tile_segments,
        )
        self.assertTrue(any(c.get("tile_id") == "r00_c02" for c in chunks))


class RerankerTests(unittest.TestCase):
    def test_rerank_hits_promotes_exact_tag_phrase_and_clean_ocr(self) -> None:
        hits = [
            {
                "chunk_id": "noisy_ocr",
                "content": "Low quality valve text maybe seal check.",
                "tags": [],
                "score": 0.032,
                "ocr_quality": 0.35,
            },
            {
                "chunk_id": "exact_match",
                "content": "Relief valve PSV-101 seal pressure test procedure and calibration.",
                "tags": ["PSV-101"],
                "score": 0.030,
                "ocr_quality": 0.98,
            },
            {
                "chunk_id": "wrong_tag",
                "content": "Relief valve PSV-1010 seal pressure test procedure.",
                "tags": ["PSV-1010"],
                "score": 0.031,
                "ocr_quality": 0.95,
            },
        ]
        t0 = time.perf_counter()
        reranked = rerank_hits("PSV-101 seal pressure test", hits)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self.assertEqual(reranked[0]["chunk_id"], "exact_match")
        self.assertIn("rerank_score", reranked[0])
        self.assertIn("rrf_score", reranked[0])
        self.assertLess(elapsed_ms, 5.0)

    def test_rerank_hits_deterministic_tie_order_and_latency_top30(self) -> None:
        hits = [
            {
                "chunk_id": f"c{i:02d}",
                "content": "Generic pump operating note for unit 1.",
                "tags": [],
                "score": 0.02,
            }
            for i in range(30)
        ]
        t0 = time.perf_counter()
        reranked = rerank_hits("pump operating note", hits)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self.assertEqual([h["chunk_id"] for h in reranked], [f"c{i:02d}" for i in range(30)])
        self.assertLess(elapsed_ms, 10.0)

    def test_hybrid_search_respects_enable_rerank_flag(self) -> None:
        chunks = [
            {"chunk_id": "c1", "document_id": "d1", "content": "Relief valve PSV-101 seal pressure.", "embedding": [0.95, 0.312]},
            {"chunk_id": "c2", "document_id": "d2", "content": "General pump maintenance.", "embedding": [0.96, 0.28]},
        ]
        res_on = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "PSV-101 seal pressure",
                "chunks": chunks,
                "query_embedding": [1.0, 0.0],
                "enable_rerank": True,
            },
        )
        self.assertIn("rerank_score", res_on["hits"][0])

        res_off = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "PSV-101 seal pressure",
                "chunks": chunks,
                "query_embedding": [1.0, 0.0],
                "enable_rerank": False,
            },
        )
        self.assertNotIn("rerank_score", res_off["hits"][0])


class CitationVerifierTests(unittest.TestCase):
    def test_verify_citations_valid_answer(self) -> None:
        hits = [
            {
                "document_id": "doc-psv",
                "filename": "psv_sop.pdf",
                "page_no": 4,
                "content": "Safety relief valve PSV-101 is set at 14.5 bar and inspected every 12 months.",
            }
        ]
        answer = "Valve PSV-101 is set at 14.5 bar [psv_sop.pdf · p.4]."
        res = dispatch_rag_action("verify_citations", {"answer_text": answer, "hits": hits})
        self.assertTrue(res["verified"])
        self.assertEqual(res["citation_validity_rate"], 1.0)
        self.assertEqual(res["invalid_citations"], [])
        self.assertEqual(res["unsupported_claims"], [])

    def test_verify_citations_flags_invalid_citation_and_unsupported_claims(self) -> None:
        hits = [
            {
                "document_id": "doc-psv",
                "filename": "psv_sop.pdf",
                "page_no": 4,
                "content": "Safety relief valve PSV-101 is set at 14.5 bar.",
            }
        ]
        answer = (
            "Valve PSV-101 is set at 22.0 bar [psv_sop.pdf · p.4]. "
            "Backup valve HCVAA-999 opens at 10 bar [fake_doc.pdf · p.9]."
        )
        res = verify_citations(answer, hits)
        self.assertFalse(res["verified"])
        self.assertAlmostEqual(res["citation_validity_rate"], 0.5, places=3)
        self.assertIn("fake_doc.pdf · p.9", res["invalid_citations"])
        self.assertIn("22.0 bar", res["unsupported_claims"])
        self.assertIn("HCVAA-999", res["unsupported_claims"])


class RagHealthActionTests(unittest.TestCase):
    def test_rag_health_reports_degraded_and_model_drift(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = str(Path(td) / "health.db")
            upsert_document(
                "d_unemb",
                "a.md",
                "Unembedded doc.",
                [{"chunk_id": "a_c0", "page_no": 1, "content": "Unembedded doc.", "tags": []}],
                embed=False,
                db_path=db_path,
            )
            upsert_document(
                "d_768",
                "b.md",
                "Nomic doc.",
                [{"chunk_id": "b_c0", "page_no": 1, "content": "Nomic doc.", "tags": []}],
                embed=False,
                embeddings=[[1.0] + [0.0] * 767],
                embedding_model="nomic-embed-text",
                db_path=db_path,
            )
            upsert_document(
                "d_1024",
                "c.md",
                "BGE doc.",
                [{"chunk_id": "c_c0", "page_no": 1, "content": "BGE doc.", "tags": []}],
                embed=False,
                embeddings=[[1.0] + [0.0] * 1023],
                embedding_model="BAAI/bge-m3",
                db_path=db_path,
            )

            h = dispatch_rag_action("rag_health", {"db_path": db_path})
            self.assertEqual(h["total_docs"], 3)
            self.assertEqual(h["embedded_docs"], 2)
            self.assertEqual(h["degraded_bm25_docs"], 1)
            self.assertEqual(set(h["embedding_models"]), {"nomic-embed-text", "BAAI/bge-m3"})
            self.assertEqual(set(h["embedding_dims"]), {768, 1024})
            self.assertTrue(h["model_drift_detected"])

            # Single-model DB should have model_drift_detected=False.
            db2 = str(Path(td) / "health_clean.db")
            upsert_document(
                "d_ok",
                "ok.md",
                "Clean doc.",
                [{"chunk_id": "ok_c0", "page_no": 1, "content": "Clean doc.", "tags": []}],
                embed=False,
                embeddings=[[1.0, 0.0]],
                embedding_model="nomic-embed-text",
                db_path=db2,
            )
            h2 = rag_health(db_path=db2)
            self.assertEqual(h2["total_docs"], 1)
            self.assertEqual(h2["embedded_docs"], 1)
            self.assertEqual(h2["degraded_bm25_docs"], 0)
            self.assertFalse(h2["model_drift_detected"])


class PgVectorSqlRbacTests(unittest.TestCase):
    def test_pgvector_hybrid_search_filters_allowed_roles_in_sql_before_limit(self) -> None:
        captured: list[tuple[str, list]] = []

        class _FakeCursor:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return None

            def execute(self, sql, params):
                captured.append((sql, list(params)))

            def fetchall(self):
                return [
                    (
                        "c1",
                        "d1",
                        "public_sop.pdf",
                        1,
                        "Compressor note",
                        ["K-101"],
                        "operations",
                        "internal",
                        ["admin", "engineer", "reviewer"],
                        "sha1",
                        0.91,
                    )
                ]

        class _FakeConn:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return None

            def cursor(self):
                return _FakeCursor()

        store = PgVectorStore(dsn="postgresql://localhost/test")
        with mock.patch.object(store, "_require_connection", return_value=_FakeConn()):
            hits_vec = store.hybrid_search(
                "compressor",
                query_embedding=[1.0, 0.0],
                role="reviewer",
                top_k=5,
            )
            hits_lex = store.hybrid_search(
                "compressor",
                query_embedding=None,
                role="reviewer",
                top_k=5,
            )

        self.assertEqual(len(hits_vec), 1)
        self.assertEqual(len(hits_lex), 1)
        for sql, params in captured:
            where_part = sql.split("WHERE", 1)[1].split("ORDER BY", 1)[0]
            self.assertIn("allowed_roles", where_part)
            self.assertIn("reviewer", params)
            self.assertEqual(params[-1], 5)


class EnsureColumnsRaceTests(unittest.TestCase):
    def test_ensure_columns_ignores_duplicate_column_race(self) -> None:
        from backend.rag.store import _ensure_columns

        class _FakeConn:
            def execute(self, sql: str) -> mock.MagicMock:
                if sql.startswith("PRAGMA table_info"):
                    res = mock.MagicMock()
                    res.fetchall.return_value = [(0, "chunk_id")]
                    return res
                raise sqlite3.OperationalError("duplicate column name: embedding_dim")

        # Must swallow duplicate-column race cleanly without raising.
        _ensure_columns(_FakeConn(), "document_chunks", (("embedding_dim", "INTEGER DEFAULT 0"),))


if __name__ == "__main__":
    unittest.main()
