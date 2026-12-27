"""Unit tests for Stage 1 RAG intelligence upgrades."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from backend.rag.service import (
    _normalize_dedup_key,
    bm25_scores,
    chunk_document,
    dispatch_rag_action,
)
from backend.rag.store import _sanitize_fts5_query, kb_overview, upsert_document


class RagStopwordTests(unittest.TestCase):
    def test_sanitize_fts5_query_meta_question_returns_empty(self) -> None:
        meta = (
            "What are the details in your KB? "
            "Generally, just acknowledge it in one word."
        )
        self.assertEqual(_sanitize_fts5_query(meta), "")

    def test_sanitize_fts5_query_keeps_domain_terms(self) -> None:
        expr = _sanitize_fts5_query(
            "What is the marine open policy? Tell me details about it."
        )
        self.assertIn('"marine"', expr)
        self.assertIn('"open"', expr)
        self.assertIn('"policy"', expr)
        self.assertNotIn('"what"', expr.lower())
        self.assertNotIn('"details"', expr.lower())
        self.assertNotIn('"about"', expr.lower())

    def test_sanitize_fts5_query_strips_punctuation_and_single_chars(self) -> None:
        expr = _sanitize_fts5_query("...a, (marine!), x-? policy;  P-101.")
        self.assertIn('"marine"', expr)
        self.assertIn('"policy"', expr)
        self.assertIn('"P-101"', expr)
        self.assertNotIn('"a"', expr.lower())
        self.assertNotIn('"x"', expr.lower())

    def test_bm25_scores_filters_stopwords(self) -> None:
        chunks = [
            {"chunk_id": "c1", "content": "The document details in your knowledge base."},
            {"chunk_id": "c2", "content": "Marine open cargo policy endorsement schedule."},
        ]
        meta_scores = bm25_scores(
            "What are the details in your KB? Generally, just acknowledge it in one word.",
            chunks,
        )
        self.assertEqual(meta_scores["c1"], 0.0)
        self.assertEqual(meta_scores["c2"], 0.0)

        domain_scores = bm25_scores("marine open policy", chunks)
        self.assertGreater(domain_scores["c2"], 0.0)
        self.assertEqual(domain_scores["c1"], 0.0)


class RagDedupAndDiversityTests(unittest.TestCase):
    def test_normalize_dedup_key_ignores_case_and_whitespace(self) -> None:
        k1 = _normalize_dedup_key("Standard   Insurance\n\tPolicy Clause A")
        k2 = _normalize_dedup_key("standard insurance policy clause a")
        k3 = _normalize_dedup_key("Completely different endorsement text")
        self.assertEqual(k1, k2)
        self.assertNotEqual(k1, k3)

    def test_hybrid_search_deduplicates_and_enforces_per_doc_diversity(self) -> None:
        chunks = [
            # Exact duplicate boilerplate across docA and docB (only whitespace differs).
            {
                "chunk_id": "a1",
                "document_id": "docA",
                "filename": "alpha.pdf",
                "source_path": "/data/policies/Marine/Import/alpha.pdf",
                "doc_type": "policy",
                "content": "Marine cargo open policy covers transit risks worldwide.",
                "embedding": [1.0, 0.0],
            },
            {
                "chunk_id": "b1",
                "document_id": "docB",
                "filename": "beta.pdf",
                "source_path": "/data/policies/Marine/Export/beta.pdf",
                "doc_type": "policy",
                "content": "Marine cargo   open policy\ncovers transit risks worldwide.",
                "embedding": [0.99, 0.01],
            },
            # Four distinct chunks in docA to verify max_per_doc=2 when top_k>=4.
            {
                "chunk_id": "a2",
                "document_id": "docA",
                "filename": "alpha.pdf",
                "source_path": "/data/policies/Marine/Import/alpha.pdf",
                "doc_type": "policy",
                "content": "Marine clause two covers general average contribution.",
                "embedding": [0.95, 0.05],
            },
            {
                "chunk_id": "a3",
                "document_id": "docA",
                "filename": "alpha.pdf",
                "source_path": "/data/policies/Marine/Import/alpha.pdf",
                "doc_type": "policy",
                "content": "Marine clause three covers war and strikes endorsement.",
                "embedding": [0.92, 0.08],
            },
            {
                "chunk_id": "a4",
                "document_id": "docA",
                "filename": "alpha.pdf",
                "source_path": "/data/policies/Marine/Import/alpha.pdf",
                "doc_type": "policy",
                "content": "Marine clause four covers warehouse to warehouse transit.",
                "embedding": [0.90, 0.10],
            },
            # Distinct chunks from docC and docD.
            {
                "chunk_id": "c1",
                "document_id": "docC",
                "filename": "gamma.pdf",
                "source_path": "/data/policies/Fire/gamma.pdf",
                "doc_type": "policy",
                "content": "Marine fire extension for port coal stock storage.",
                "embedding": [0.85, 0.15],
            },
            {
                "chunk_id": "d1",
                "document_id": "docD",
                "filename": "delta.pdf",
                "source_path": "/data/policies/GMC/delta.pdf",
                "doc_type": "policy",
                "content": "Marine travel benefit rider for group employees.",
                "embedding": [0.80, 0.20],
            },
        ]

        res = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "marine",
                "chunks": chunks,
                "query_embedding": [1.0, 0.0],
                "top_k": 4,
            },
        )
        hits = res["hits"]
        self.assertEqual(len(hits), 4)

        hit_ids = [h["chunk_id"] for h in hits]
        # Duplicate b1 must be dropped because a1 has identical normalized text.
        self.assertIn("a1", hit_ids)
        self.assertNotIn("b1", hit_ids)

        # docA must be capped at 2 in top_k=4 when docC and docD are available.
        doc_a_hits = [h for h in hits if h["document_id"] == "docA"]
        self.assertLessEqual(len(doc_a_hits), 2)
        self.assertIn("c1", hit_ids)
        self.assertIn("d1", hit_ids)

        # Hit metadata includes source_path, doc_type, and folder.
        first = hits[0]
        self.assertEqual(first["source_path"], "/data/policies/Marine/Import/alpha.pdf")
        self.assertEqual(first["doc_type"], "policy")
        self.assertIn("Marine/Import", first["folder"])

    def test_hybrid_search_fills_remaining_slots_from_deferred(self) -> None:
        chunks = [
            {
                "chunk_id": f"a{i}",
                "document_id": "docA",
                "filename": "alpha.pdf",
                "content": f"Marine endorsement section {i} details unique term_{i}.",
                "embedding": [1.0 - i * 0.01, i * 0.01],
            }
            for i in range(4)
        ]
        res = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "marine endorsement",
                "chunks": chunks,
                "query_embedding": [1.0, 0.0],
                "top_k": 4,
            },
        )
        self.assertEqual(res["count"], 4)

    def test_hybrid_search_empty_fts_meta_query_uses_vector_or_returns_empty(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            db_path = str(Path(td) / "meta_test.db")
            upsert_document(
                "d1",
                "policy.pdf",
                "Marine cargo policy",
                [{"chunk_id": "d1_c0", "content": "Marine cargo policy", "page_no": 1, "tags": []}],
                embed=False,
                db_path=db_path,
            )
            res = dispatch_rag_action(
                "hybrid_search",
                {
                    "query": "What are the details in your KB? Generally, just acknowledge it.",
                    "db_path": db_path,
                    "top_k": 5,
                },
            )
            self.assertEqual(res["count"], 0)
            self.assertEqual(res["hits"], [])


class RagOverviewTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self._tmp.name) / "overview.db")
        self._old_embed = os.environ.get("LC_RAG_EMBED")
        os.environ["LC_RAG_EMBED"] = "0"

        docs = [
            (
                "doc1",
                "import_a.pdf",
                "/Users/test/Policy Document 1/OPG Power Generation/Marine/Import/import_a.pdf",
                "insurance",
                "internal",
                "policy",
                2,
            ),
            (
                "doc2",
                "import_b.pdf",
                "/Users/test/Policy Document 1/OPG Power Generation/Marine/Import/import_b.pdf",
                "insurance",
                "internal",
                "policy",
                3,
            ),
            (
                "doc3",
                "truck_01.pdf",
                "/Users/test/Policy Document 1/OPG Power Generation/Vehicle - Trucks/truck_01.pdf",
                "insurance",
                "internal",
                "policy",
                1,
            ),
            (
                "doc4",
                "dispute.pdf",
                "/Users/test/Policy Document 1/Legal/dispute.pdf",
                "legal",
                "restricted",
                "legal_notice",
                4,
            ),
            (
                "doc5",
                "readme.txt",
                "",
                "general",
                "public",
                "notes",
                1,
            ),
        ]
        for doc_id, fname, src, dept, cls, dtype, n_chunks in docs:
            chunks = [
                {
                    "chunk_id": f"{doc_id}_c{i}",
                    "page_no": 1,
                    "content": f"{fname} chunk {i}",
                    "tags": [],
                }
                for i in range(n_chunks)
            ]
            upsert_document(
                doc_id,
                fname,
                f"text for {fname}",
                chunks,
                embed=False,
                department=dept,
                classification=cls,
                doc_type=dtype,
                source_path=src,
                db_path=self.db_path,
            )

    def tearDown(self) -> None:
        if self._old_embed is None:
            os.environ.pop("LC_RAG_EMBED", None)
        else:
            os.environ["LC_RAG_EMBED"] = self._old_embed
        self._tmp.cleanup()

    def test_kb_overview_groups_by_relative_folder_and_respects_rbac(self) -> None:
        admin_res = dispatch_rag_action(
            "kb_overview",
            {"user_role": "admin", "db_path": self.db_path},
        )
        self.assertEqual(admin_res["total_documents"], 5)
        self.assertEqual(admin_res["total_chunks"], 11)
        self.assertEqual(admin_res["departments"]["insurance"], 3)
        self.assertEqual(admin_res["departments"]["legal"], 1)
        self.assertEqual(admin_res["classifications"]["restricted"], 1)
        self.assertEqual(admin_res["doc_types"]["policy"], 3)

        folders = {g["folder"]: g for g in admin_res["folder_groups"]}
        self.assertIn("OPG Power Generation/Marine/Import", folders)
        self.assertEqual(folders["OPG Power Generation/Marine/Import"]["doc_count"], 2)
        self.assertEqual(folders["OPG Power Generation/Marine/Import"]["chunk_count"], 5)
        self.assertEqual(
            folders["OPG Power Generation/Marine/Import"]["sample_files"],
            ["import_a.pdf", "import_b.pdf"],
        )
        self.assertIn("OPG Power Generation/Vehicle - Trucks", folders)
        self.assertIn("Legal", folders)
        self.assertIn("Root (top-level)", folders)

        # Sorting: doc_count DESC -> Marine/Import (2) must come first.
        self.assertEqual(
            admin_res["folder_groups"][0]["folder"],
            "OPG Power Generation/Marine/Import",
        )
        self.assertIn("5 documents, 11 chunks", admin_res["summary_text"])
        self.assertIn("OPG Power Generation/Marine/Import (2 docs, 5 chunks)", admin_res["summary_text"])

        # Reviewer cannot see restricted legal document.
        rev_res = kb_overview(role="reviewer", db_path=self.db_path)
        self.assertEqual(rev_res["total_documents"], 4)
        rev_folders = {g["folder"] for g in rev_res["folder_groups"]}
        self.assertNotIn("Legal", rev_folders)

        # Truncation via max_groups sets remaining_groups.
        trunc_res = kb_overview(role="admin", max_groups=2, db_path=self.db_path)
        self.assertEqual(len(trunc_res["folder_groups"]), 2)
        self.assertEqual(trunc_res["remaining_groups"], 2)
        self.assertIn("2 more folder(s)", trunc_res["summary_text"])


class RagOversizeChunkTests(unittest.TestCase):
    def test_chunk_document_splits_8000_char_block_within_max_chars(self) -> None:
        sentence = (
            "The insured vessel is covered under Marine Cargo Open Policy "
            "for all transit risks including loading and unloading operations. "
        )
        long_block = sentence * 70  # ~8,600 chars single paragraph
        self.assertGreater(len(long_block), 8000)

        chunks = chunk_document(long_block, document_id="big_doc", page_no=1, max_chars=900)
        self.assertGreaterEqual(len(chunks), 9)
        for chunk in chunks:
            self.assertLessEqual(len(chunk["content"]), 900)
            self.assertTrue(chunk["content"].strip())

    def test_chunk_document_hard_cuts_unbroken_token_over_max_chars(self) -> None:
        unbroken = "X" * 2500
        chunks = chunk_document(unbroken, document_id="raw", page_no=1, max_chars=900)
        self.assertEqual(len(chunks), 3)
        for chunk in chunks:
            self.assertLessEqual(len(chunk["content"]), 900)


if __name__ == "__main__":
    unittest.main()
