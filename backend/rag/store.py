"""Pure-stdlib SQLite durable RAG store with FTS5, packed float32 vectors, RBAC, and ingest ledger."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import sqlite3
import struct
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Iterator

from backend.shared.utils import is_allowed_local_url

_DEFAULT_DB_PATH = Path("data") / "localcodex.db"
_DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
_DEFAULT_EMBED_MODEL = "nomic-embed-text"

_VALID_CLASSIFICATIONS: frozenset[str] = frozenset(
    {"public", "internal", "confidential", "restricted"}
)
_VALID_ROLES: frozenset[str] = frozenset({"admin", "engineer", "reviewer"})
_DEFAULT_ALLOWED_ROLES: list[str] = ["admin", "engineer", "reviewer"]
_FTS_TOKEN_RE = re.compile(r"[A-Za-z0-9_.\-/]+")

STOPWORDS: frozenset[str] = frozenset(
    {
        "the", "a", "an", "in", "on", "at", "to", "for", "of", "is", "are",
        "was", "were", "be", "been", "being", "or", "and", "but", "if", "then",
        "so", "it", "its", "this", "that", "these", "those", "what", "which",
        "who", "whom", "how", "why", "when", "where", "your", "my", "our",
        "their", "his", "her", "you", "me", "we", "they", "can", "could",
        "should", "would", "will", "do", "does", "did", "have", "has", "had",
        "about", "like", "just", "generally", "also", "very", "some", "any",
        "all", "with", "from", "by", "as", "into", "details", "detail",
        "document", "documents", "doc", "docs", "file", "files", "kb",
        "knowledge", "base", "tell", "give", "show", "list", "explain",
        "summarize", "overview", "acknowledge", "word", "one",
    }
)

_DOCUMENT_MIGRATIONS: tuple[tuple[str, str], ...] = (
    ("doc_type", "TEXT NOT NULL DEFAULT 'sop'"),
    ("department", "TEXT NOT NULL DEFAULT 'general'"),
    ("classification", "TEXT NOT NULL DEFAULT 'internal'"),
    ("allowed_roles_json", 'TEXT NOT NULL DEFAULT \'["admin","engineer","reviewer"]\''),
    ("source_path", "TEXT NOT NULL DEFAULT ''"),
    ("updated_at", "INTEGER NOT NULL DEFAULT 0"),
)

_CHUNK_MIGRATIONS: tuple[tuple[str, str], ...] = (
    ("embedding_blob", "BLOB"),
    ("embedding_dim", "INTEGER NOT NULL DEFAULT 0"),
)


def resolve_db_path(db_path: str | Path | None = None) -> Path:
    """Resolve the SQLite database path (env override: ``LOCALCODEX_DB_PATH``)."""
    raw = db_path or os.getenv("LOCALCODEX_DB_PATH") or _DEFAULT_DB_PATH
    path = Path(raw)
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def normalize_classification(value: str | None) -> str:
    """Normalize a classification level; empty/``None`` defaults to ``'internal'``, unknown fails closed to ``'restricted'``."""
    if value is None:
        return "internal"
    if isinstance(value, str):
        norm = value.strip().lower()
        if not norm:
            return "internal"
        if norm in _VALID_CLASSIFICATIONS:
            return norm
    return "restricted"


def normalize_role(value: str | None) -> str:
    """Normalize a user role; returns ``'unknown'`` for unrecognized values."""
    if isinstance(value, str):
        norm = value.strip().lower()
        if norm in _VALID_ROLES:
            return norm
    return "unknown"


def _parse_allowed_roles(raw: str | list[str] | None) -> list[str]:
    if raw is None:
        return list(_DEFAULT_ALLOWED_ROLES)
    if isinstance(raw, list):
        return [str(r).strip().lower() for r in raw if isinstance(r, str) and r.strip()]
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if not isinstance(parsed, list):
        return []
    return [str(r).strip().lower() for r in parsed if isinstance(r, str) and r.strip()]


def role_can_access(
    role: str,
    classification: str,
    allowed_roles: list[str] | None = None,
) -> bool:
    """Fail-closed RBAC check for document access.

    - ``admin`` sees all classifications.
    - ``engineer`` sees ``public`` / ``internal`` / ``confidential`` if permitted by ``allowed_roles``.
    - ``reviewer`` sees ``public`` / ``internal`` if permitted by ``allowed_roles`` (never ``restricted`` or ``confidential``).
    - Unknown role sees only ``public`` if permitted by ``allowed_roles``.
    """
    norm_role = normalize_role(role)
    norm_cls = normalize_classification(classification)

    if norm_role == "admin":
        return True

    if allowed_roles is not None:
        allowed_norm = {
            str(r).strip().lower() for r in allowed_roles if isinstance(r, str) and r.strip()
        }
        if norm_role not in allowed_norm:
            return False

    if norm_role == "engineer":
        return norm_cls in {"public", "internal", "confidential"}
    if norm_role == "reviewer":
        return norm_cls in {"public", "internal"}
    return norm_cls == "public"


def _allowed_classifications_for_role(role: str) -> tuple[str, ...]:
    norm_role = normalize_role(role)
    if norm_role == "admin":
        return ("public", "internal", "confidential", "restricted")
    if norm_role == "engineer":
        return ("public", "internal", "confidential")
    if norm_role == "reviewer":
        return ("public", "internal")
    return ("public",)


def pack_vector(vec: list[float]) -> bytes:
    """Pack a list of floats into little-endian float32 bytes."""
    if not vec:
        return b""
    return struct.pack(f"<{len(vec)}f", *(float(x) for x in vec))


def unpack_vector(blob: bytes) -> list[float]:
    """Unpack little-endian float32 bytes back into a list of floats."""
    if not blob:
        return []
    if len(blob) % 4 != 0:
        raise ValueError("Vector blob length must be a multiple of 4 bytes")
    count = len(blob) // 4
    return list(struct.unpack(f"<{count}f", blob))


def fts5_available(conn: sqlite3.Connection) -> bool:
    """Safely probe whether this SQLite runtime supports FTS5 virtual tables."""
    try:
        opts = conn.execute("PRAGMA compile_options").fetchall()
        if any(str(row[0]).upper() == "ENABLE_FTS5" for row in opts):
            return True
        conn.execute("CREATE VIRTUAL TABLE temp._fts5_probe USING fts5(x)")
        conn.execute("DROP TABLE temp._fts5_probe")
        return True
    except sqlite3.OperationalError:
        return False


def _ensure_columns(
    conn: sqlite3.Connection,
    table_name: str,
    columns: tuple[tuple[str, str], ...],
) -> None:
    existing = {str(row[1]) for row in conn.execute(f"PRAGMA table_info({table_name})").fetchall()}
    for col_name, col_def in columns:
        if col_name not in existing:
            conn.execute(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_def}")


def _ensure_fts5(conn: sqlite3.Connection) -> bool:
    if not fts5_available(conn):
        return False
    conn.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5(
            chunk_id UNINDEXED,
            document_id UNINDEXED,
            content,
            tags_text
        )
        """
    )
    fts_count = int(conn.execute("SELECT COUNT(*) FROM document_chunks_fts").fetchone()[0])
    chunk_count = int(conn.execute("SELECT COUNT(*) FROM document_chunks").fetchone()[0])
    if fts_count < chunk_count:
        rows = conn.execute(
            """
            SELECT c.chunk_id, c.document_id, c.content, c.tags_json
            FROM document_chunks c
            LEFT JOIN document_chunks_fts f ON f.chunk_id = c.chunk_id
            WHERE f.chunk_id IS NULL
            """
        ).fetchall()
        to_insert: list[tuple[str, str, str, str]] = []
        for r in rows:
            try:
                tags = json.loads(r["tags_json"] or "[]")
            except (TypeError, ValueError):
                tags = []
            tags_text = " ".join(str(t) for t in tags) if isinstance(tags, list) else ""
            to_insert.append(
                (str(r["chunk_id"]), str(r["document_id"]), str(r["content"]), tags_text)
            )
        if to_insert:
            conn.executemany(
                "INSERT INTO document_chunks_fts (chunk_id, document_id, content, tags_text) "
                "VALUES (?, ?, ?, ?)",
                to_insert,
            )
    elif fts_count > chunk_count:
        conn.execute(
            "DELETE FROM document_chunks_fts "
            "WHERE chunk_id NOT IN (SELECT chunk_id FROM document_chunks)"
        )
    return True


