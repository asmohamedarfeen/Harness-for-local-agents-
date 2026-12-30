"""Phase 1 tests: scalable FTS5 RAG, float32 BLOB vectors, RBAC fail-closed rules, dedup, and 5k benchmark."""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path

from backend.rag.pgvector_store import PgVectorStore, _format_vector_literal
from backend.rag.service import chunk_document, dispatch_rag_action
from backend.rag.store import (
    _parse_allowed_roles,
    create_ingest_job,
    fts_search,
    get_chunk,
    get_document,
    get_ingest_job,
    kb_stats,
    list_documents,
    list_ingest_jobs,
    normalize_classification,
    pack_vector,
    role_can_access,
    unpack_vector,
    update_ingest_job,
    upsert_document,
)


class RagScaleAndRbacTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "rag_test.db"
        self._old_embed = os.environ.get("LC_RAG_EMBED")
        os.environ["LC_RAG_EMBED"] = "0"

    def tearDown(self) -> None:
        if self._old_embed is None:
            os.environ.pop("LC_RAG_EMBED", None)
        else:
            os.environ["LC_RAG_EMBED"] = self._old_embed
        self._tmp.cleanup()

    def test_vector_pack_unpack_roundtrip(self) -> None:
        vec = [0.25, -0.5, 1.0, 0.0, 0.123456]
        blob = pack_vector(vec)
        self.assertEqual(len(blob), len(vec) * 4)
        unpacked = unpack_vector(blob)
        for a, b in zip(vec, unpacked):
            self.assertAlmostEqual(a, b, places=5)

    def test_fail_closed_classification_and_rbac_matrix(self) -> None:
        self.assertEqual(normalize_classification(None), "internal")
        self.assertEqual(normalize_classification(""), "internal")
        self.assertEqual(normalize_classification("resticted"), "restricted")
        self.assertEqual(normalize_classification("top-secret"), "restricted")

        self.assertEqual(_parse_allowed_roles("{corrupt json"), [])
        self.assertEqual(_parse_allowed_roles('"not-a-list"'), [])

        self.assertTrue(role_can_access("admin", "restricted", ["admin"]))
        self.assertTrue(role_can_access("engineer", "confidential", ["admin", "engineer"]))
        self.assertFalse(role_can_access("engineer", "restricted", ["admin", "engineer"]))
        self.assertFalse(role_can_access("engineer", "internal", ["admin"]))
        self.assertTrue(role_can_access("reviewer", "public", ["admin", "engineer", "reviewer"]))
        self.assertTrue(role_can_access("reviewer", "internal", ["admin", "engineer", "reviewer"]))
        self.assertFalse(role_can_access("reviewer", "confidential", ["admin", "engineer", "reviewer"]))
        self.assertFalse(role_can_access("reviewer", "restricted", ["admin", "engineer", "reviewer"]))
        self.assertFalse(role_can_access("ghost", "public", ["ghost"]))
        self.assertTrue(role_can_access("ghost", "public", None))
        self.assertFalse(role_can_access("ghost", "internal", None))

    def test_rbac_filtering_in_hybrid_search_and_reviewer_delete_blocked(self) -> None:
        db = str(self.db_path)
        dispatch_rag_action(
            "index_doc",
            {
                "document_id": "doc-pub",
                "filename": "sop_pub.md",
                "text": "Pump P-101A public startup checklist normal pressure 4.2 bar.",
                "department": "operations",
                "classification": "public",
                "allowed_roles": ["admin", "engineer", "reviewer"],
                "embed": False,
                "db_path": db,
            },
        )
        dispatch_rag_action(
            "index_doc",
            {
                "document_id": "doc-conf",
                "filename": "vendor_bid.md",
                "text": "Pump P-101A confidential vendor pricing negotiation INR 45 crore.",
                "department": "procurement",
                "classification": "confidential",
                "allowed_roles": ["admin", "engineer"],
                "embed": False,
                "db_path": db,
            },
        )
        dispatch_rag_action(
            "index_doc",
            {
                "document_id": "doc-rest",
                "filename": "board_strategy.md",
                "text": "Pump P-101A restricted executive margin forecast.",
                "department": "executive",
                "classification": "restricted",
                "allowed_roles": ["admin"],
                "embed": False,
                "db_path": db,
            },
        )

        # Reviewer sees only public (internal allowed too, never confidential/restricted)
        rev = dispatch_rag_action(
            "hybrid_search",
            {"query": "P-101A", "user_role": "reviewer", "db_path": db},
        )
        rev_ids = {h["document_id"] for h in rev["hits"]}
        self.assertEqual(rev_ids, {"doc-pub"})

        # Engineer sees public + confidential, never restricted
        eng = dispatch_rag_action(
            "hybrid_search",
            {"query": "P-101A", "user_role": "engineer", "db_path": db},
        )
        eng_ids = {h["document_id"] for h in eng["hits"]}
        self.assertEqual(eng_ids, {"doc-pub", "doc-conf"})

        # Admin sees all 3
        adm = dispatch_rag_action(
            "hybrid_search",
            {"query": "P-101A", "user_role": "admin", "db_path": db},
        )
        adm_ids = {h["document_id"] for h in adm["hits"]}
        self.assertEqual(adm_ids, {"doc-pub", "doc-conf", "doc-rest"})

        # Department filter works
        ops = dispatch_rag_action(
            "hybrid_search",
            {"query": "P-101A", "user_role": "admin", "department": "operations", "db_path": db},
        )
        self.assertEqual({h["document_id"] for h in ops["hits"]}, {"doc-pub"})

        # Direct get_document / get_chunk enforce RBAC
        self.assertIsNone(get_document("doc-rest", role="engineer", db_path=db))
        self.assertIsNotNone(get_document("doc-rest", role="admin", db_path=db))
        self.assertIsNone(get_chunk("doc-rest", "doc-rest_p1_c000", role="reviewer", db_path=db))
        self.assertIsNotNone(get_chunk("doc-pub", "doc-pub_p1_c000", role="reviewer", db_path=db))

        # Reviewer cannot delete documents
        with self.assertRaises(PermissionError):
            dispatch_rag_action("delete_doc", {"document_id": "doc-pub", "user_role": "reviewer", "db_path": db})

    def test_dedup_skip_if_unchanged_and_blob_storage(self) -> None:
        db = str(self.db_path)
        text = "SOP-204 safety valve PSV-302 annual calibration record."
        chunks = chunk_document(text, "sop-204")
        vec = [0.1] * 16

        first = upsert_document(
            "sop-204",
            "SOP-204.md",
            text,
            chunks,
            department="safety",
            classification="internal",
            embed=False,
            embeddings=[vec for _ in chunks],
            skip_if_unchanged=True,
            db_path=db,
        )
        self.assertFalse(first["skipped"])
        self.assertTrue(first["embedded"])

        second = upsert_document(
            "sop-204",
            "SOP-204.md",
            text,
            chunks,
            department="safety",
            classification="internal",
            embed=False,
            skip_if_unchanged=True,
            db_path=db,
        )
        self.assertTrue(second["skipped"])

        conn = sqlite3.connect(db)
        try:
            row = conn.execute(
                "SELECT embedding_json, embedding_blob, embedding_dim FROM document_chunks WHERE document_id = 'sop-204'"
            ).fetchone()
            self.assertIsNone(row[0])
            self.assertIsNotNone(row[1])
            self.assertEqual(row[2], 16)
        finally:
            conn.close()

    def test_fts5_weird_queries_never_crash(self) -> None:
        db = str(self.db_path)
        chunks = chunk_document("Inspection report for P-101A and SOP-204 valve PSV-302.", "d1")
        upsert_document("d1", "d1.md", "Inspection report", chunks, embed=False, db_path=db)

        for weird in ['"', '***', 'NEAR NOT OR AND ()', 'P-101A', 'SOP-204', '', '   ', 'valve "unclosed']:
            res = fts_search(weird, role="admin", db_path=db)
            self.assertIsInstance(res, list)

    def test_legacy_db_migration_and_corrupt_roles_fail_closed(self) -> None:
        conn = sqlite3.connect(str(self.db_path))
        conn.execute(
            """
            CREATE TABLE documents (
                id TEXT PRIMARY KEY,
                filename TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                chunk_count INTEGER NOT NULL,
                embedded INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE document_chunks (
                chunk_id TEXT PRIMARY KEY,
                document_id TEXT NOT NULL,
                page_no INTEGER NOT NULL DEFAULT 1,
                content TEXT NOT NULL,
                tags_json TEXT NOT NULL DEFAULT '[]',
                embedding_json TEXT
            )
            """
        )
        conn.execute(
            "INSERT INTO documents VALUES ('leg-1', 'old.md', 42, 'abc', 1, 1, 100)"
        )
        conn.execute(
            "INSERT INTO document_chunks VALUES ('leg-1_p1_c000', 'leg-1', 1, 'Legacy H-201 exchanger spec', '[\"H-201\"]', ?)",
            (json.dumps([0.5, 0.5, 0.0]),),
        )
        conn.commit()
        conn.close()

        docs = list_documents(role="admin", db_path=self.db_path)
        self.assertEqual(len(docs), 1)
        self.assertEqual(docs[0]["department"], "general")
        self.assertEqual(docs[0]["classification"], "internal")

        hits = dispatch_rag_action(
            "hybrid_search",
            {"query": "H-201", "user_role": "engineer", "db_path": str(self.db_path)},
        )
        self.assertEqual(hits["count"], 1)

        # Corrupt allowed_roles_json must fail closed for non-admin
        conn = sqlite3.connect(str(self.db_path))
        conn.execute("UPDATE documents SET allowed_roles_json = '{bad' WHERE id = 'leg-1'")
        conn.commit()
        conn.close()
        self.assertEqual(len(list_documents(role="engineer", db_path=self.db_path)), 0)
        self.assertEqual(len(list_documents(role="admin", db_path=self.db_path)), 1)

    def test_ingest_job_ledger_crud(self) -> None:
        db = str(self.db_path)
        job = create_ingest_job(
            "job-001",
            "/mnt/sops",
            total_files=10,
            department="operations",
            classification="internal",
            db_path=db,
        )
        self.assertEqual(job["status"], "pending")
        updated = update_ingest_job(
            "job-001",
            status="completed",
            processed_files=10,
            indexed_files=8,
            skipped_files=2,
            failed_files=0,
            db_path=db,
        )
        self.assertEqual(updated["indexed_files"], 8)
        self.assertEqual(get_ingest_job("job-001", db_path=db)["skipped_files"], 2)
        self.assertEqual(len(list_ingest_jobs(limit=5, db_path=db)), 1)

    def test_pgvector_adapter_safety(self) -> None:
        store = PgVectorStore(dsn="")
        self.assertFalse(store.is_configured())
        with self.assertRaises(RuntimeError):
            store.upsert_document("d", "f.md", "hello", [], embeddings=[])
        with self.assertRaises(ValueError):
            _format_vector_literal([0.1, float("nan")])
        with self.assertRaises(ValueError):
            _format_vector_literal([0.1, float("inf")])

    def test_5000_chunk_fts5_search_latency_benchmark(self) -> None:
        db = str(self.db_path)
        conn = sqlite3.connect(db)
        conn.close()
        # Initialize schema via kb_stats
        kb_stats(db_path=db)

        conn = sqlite3.connect(db)
        now_s = int(time.time())
        doc_rows = [
            (
                f"doc-{d:03d}",
                f"manual_{d:03d}.pdf",
                1024,
                f"{d:064x}",
                100,
                0,
                now_s,
                "manual",
                "operations" if d % 2 == 0 else "safety",
                "internal" if d % 5 != 0 else "confidential",
                '["admin","engineer","reviewer"]' if d % 5 != 0 else '["admin","engineer"]',
                f"/sops/manual_{d:03d}.pdf",
                now_s,
            )
            for d in range(50)
        ]
        conn.executemany(
            """
            INSERT INTO documents (
                id, filename, size_bytes, sha256, chunk_count, embedded, created_at,
                doc_type, department, classification, allowed_roles_json, source_path, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            doc_rows,
        )
        chunk_rows = []
        fts_rows = []
        for d in range(50):
            for c in range(100):
                cid = f"doc-{d:03d}_p{(c // 4) + 1}_c{c:03d}"
                if d == 37 and c == 42:
                    content = "Critical shutdown procedure for compressor K-402B bearing temperature above 105 C."
                    tags = ["K-402B"]
                else:
                    content = f"Routine refinery operating step {c} for unit {d} flow rate and pressure monitoring."
                    tags = [f"U-{d:03d}"]
                chunk_rows.append((cid, f"doc-{d:03d}", (c // 4) + 1, content, json.dumps(tags), None, None, 0))
                fts_rows.append((cid, f"doc-{d:03d}", content, " ".join(tags)))
        conn.executemany(
            "INSERT INTO document_chunks "
            "(chunk_id, document_id, page_no, content, tags_json, embedding_json, embedding_blob, embedding_dim) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            chunk_rows,
        )
        conn.executemany(
            "INSERT INTO document_chunks_fts (chunk_id, document_id, content, tags_text) VALUES (?, ?, ?, ?)",
            fts_rows,
        )
        conn.commit()
        conn.close()

        t0 = time.perf_counter()
        hits = fts_search("compressor K-402B bearing", role="engineer", limit=10, db_path=db)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self.assertGreaterEqual(len(hits), 1)
        self.assertEqual(hits[0][0], "doc-037_p11_c042")
        self.assertLess(elapsed_ms, 250.0, f"FTS5 5k-chunk query too slow: {elapsed_ms:.1f}ms")
        print(f"[BENCH] 5000-chunk FTS5 RBAC query latency: {elapsed_ms:.2f} ms")


if __name__ == "__main__":
    unittest.main()
