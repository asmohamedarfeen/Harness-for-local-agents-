"""Optional PostgreSQL 16 + pgvector RAG store aligned with ``db/schema/pgvector_v1.sql``."""

from __future__ import annotations

import hashlib
import json
import math
import os
from typing import Any

from backend.rag.store import (
    _allowed_classifications_for_role,
    normalize_classification,
    normalize_role,
    role_can_access,
)


def _import_psycopg() -> Any:
    try:
        import psycopg  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "Optional pgvector backend requires 'psycopg' (psycopg3). "
            "Install psycopg[binary] or use the default SQLite backend."
        ) from exc
    return psycopg


def _format_vector_literal(vec: list[float]) -> str:
    vals: list[str] = []
    for x in vec:
        f = float(x)
        if not math.isfinite(f):
            raise ValueError(f"Vector contains non-finite value: {x!r}")
        vals.append(f"{f:.8f}")
    return "[" + ",".join(vals) + "]"


class PgVectorStore:
    """Optional PostgreSQL + pgvector adapter using HNSW cosine similarity and SQL RBAC.

    Reads ``LC_PGVECTOR_DSN`` and ``LC_RAG_BACKEND`` lazily. Performs no network calls
    unless a caller explicitly invokes a method with a configured DSN.
    """

    def __init__(self, dsn: str | None = None, backend: str | None = None) -> None:
        self._explicit_dsn = dsn
        self._explicit_backend = backend

    @property
    def dsn(self) -> str:
        return (self._explicit_dsn or os.getenv("LC_PGVECTOR_DSN") or "").strip()

    @property
    def backend(self) -> str:
        return (self._explicit_backend or os.getenv("LC_RAG_BACKEND") or "sqlite").strip().lower()

    def is_configured(self) -> bool:
        """Return True when ``LC_PGVECTOR_DSN`` is set."""
        return bool(self.dsn)

    def _require_connection(self) -> Any:
        if not self.dsn:
            raise RuntimeError(
                "LC_PGVECTOR_DSN is not configured. Set LC_PGVECTOR_DSN to enable PgVectorStore."
            )
        psycopg = _import_psycopg()
        return psycopg.connect(self.dsn)

    def health(self) -> dict[str, Any]:
        """Check PostgreSQL connectivity and pgvector extension availability."""
        if not self.dsn:
            return {
                "ok": False,
                "backend": self.backend,
                "configured": False,
                "reason": "LC_PGVECTOR_DSN is not set",
            }
        try:
            with self._require_connection() as conn:
                with conn.cursor() as cur:
                    cur.execute("SELECT extversion FROM pg_extension WHERE extname = 'vector'")
                    row = cur.fetchone()
                    if row is None:
                        return {
                            "ok": False,
                            "backend": "pgvector",
                            "configured": True,
                            "reason": "pgvector extension not installed",
                        }
                    return {
                        "ok": True,
                        "backend": "pgvector",
                        "configured": True,
                        "vector_version": str(row[0]),
                    }
        except RuntimeError as exc:
            return {
                "ok": False,
                "backend": "pgvector",
                "configured": True,
                "reason": str(exc),
            }
        except Exception as exc:  # noqa: BLE001
            return {
                "ok": False,
                "backend": "pgvector",
                "configured": True,
                "reason": str(exc),
            }

    def upsert_document(
        self,
        document_id: str,
        filename: str,
        raw_text: str,
        chunks: list[dict[str, Any]],
        *,
        embeddings: list[list[float] | None] | None = None,
        doc_type: str = "sop",
        department: str = "general",
        classification: str = "internal",
        allowed_roles: list[str] | None = None,
        source_path: str = "",
    ) -> dict[str, Any]:
        """Upsert a document and its chunks into PostgreSQL + pgvector."""
        raw_bytes = raw_text.encode("utf-8")
        digest = hashlib.sha256(raw_bytes).hexdigest()
        norm_cls = normalize_classification(classification)
        norm_dept = (department or "general").strip().lower() or "general"
        norm_type = (doc_type or "sop").strip().lower() or "sop"
        roles_list = (
            [str(r).strip().lower() for r in allowed_roles if str(r).strip()]
            if allowed_roles is not None
            else ["admin", "engineer", "reviewer"]
        )
        vecs = embeddings if embeddings is not None else [None] * len(chunks)
        embedded_count = sum(1 for v in vecs if v)
        is_embedded = bool(chunks) and embedded_count == len(chunks)

        with self._require_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM documents WHERE id = %s", (document_id,))
                cur.execute(
                    """
                    INSERT INTO documents (
                        id, filename, size_bytes, sha256, chunk_count, embedded,
                        doc_type, department, classification, allowed_roles, source_path
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s)
                    """,
                    (
                        document_id,
                        filename,
                        len(raw_bytes),
                        digest,
                        len(chunks),
                        is_embedded,
                        norm_type,
                        norm_dept,
                        norm_cls,
                        json.dumps(roles_list),
                        source_path,
                    ),
                )
                for idx, chunk in enumerate(chunks):
                    vec = vecs[idx] if idx < len(vecs) else None
                    vec_literal = _format_vector_literal(vec) if vec else None
                    cur.execute(
                        """
                        INSERT INTO document_chunks (
                            chunk_id, document_id, page_no, content, tags, embedding
                        )
                        VALUES (%s, %s, %s, %s, %s::jsonb, %s::vector)
                        """,
                        (
                            str(chunk["chunk_id"]),
                            document_id,
                            int(chunk.get("page_no", 1)),
                            str(chunk.get("content", "")),
                            json.dumps(list(chunk.get("tags", []))),
                            vec_literal,
                        ),
                    )
            conn.commit()

        return {
            "document_id": document_id,
            "filename": filename,
            "size_bytes": len(raw_bytes),
            "sha256": digest,
            "chunk_count": len(chunks),
            "embedded_count": embedded_count,
            "embedded": is_embedded,
            "doc_type": norm_type,
            "department": norm_dept,
            "classification": norm_cls,
            "allowed_roles": roles_list,
            "source_path": source_path,
        }

    def hybrid_search(
        self,
        query: str,
        *,
        query_embedding: list[float] | None = None,
        role: str = "admin",
        department: str | None = None,
        document_ids: list[str] | None = None,
        top_k: int = 8,
    ) -> list[dict[str, Any]]:
        """Run RBAC-filtered cosine HNSW vector search with optional lexical filter."""
        if top_k <= 0:
            return []
        norm_role = normalize_role(role)
        allowed_cls = list(_allowed_classifications_for_role(norm_role))
        clauses = ["d.classification = ANY(%s)"]
        params: list[Any] = [allowed_cls]

        # Enforce allowed_roles inside SQL WHERE before LIMIT to prevent post-filter starvation.
        if norm_role != "admin":
            clauses.append(
                "(CASE WHEN d.allowed_roles IS NOT NULL AND jsonb_typeof(d.allowed_roles) = 'array' "
                "THEN EXISTS (SELECT 1 FROM jsonb_array_elements_text(d.allowed_roles) AS ar(val) "
                "WHERE LOWER(TRIM(ar.val)) = %s) ELSE FALSE END)"
            )
            params.append(norm_role)

        if department and department.strip():
            clauses.append("d.department = %s")
            params.append(department.strip().lower())

        if document_ids is not None:
            clean_ids = [str(d) for d in document_ids if str(d).strip()]
            if not clean_ids:
                return []
            clauses.append("d.id = ANY(%s)")
            params.append(clean_ids)

        where_sql = " AND ".join(clauses)
        if query_embedding:
            vec_lit = _format_vector_literal(query_embedding)
            sql = (
                "SELECT c.chunk_id, c.document_id, d.filename, c.page_no, c.content, "
                "c.tags, d.department, d.classification, d.allowed_roles, d.sha256, "
                "(1 - (c.embedding <=> %s::vector)) AS score "
                "FROM document_chunks c "
                "JOIN documents d ON d.id = c.document_id "
                f"WHERE {where_sql} AND c.embedding IS NOT NULL "
                "ORDER BY c.embedding <=> %s::vector ASC "
                "LIMIT %s"
            )
            exec_params: list[Any] = [vec_lit, *params, vec_lit, int(top_k)]
        else:
            sql = (
                "SELECT c.chunk_id, c.document_id, d.filename, c.page_no, c.content, "
                "c.tags, d.department, d.classification, d.allowed_roles, d.sha256, "
                "ts_rank(to_tsvector('english', c.content), plainto_tsquery('english', %s)) AS score "
                "FROM document_chunks c "
                "JOIN documents d ON d.id = c.document_id "
                f"WHERE {where_sql} "
                "ORDER BY score DESC "
                "LIMIT %s"
            )
            exec_params = [query, *params, int(top_k)]

        with self._require_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, exec_params)
                rows = cur.fetchall()

        hits: list[dict[str, Any]] = []
        for r in rows:
            raw_roles = r[8]
            if isinstance(raw_roles, list):
                allowed_roles: list[str] = [
                    str(x).strip().lower() for x in raw_roles if isinstance(x, str) and x.strip()
                ]
            elif isinstance(raw_roles, str):
                try:
                    parsed_roles = json.loads(raw_roles)
                    allowed_roles = (
                        [str(x).strip().lower() for x in parsed_roles if isinstance(x, str) and x.strip()]
                        if isinstance(parsed_roles, list)
                        else []
                    )
                except ValueError:
                    allowed_roles = []
            else:
                allowed_roles = []
            if not role_can_access(role, str(r[7]), allowed_roles):
                continue
            hits.append(
                {
                    "chunk_id": str(r[0]),
                    "document_id": str(r[1]),
                    "filename": str(r[2]),
                    "page_no": int(r[3]),
                    "content": str(r[4]),
                    "tags": list(r[5]) if isinstance(r[5], list) else [],
                    "department": str(r[6]),
                    "classification": normalize_classification(str(r[7])),
                    "sha256": str(r[9]),
                    "score": float(r[10] or 0.0),
                }
            )
            if len(hits) >= top_k:
                break
        return hits