def _connect(db_path: str | Path | None = None) -> sqlite3.Connection:
    conn = sqlite3.connect(str(resolve_db_path(db_path)))
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS documents (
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
            CREATE TABLE IF NOT EXISTS document_chunks (
                chunk_id TEXT PRIMARY KEY,
                document_id TEXT NOT NULL,
                page_no INTEGER NOT NULL DEFAULT 1,
                content TEXT NOT NULL,
                tags_json TEXT NOT NULL DEFAULT '[]',
                embedding_json TEXT,
                FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS ingest_jobs (
                job_id TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                source_path TEXT NOT NULL,
                total_files INTEGER NOT NULL DEFAULT 0,
                processed_files INTEGER NOT NULL DEFAULT 0,
                indexed_files INTEGER NOT NULL DEFAULT 0,
                skipped_files INTEGER NOT NULL DEFAULT 0,
                failed_files INTEGER NOT NULL DEFAULT 0,
                errors_json TEXT NOT NULL DEFAULT '[]',
                department TEXT NOT NULL DEFAULT 'general',
                classification TEXT NOT NULL DEFAULT 'internal',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """
        )
        _ensure_columns(conn, "documents", _DOCUMENT_MIGRATIONS)
        _ensure_columns(conn, "document_chunks", _CHUNK_MIGRATIONS)
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_documents_department ON documents(department)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_documents_classification ON documents(classification)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON document_chunks(document_id)"
        )
        _ensure_fts5(conn)
        return conn
    except Exception:
        conn.close()
        raise


@contextlib.contextmanager
def _managed_conn(db_path: str | Path | None = None) -> Iterator[sqlite3.Connection]:
    conn = _connect(db_path)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _embed_enabled() -> bool:
    return os.getenv("LC_RAG_EMBED", "1").strip().lower() not in {"0", "false", "no", "off"}


def fetch_local_embedding(
    text: str,
    *,
    base_url: str | None = None,
    model_id: str = _DEFAULT_EMBED_MODEL,
    timeout_s: float = 25.0,
) -> list[float] | None:
    """Fetch a 768-dim embedding from loopback Ollama; return ``None`` if unavailable."""
    url = (base_url or os.getenv("LC_OLLAMA_BASE_URL") or _DEFAULT_OLLAMA_URL).rstrip("/")
    if not is_allowed_local_url(url):
        return None
    if not _embed_enabled():
        return None
    body = json.dumps({"model": model_id, "prompt": text[:4000]}).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/api/embeddings",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:  # noqa: S310
            data = json.loads(resp.read().decode("utf-8"))
        vec = data.get("embedding")
        if isinstance(vec, list) and vec:
            return [float(x) for x in vec]
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None
    return None


def fetch_local_embeddings_batch(
    texts: list[str],
    *,
    base_url: str | None = None,
    model_id: str = _DEFAULT_EMBED_MODEL,
    timeout_s: float = 20.0,
    batch_size: int = 32,
) -> list[list[float] | None]:
    """Batch-fetch embeddings via loopback Ollama ``/api/embed`` with ``/api/embeddings`` fallback."""
    if not texts:
        return []
    url = (base_url or os.getenv("LC_OLLAMA_BASE_URL") or _DEFAULT_OLLAMA_URL).rstrip("/")
    if not is_allowed_local_url(url) or not _embed_enabled():
        return [None] * len(texts)

    step = max(1, int(batch_size))
    results: list[list[float] | None] = []
    for start in range(0, len(texts), step):
        chunk = [str(t)[:4000] for t in texts[start : start + step]]
        body = json.dumps({"model": model_id, "input": chunk}).encode("utf-8")
        req = urllib.request.Request(
            f"{url}/api/embed",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        batch_vecs: list[list[float] | None] | None = None
        try:
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:  # noqa: S310
                data = json.loads(resp.read().decode("utf-8"))
            raw_list = data.get("embeddings")
            if isinstance(raw_list, list) and len(raw_list) == len(chunk):
                parsed: list[list[float] | None] = []
                for item in raw_list:
                    if isinstance(item, list) and item:
                        parsed.append([float(x) for x in item])
                    else:
                        parsed.append(None)
                batch_vecs = parsed
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            batch_vecs = None

        if batch_vecs is None:
            batch_vecs = [
                fetch_local_embedding(
                    t,
                    base_url=url,
                    model_id=model_id,
                    timeout_s=timeout_s,
                )
                for t in chunk
            ]
        results.extend(batch_vecs)
    return results


def _build_doc_filter_sql(
    *,
    alias: str = "d",
    role: str = "admin",
    department: str | None = None,
    classification: str | None = None,
    document_ids: list[str] | None = None,
) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []

    allowed_cls = _allowed_classifications_for_role(role)
    placeholders = ",".join("?" for _ in allowed_cls)
    clauses.append(f"{alias}.classification IN ({placeholders})")
    params.extend(allowed_cls)

    if department is not None and department.strip():
        clauses.append(f"{alias}.department = ?")
        params.append(department.strip().lower())

    if classification is not None and classification.strip():
        clauses.append(f"{alias}.classification = ?")
        params.append(normalize_classification(classification))

    if document_ids is not None:
        clean_ids = [str(d) for d in document_ids if str(d).strip()]
        if not clean_ids:
            clauses.append("1 = 0")
        else:
            id_ph = ",".join("?" for _ in clean_ids)
            clauses.append(f"{alias}.id IN ({id_ph})")
            params.extend(clean_ids)

    return (" AND ".join(clauses), params)


def _row_to_document(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "document_id": str(row["id"]),
        "filename": str(row["filename"]),
        "size_bytes": int(row["size_bytes"]),
        "sha256": str(row["sha256"]),
        "chunk_count": int(row["chunk_count"]),
        "embedded": bool(row["embedded"]),
        "doc_type": str(row["doc_type"] or "sop"),
        "department": str(row["department"] or "general"),
        "classification": normalize_classification(row["classification"]),
        "allowed_roles": _parse_allowed_roles(row["allowed_roles_json"]),
        "source_path": str(row["source_path"] or ""),
        "created_at": int(row["created_at"]),
        "updated_at": int(row["updated_at"] or row["created_at"]),
    }


def upsert_document(
    document_id: str,
    filename: str,
    raw_text: str,
    chunks: list[dict[str, Any]],
    *,
    embed: bool = True,
    doc_type: str = "sop",
    department: str = "general",
    classification: str = "internal",
    allowed_roles: list[str] | None = None,
    source_path: str = "",
    skip_if_unchanged: bool = False,
    embeddings: list[list[float] | None] | None = None,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Persist a document and its chunks with packed float32 embeddings and FTS5 sync."""
    raw_bytes = raw_text.encode("utf-8")
    digest = hashlib.sha256(raw_bytes).hexdigest()
    now_s = int(time.time())

    norm_doc_type = (doc_type or "sop").strip().lower() or "sop"
    norm_department = (department or "general").strip().lower() or "general"
    norm_classification = normalize_classification(classification)
    roles_list = _parse_allowed_roles(allowed_roles)
    roles_json = json.dumps(roles_list)
    clean_source_path = str(source_path or "")

    if skip_if_unchanged:
        with _managed_conn(db_path) as conn:
            existing = conn.execute(
                "SELECT id, filename, size_bytes, sha256, chunk_count, embedded, "
                "doc_type, department, classification, allowed_roles_json, source_path, "
                "created_at, updated_at FROM documents WHERE id = ?",
                (document_id,),
            ).fetchone()
        if existing is not None:
            same_meta = (
                str(existing["sha256"]) == digest
                and str(existing["department"]) == norm_department
                and normalize_classification(existing["classification"]) == norm_classification
                and str(existing["doc_type"]) == norm_doc_type
                and json.dumps(_parse_allowed_roles(existing["allowed_roles_json"])) == roles_json
            )
            if same_meta:
                meta = _row_to_document(existing)
                meta["embedded_count"] = meta["chunk_count"] if meta["embedded"] else 0
                meta["skipped"] = True
                return meta

    if embeddings is not None:
        vecs: list[list[float] | None] = [
            embeddings[i] if i < len(embeddings) else None for i in range(len(chunks))
        ]
    elif embed and chunks:
        vecs = fetch_local_embeddings_batch([str(c.get("content", "")) for c in chunks])
    else:
        vecs = [None] * len(chunks)

    embedded_count = 0
    rows: list[tuple[Any, ...]] = []
    fts_rows: list[tuple[str, str, str, str]] = []
    for c, vec in zip(chunks, vecs):
        content = str(c.get("content", ""))
        tags = list(c.get("tags", []))
        blob: bytes | None = None
        dim = 0
        if vec is not None and len(vec) > 0:
            blob = pack_vector(vec)
            dim = len(vec)
            embedded_count += 1
        rows.append(
            (
                str(c["chunk_id"]),
                document_id,
                int(c.get("page_no", 1)),
                content,
                json.dumps(tags),
                None,
                blob,
                dim,
            )
        )
        fts_rows.append(
            (
                str(c["chunk_id"]),
                document_id,
                content,
                " ".join(str(t) for t in tags),
            )
        )

    is_embedded = 1 if chunks and embedded_count == len(chunks) else 0
    with _managed_conn(db_path) as conn:
        has_fts = fts5_available(conn)
        if has_fts:
            conn.execute("DELETE FROM document_chunks_fts WHERE document_id = ?", (document_id,))
        conn.execute("DELETE FROM documents WHERE id = ?", (document_id,))
        conn.execute(
            """
            INSERT INTO documents (
                id, filename, size_bytes, sha256, chunk_count, embedded,
                doc_type, department, classification, allowed_roles_json,
                source_path, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                document_id,
                filename,
                len(raw_bytes),
                digest,
                len(chunks),
                is_embedded,
                norm_doc_type,
                norm_department,
                norm_classification,
                roles_json,
                clean_source_path,
                now_s,
                now_s,
            ),
        )
        if rows:
            conn.executemany(
                """
                INSERT INTO document_chunks (
                    chunk_id, document_id, page_no, content, tags_json,
                    embedding_json, embedding_blob, embedding_dim
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                rows,
            )
            if has_fts:
                conn.executemany(
                    """
                    INSERT INTO document_chunks_fts (chunk_id, document_id, content, tags_text)
                    VALUES (?, ?, ?, ?)
                    """,
                    fts_rows,
                )

    return {
        "document_id": document_id,
        "filename": filename,
        "size_bytes": len(raw_bytes),
        "sha256": digest,
        "chunk_count": len(chunks),
        "embedded_count": embedded_count,
        "embedded": bool(is_embedded),
        "doc_type": norm_doc_type,
        "department": norm_department,
        "classification": norm_classification,
        "allowed_roles": roles_list,
        "source_path": clean_source_path,
        "created_at": now_s,
        "updated_at": now_s,
        "skipped": False,
    }


def _sanitize_fts5_query(query: str) -> str:
    tokens = _FTS_TOKEN_RE.findall(query or "")
    if not tokens:
        return ""
    seen: set[str] = set()
    terms: list[str] = []
    for tok in tokens:
        cleaned = tok.strip(".,;:!?\"'()[]{}_-/")
        key = cleaned.lower()
        if len(key) <= 1 or key in STOPWORDS or key in seen:
            continue
        seen.add(key)
        escaped = cleaned.replace('"', '""')
        terms.append(f'"{escaped}"')
        if len(terms) >= 32:
            break
    return " OR ".join(terms)


def fts_search(
    query: str,
    *,
    role: str = "admin",
    department: str | None = None,
    document_ids: list[str] | None = None,
    limit: int = 50,
    db_path: str | Path | None = None,
) -> list[tuple[str, float]]:
    """Run RBAC-filtered FTS5 BM25 search and return ``(chunk_id, score)`` best-first."""
    if limit <= 0:
        return []
    match_expr = _sanitize_fts5_query(query)
    if not match_expr:
        return []

    where_sql, params = _build_doc_filter_sql(
        alias="d",
        role=role,
        department=department,
        document_ids=document_ids,
    )
    sql = (
        "SELECT f.chunk_id, bm25(document_chunks_fts) AS rank, "
        "d.classification, d.allowed_roles_json "
        "FROM document_chunks_fts f "
        "JOIN documents d ON d.id = f.document_id "
        f"WHERE document_chunks_fts MATCH ? AND {where_sql} "
        "ORDER BY rank ASC "
        "LIMIT ?"
    )
    fetch_limit = max(limit * 2, limit)
    with _managed_conn(db_path) as conn:
        if not fts5_available(conn):
            return []
        try:
            rows = conn.execute(sql, [match_expr, *params, fetch_limit]).fetchall()
        except sqlite3.OperationalError:
            return []

    results: list[tuple[str, float]] = []
    for r in rows:
        allowed_roles = _parse_allowed_roles(r["allowed_roles_json"])
        if not role_can_access(role, str(r["classification"]), allowed_roles):
            continue
        raw_rank = float(r["rank"]) if r["rank"] is not None else 0.0
        # SQLite bm25() returns negative scores where more negative = better match.
        score = max(0.0, -raw_rank)
        results.append((str(r["chunk_id"]), score))
        if len(results) >= limit:
            break
    return results


def get_document(
    document_id: str,
    *,
    role: str = "admin",
    db_path: str | Path | None = None,
) -> dict[str, Any] | None:
    """Fetch a single document record if the given role is allowed to view it."""
    with _managed_conn(db_path) as conn:
        row = conn.execute(
            "SELECT id, filename, size_bytes, sha256, chunk_count, embedded, "
            "doc_type, department, classification, allowed_roles_json, source_path, "
            "created_at, updated_at FROM documents WHERE id = ?",
            (document_id,),
        ).fetchone()
    if row is None:
        return None
    allowed_roles = _parse_allowed_roles(row["allowed_roles_json"])
    if not role_can_access(role, str(row["classification"]), allowed_roles):
        return None
    return _row_to_document(row)


def get_chunk(
    document_id: str,
    chunk_id: str,
    *,
    role: str = "admin",
    db_path: str | Path | None = None,
) -> dict[str, Any] | None:
    """Fetch a single chunk joined with document metadata if the role is authorized."""
    with _managed_conn(db_path) as conn:
        row = conn.execute(
            """
            SELECT c.chunk_id, c.document_id, c.page_no, c.content, c.tags_json,
                   c.embedding_dim, d.filename, d.sha256, d.doc_type, d.department,
                   d.classification, d.allowed_roles_json
            FROM document_chunks c
            JOIN documents d ON d.id = c.document_id
            WHERE c.document_id = ? AND c.chunk_id = ?
            """,
            (document_id, chunk_id),
        ).fetchone()
    if row is None:
        return None
    allowed_roles = _parse_allowed_roles(row["allowed_roles_json"])
    if not role_can_access(role, str(row["classification"]), allowed_roles):
        return None
    return {
        "chunk_id": str(row["chunk_id"]),
        "document_id": str(row["document_id"]),
        "filename": str(row["filename"]),
        "sha256": str(row["sha256"]),
        "page_no": int(row["page_no"]),
        "content": str(row["content"]),
        "tags": json.loads(row["tags_json"] or "[]"),
        "embedding_dim": int(row["embedding_dim"] or 0),
        "doc_type": str(row["doc_type"] or "sop"),
        "department": str(row["department"] or "general"),
        "classification": normalize_classification(row["classification"]),
        "allowed_roles": allowed_roles,
    }


def list_documents(
    *,
    role: str = "admin",
    department: str | None = None,
    classification: str | None = None,
    search: str | None = None,
    limit: int | None = None,
    offset: int = 0,
    db_path: str | Path | None = None,
) -> list[dict[str, Any]]:
    """List indexed documents filtered by RBAC, department, classification, and filename search."""
    where_sql, params = _build_doc_filter_sql(
        alias="d",
        role=role,
        department=department,
        classification=classification,
    )
    if search is not None and search.strip():
        where_sql += " AND LOWER(d.filename) LIKE ?"
        params.append(f"%{search.strip().lower()}%")

    sql = (
        "SELECT d.id, d.filename, d.size_bytes, d.sha256, d.chunk_count, d.embedded, "
        "d.doc_type, d.department, d.classification, d.allowed_roles_json, d.source_path, "
        "d.created_at, d.updated_at "
        f"FROM documents d WHERE {where_sql} "
        "ORDER BY d.created_at DESC"
    )
    with _managed_conn(db_path) as conn:
        rows = conn.execute(sql, params).fetchall()

    docs: list[dict[str, Any]] = []
    for r in rows:
        allowed_roles = _parse_allowed_roles(r["allowed_roles_json"])
        if not role_can_access(role, str(r["classification"]), allowed_roles):
            continue
        docs.append(_row_to_document(r))

    start = max(0, int(offset))
    if limit is not None:
        return docs[start : start + max(0, int(limit))]
    return docs[start:]


def count_documents(
    *,
    role: str = "admin",
    department: str | None = None,
    db_path: str | Path | None = None,
) -> int:
    """Count documents visible to the given role (optionally within a department)."""
    return len(list_documents(role=role, department=department, db_path=db_path))


def kb_stats(*, role: str = "admin", db_path: str | Path | None = None) -> dict[str, Any]:
    """Return high-level KB metrics scoped to the given role."""
    resolved = resolve_db_path(db_path)
    docs = list_documents(role=role, db_path=resolved)
    with _managed_conn(resolved) as conn:
        has_fts = fts5_available(conn)
    db_bytes = resolved.stat().st_size if resolved.exists() else 0
    return {
        "documents": len(docs),
        "chunks": sum(int(d["chunk_count"]) for d in docs),
        "embedded_documents": sum(1 for d in docs if d["embedded"]),
        "fts5_enabled": has_fts,
        "db_bytes": db_bytes,
    }


def _compute_common_parent(parents: list[str]) -> str | None:
    unique = sorted(set(parents))
    if len(unique) < 2:
        return None
    try:
        common = os.path.commonpath(unique)
    except ValueError:
        return None
    return common or None


def kb_overview(
    *,
    role: str = "admin",
    department: str | None = None,
    max_groups: int = 20,
    max_samples_per_group: int = 5,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Return an RBAC-scoped corpus overview with folder taxonomy and compact LLM summary."""
    norm_role = normalize_role(role)
    where_sql, params = _build_doc_filter_sql(
        alias="d",
        role=role,
        department=department,
    )
    sql = (
        "SELECT d.id, d.filename, d.chunk_count, d.doc_type, d.department, "
        "d.classification, d.allowed_roles_json, d.source_path "
        f"FROM documents d WHERE {where_sql} "
        "ORDER BY d.source_path ASC, d.filename ASC"
    )
    with _managed_conn(db_path) as conn:
        rows = conn.execute(sql, params).fetchall()

    accessible: list[dict[str, Any]] = []
    departments: dict[str, int] = {}
    classifications: dict[str, int] = {}
    doc_types: dict[str, int] = {}
    total_chunks = 0
    parents: list[str] = []

    for r in rows:
        allowed_roles = _parse_allowed_roles(r["allowed_roles_json"])
        if not role_can_access(role, str(r["classification"]), allowed_roles):
            continue
        dept = str(r["department"] or "general")
        cls = normalize_classification(r["classification"])
        dtype = str(r["doc_type"] or "sop")
        src = str(r["source_path"] or "").strip()
        parent = os.path.normpath(os.path.dirname(src)) if src else ""
        if parent == ".":
            parent = ""
        if parent:
            parents.append(parent)
        chunk_count = int(r["chunk_count"] or 0)
        total_chunks += chunk_count
        departments[dept] = departments.get(dept, 0) + 1
        classifications[cls] = classifications.get(cls, 0) + 1
        doc_types[dtype] = doc_types.get(dtype, 0) + 1
        accessible.append(
            {
                "document_id": str(r["id"]),
                "filename": str(r["filename"]),
                "chunk_count": chunk_count,
                "parent": parent,
            }
        )

    common_root = _compute_common_parent(parents)
    grouped: dict[str, dict[str, Any]] = {}
    for item in accessible:
        parent = item["parent"]
        if not parent:
            folder_label = "Root (top-level)"
        elif common_root is not None:
            try:
                rel = os.path.relpath(parent, common_root)
            except ValueError:
                rel = parent
            folder_label = (
                "Root (top-level)"
                if rel in {"", "."}
                else rel.replace(os.sep, "/")
            )
        else:
            folder_label = os.path.basename(parent) or "Root (top-level)"

        entry = grouped.get(folder_label)
        if entry is None:
            entry = {
                "folder": folder_label,
                "doc_count": 0,
                "chunk_count": 0,
                "sample_files": [],
            }
            grouped[folder_label] = entry
        entry["doc_count"] += 1
        entry["chunk_count"] += item["chunk_count"]
        fname = item["filename"]
        if (
            len(entry["sample_files"]) < max(1, int(max_samples_per_group))
            and fname not in entry["sample_files"]
        ):
            entry["sample_files"].append(fname)

    all_groups = sorted(
        grouped.values(),
        key=lambda g: (-int(g["doc_count"]), str(g["folder"]).lower()),
    )
    cap = max(1, int(max_groups))
    folder_groups = all_groups[:cap]
    remaining_groups = max(0, len(all_groups) - len(folder_groups))

    total_docs = len(accessible)
    if total_docs == 0:
        summary_text = f"KB Overview: 0 documents, 0 chunks (role: {norm_role})."
    else:
        dept_str = ", ".join(f"{k}:{v}" for k, v in sorted(departments.items()))
        cls_str = ", ".join(f"{k}:{v}" for k, v in sorted(classifications.items()))
        type_str = ", ".join(f"{k}:{v}" for k, v in sorted(doc_types.items()))
        lines = [
            f"KB Overview: {total_docs} documents, {total_chunks} chunks",
            f"Departments: {dept_str} | Classifications: {cls_str} | Types: {type_str}",
            f"Folders ({len(all_groups)}):",
        ]
        for g in folder_groups:
            samples = ", ".join(g["sample_files"])
            lines.append(
                f"- {g['folder']} ({g['doc_count']} docs, {g['chunk_count']} chunks): {samples}"
            )
        if remaining_groups > 0:
            lines.append(f"- ... and {remaining_groups} more folder(s)")
        summary_text = "\n".join(lines)

    return {
        "total_documents": total_docs,
        "total_chunks": total_chunks,
        "departments": departments,
        "classifications": classifications,
        "doc_types": doc_types,
        "folder_groups": folder_groups,
        "remaining_groups": remaining_groups,
        "summary_text": summary_text,
        "role": norm_role,
    }


def delete_document(document_id: str, *, db_path: str | Path | None = None) -> bool:
    """Delete a document, its FTS5 entries, and cascade-remove all its chunks."""
    with _managed_conn(db_path) as conn:
        if fts5_available(conn):
            conn.execute("DELETE FROM document_chunks_fts WHERE document_id = ?", (document_id,))
        cur = conn.execute("DELETE FROM documents WHERE id = ?", (document_id,))
        return cur.rowcount > 0


def clear_knowledge_base(
    *,
    include_jobs: bool = True,
    db_path: str | Path | None = None,
) -> dict[str, int]:
    """Delete all documents, chunks, FTS5 entries, and optionally ingest job history."""
    with _managed_conn(db_path) as conn:
        doc_count = int(conn.execute("SELECT COUNT(*) FROM documents").fetchone()[0])
        chunk_count = int(conn.execute("SELECT COUNT(*) FROM document_chunks").fetchone()[0])
        job_count = (
            int(conn.execute("SELECT COUNT(*) FROM ingest_jobs").fetchone()[0])
            if include_jobs
            else 0
        )
        if fts5_available(conn):
            conn.execute("DELETE FROM document_chunks_fts")
        conn.execute("DELETE FROM document_chunks")
        conn.execute("DELETE FROM documents")
        if include_jobs:
            conn.execute("DELETE FROM ingest_jobs")
    return {
        "deleted_documents": doc_count,
        "deleted_chunks": chunk_count,
        "deleted_jobs": job_count,
    }


def load_candidate_chunks(
    *,
    role: str = "admin",
    department: str | None = None,
    document_ids: list[str] | None = None,
    include_embeddings: bool = True,
    db_path: str | Path | None = None,
) -> list[dict[str, Any]]:
    """Load RBAC-filtered chunks joined with document metadata.

    Filters in SQL and checks ``role_can_access`` before unpacking float32 vectors.
    """
    where_sql, params = _build_doc_filter_sql(
        alias="d",
        role=role,
        department=department,
        document_ids=document_ids,
    )
    emb_cols = "c.embedding_blob, c.embedding_json, c.embedding_dim" if include_embeddings else "NULL AS embedding_blob, NULL AS embedding_json, c.embedding_dim"
    sql = (
        f"SELECT c.chunk_id, c.document_id, c.page_no, c.content, c.tags_json, {emb_cols}, "
        "d.filename, d.sha256, d.doc_type, d.department, d.classification, d.allowed_roles_json, "
        "d.source_path "
        "FROM document_chunks c "
        "JOIN documents d ON d.id = c.document_id "
        f"WHERE {where_sql}"
    )
    with _managed_conn(db_path) as conn:
        rows = conn.execute(sql, params).fetchall()

    out: list[dict[str, Any]] = []
    for r in rows:
        allowed_roles = _parse_allowed_roles(r["allowed_roles_json"])
        if not role_can_access(role, str(r["classification"]), allowed_roles):
            continue
        vec: list[float] | None = None
        if include_embeddings:
            blob = r["embedding_blob"]
            emb_raw = r["embedding_json"]
            if blob:
                vec = unpack_vector(bytes(blob))
            elif emb_raw:
                parsed = json.loads(emb_raw)
                vec = [float(x) for x in parsed] if isinstance(parsed, list) else None
        out.append(
            {
                "chunk_id": str(r["chunk_id"]),
                "document_id": str(r["document_id"]),
                "filename": str(r["filename"]),
                "sha256": str(r["sha256"]),
                "page_no": int(r["page_no"]),
                "content": str(r["content"]),
                "tags": json.loads(r["tags_json"] or "[]"),
                "embedding": vec,
                "embedding_dim": int(r["embedding_dim"] or (len(vec) if vec else 0)),
                "doc_type": str(r["doc_type"] or "sop"),
                "department": str(r["department"] or "general"),
                "classification": normalize_classification(r["classification"]),
                "allowed_roles": allowed_roles,
                "source_path": str(r["source_path"] or ""),
            }
        )
    return out


def load_all_chunks(*, db_path: str | Path | None = None) -> list[dict[str, Any]]:
    """Load all stored chunks (with parsed tags and optional embedding vectors)."""
    return load_candidate_chunks(role="admin", db_path=db_path)


def _row_to_ingest_job(row: sqlite3.Row) -> dict[str, Any]:
    try:
        errors = json.loads(row["errors_json"] or "[]")
    except (TypeError, ValueError):
        errors = []
    return {
        "job_id": str(row["job_id"]),
        "status": str(row["status"]),
        "source_path": str(row["source_path"]),
        "total_files": int(row["total_files"]),
        "processed_files": int(row["processed_files"]),
        "indexed_files": int(row["indexed_files"]),
        "skipped_files": int(row["skipped_files"]),
        "failed_files": int(row["failed_files"]),
        "errors": errors if isinstance(errors, list) else [],
        "department": str(row["department"]),
        "classification": normalize_classification(row["classification"]),
        "created_at": int(row["created_at"]),
        "updated_at": int(row["updated_at"]),
    }


def create_ingest_job(
    job_id: str,
    source_path: str,
    *,
    total_files: int = 0,
    department: str = "general",
    classification: str = "internal",
    status: str = "pending",
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Create a new ingest job entry in the ledger."""
    now_s = int(time.time())
    norm_dept = (department or "general").strip().lower() or "general"
    norm_cls = normalize_classification(classification)
    with _managed_conn(db_path) as conn:
        conn.execute(
            """
            INSERT INTO ingest_jobs (
                job_id, status, source_path, total_files, processed_files,
                indexed_files, skipped_files, failed_files, errors_json,
                department, classification, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, 0, 0, 0, 0, '[]', ?, ?, ?, ?)
            """,
            (job_id, status, source_path, int(total_files), norm_dept, norm_cls, now_s, now_s),
        )
        row = conn.execute("SELECT * FROM ingest_jobs WHERE job_id = ?", (job_id,)).fetchone()
    return _row_to_ingest_job(row)


def update_ingest_job(
    job_id: str,
    *,
    status: str | None = None,
    total_files: int | None = None,
    processed_files: int | None = None,
    indexed_files: int | None = None,
    skipped_files: int | None = None,
    failed_files: int | None = None,
    errors: list[str] | None = None,
    db_path: str | Path | None = None,
) -> dict[str, Any] | None:
    """Update fields on an existing ingest job and return the refreshed record."""
    updates: list[str] = ["updated_at = ?"]
    params: list[Any] = [int(time.time())]

    if status is not None:
        updates.append("status = ?")
        params.append(status)
    if total_files is not None:
        updates.append("total_files = ?")
        params.append(int(total_files))
    if processed_files is not None:
        updates.append("processed_files = ?")
        params.append(int(processed_files))
    if indexed_files is not None:
        updates.append("indexed_files = ?")
        params.append(int(indexed_files))
    if skipped_files is not None:
        updates.append("skipped_files = ?")
        params.append(int(skipped_files))
    if failed_files is not None:
        updates.append("failed_files = ?")
        params.append(int(failed_files))
    if errors is not None:
        updates.append("errors_json = ?")
        params.append(json.dumps([str(e) for e in errors]))

    params.append(job_id)
    with _managed_conn(db_path) as conn:
        cur = conn.execute(
            f"UPDATE ingest_jobs SET {', '.join(updates)} WHERE job_id = ?",
            params,
        )
        if cur.rowcount == 0:
            return None
        row = conn.execute("SELECT * FROM ingest_jobs WHERE job_id = ?", (job_id,)).fetchone()
    return _row_to_ingest_job(row) if row is not None else None


def get_ingest_job(
    job_id: str,
    *,
    db_path: str | Path | None = None,
) -> dict[str, Any] | None:
    """Fetch a single ingest job record by ID."""
    with _managed_conn(db_path) as conn:
        row = conn.execute("SELECT * FROM ingest_jobs WHERE job_id = ?", (job_id,)).fetchone()
    return _row_to_ingest_job(row) if row is not None else None


def list_ingest_jobs(
    limit: int = 25,
    *,
    db_path: str | Path | None = None,
) -> list[dict[str, Any]]:
    """List recent ingest jobs ordered newest-first."""
    with _managed_conn(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM ingest_jobs ORDER BY created_at DESC LIMIT ?",
            (max(1, int(limit)),),
        ).fetchall()
    return [_row_to_ingest_job(r) for r in rows]
