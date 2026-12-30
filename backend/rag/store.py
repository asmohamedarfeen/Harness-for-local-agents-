"""Pure-stdlib SQLite durable RAG store with FTS5, packed float32 vectors, RBAC, and ingest ledger."""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import re
import sqlite3
import struct
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Iterator

from backend.shared.utils import is_allowed_local_url

_DEFAULT_DB_PATH = Path("data") / "localcodex.db"
_DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
_DEFAULT_EMBED_MODEL = "nomic-embed-text"
_DEFAULT_EMBED_API = "ollama"
_BLOCKED_REVIEW_STATUSES: frozenset[str] = frozenset({"quarantined", "rejected"})

_INITIALIZED_DBS: dict[str, tuple[int, int]] = {}
_FTS5_SUPPORTED: bool | None = None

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
    ("ocr_doc_id", "TEXT"),
    ("blob_sha256", "TEXT"),
)

_CHUNK_MIGRATIONS: tuple[tuple[str, str], ...] = (
    ("embedding_blob", "BLOB"),
    ("embedding_dim", "INTEGER NOT NULL DEFAULT 0"),
    ("embedding_model", "TEXT"),
    ("ocr_engine", "TEXT"),
    ("ocr_quality", "REAL"),
    ("route_tier", "TEXT"),
    ("review_status", "TEXT"),
    ("section_path", "TEXT"),
    ("tile_id", "TEXT"),
    ("bbox_json", "TEXT"),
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


def _validate_vector(vec: list[float]) -> list[float]:
    """Validate that a vector contains only finite floats and has positive L2 norm."""
    out: list[float] = []
    norm_sq = 0.0
    for item in vec:
        val = float(item)
        if not math.isfinite(val):
            raise ValueError("Vector contains non-finite value (NaN or Inf)")
        out.append(val)
        norm_sq += val * val
    if norm_sq <= 0.0 or not math.isfinite(norm_sq):
        raise ValueError("Vector must have positive finite L2 norm")
    return out


def pack_vector(vec: list[float]) -> bytes:
    """Pack a finite, non-zero-norm list of floats into little-endian float32 bytes."""
    if not vec:
        return b""
    validated = _validate_vector(vec)
    return struct.pack(f"<{len(validated)}f", *validated)


def unpack_vector(blob: bytes) -> list[float] | None:
    """Unpack little-endian float32 bytes back into a list of finite floats.

    Returns ``[]`` for empty blobs and ``None`` (with stderr warning) if any
    unpacked value is non-finite (NaN or Inf) to avoid polluting cosine rankings.
    """
    if not blob:
        return []
    if len(blob) % 4 != 0:
        raise ValueError("Vector blob length must be a multiple of 4 bytes")
    count = len(blob) // 4
    vals = struct.unpack(f"<{count}f", blob)
    for v in vals:
        if not math.isfinite(v):
            sys.stderr.write(
                "[rag.store] Rejected non-finite float (NaN/Inf) in unpack_vector\n"
            )
            return None
    return list(vals)


def fts5_available(conn: sqlite3.Connection) -> bool:
    """Safely probe (and cache per process) whether this SQLite runtime supports FTS5."""
    global _FTS5_SUPPORTED
    if _FTS5_SUPPORTED is not None:
        return _FTS5_SUPPORTED
    try:
        opts = conn.execute("PRAGMA compile_options").fetchall()
        if any(str(row[0]).upper() == "ENABLE_FTS5" for row in opts):
            _FTS5_SUPPORTED = True
            return True
        conn.execute("CREATE VIRTUAL TABLE temp._fts5_probe USING fts5(x)")
        conn.execute("DROP TABLE temp._fts5_probe")
        _FTS5_SUPPORTED = True
        return True
    except sqlite3.OperationalError:
        _FTS5_SUPPORTED = False
        return False


def _ensure_columns(
    conn: sqlite3.Connection,
    table_name: str,
    columns: tuple[tuple[str, str], ...],
) -> None:
    existing = {str(row[1]) for row in conn.execute(f"PRAGMA table_info({table_name})").fetchall()}
    for col_name, col_def in columns:
        if col_name not in existing:
            try:
                conn.execute(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_def}")
            except sqlite3.OperationalError as exc:
                # Concurrent cold-start worker processes may race on adding the same column.
                if "duplicate column name" not in str(exc).lower():
                    raise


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


def _db_file_sig(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
    except OSError:
        return None
    if st.st_size <= 0:
        return None
    return (int(st.st_ino), int(st.st_ctime_ns))


def _connect(db_path: str | Path | None = None) -> sqlite3.Connection:
    resolved = resolve_db_path(db_path)
    resolved_key = str(resolved.resolve(strict=False))
    sig_before = _db_file_sig(resolved)
    needs_init = sig_before is None or _INITIALIZED_DBS.get(resolved_key) != sig_before

    conn = sqlite3.connect(str(resolved))
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 5000")
        if not needs_init:
            return conn
        try:
            conn.execute("PRAGMA journal_mode = WAL")
        except sqlite3.OperationalError as exc:
            sys.stderr.write(f"[rag.store] WAL mode setup failed for {resolved}: {exc}\n")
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
            "CREATE INDEX IF NOT EXISTS idx_documents_ocr_doc_id ON documents(ocr_doc_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON document_chunks(document_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_chunks_embedding_model_dim "
            "ON document_chunks(embedding_model, embedding_dim)"
        )
        _ensure_fts5(conn)
        conn.commit()
        sig_after = _db_file_sig(resolved)
        if sig_after is not None:
            _INITIALIZED_DBS[resolved_key] = sig_after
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


def resolve_embedding_config(args: dict[str, Any] | None = None) -> tuple[str, str, str]:
    """Resolve ``(model_id, base_url, embed_api)`` from profile args, env, or defaults."""
    cfg = args or {}
    model = str(
        cfg.get("profile_embed_model")
        or cfg.get("embed_model")
        or cfg.get("embedding_model")
        or os.getenv("LC_EMBED_MODEL")
        or _DEFAULT_EMBED_MODEL
    ).strip() or _DEFAULT_EMBED_MODEL
    base_url = str(
        cfg.get("profile_embed_base_url")
        or cfg.get("embed_base_url")
        or os.getenv("LC_EMBED_BASE_URL")
        or os.getenv("LC_OLLAMA_BASE_URL")
        or _DEFAULT_OLLAMA_URL
    ).strip().rstrip("/") or _DEFAULT_OLLAMA_URL
    embed_api = str(
        cfg.get("profile_embed_api")
        or cfg.get("embed_api")
        or os.getenv("LC_EMBED_API")
        or _DEFAULT_EMBED_API
    ).strip().lower()
    if embed_api not in {"ollama", "openai"}:
        embed_api = _DEFAULT_EMBED_API
    return model, base_url, embed_api


def _parse_valid_vector(raw: Any) -> list[float] | None:
    if not isinstance(raw, list) or not raw:
        return None
    try:
        return _validate_vector(raw)
    except (TypeError, ValueError) as exc:
        sys.stderr.write(f"[rag.store] Rejected invalid embedding vector: {exc}\n")
        return None


def _is_connection_refused_error(exc: BaseException) -> bool:
    """Return True when ``exc`` indicates a refused connection (fail fast, no retry storm)."""
    if isinstance(exc, ConnectionRefusedError):
        return True
    if isinstance(exc, urllib.error.URLError) and isinstance(exc.reason, ConnectionRefusedError):
        return True
    if isinstance(exc, OSError) and getattr(exc, "errno", None) in {61, 111, 10061}:
        return True
    reason_text = str(getattr(exc, "reason", exc)).lower()
    return "connection refused" in reason_text or "actively refused" in reason_text


def _urlopen_json_with_retry_meta(
    req: urllib.request.Request,
    *,
    timeout_s: float,
    max_retries: int,
    label: str,
    fail_fast_on_refused: bool = False,
) -> tuple[dict[str, Any] | None, int | None, BaseException | None]:
    retries = max(0, int(max_retries))
    last_http_status: int | None = None
    last_exc: BaseException | None = None
    for attempt in range(retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:  # noqa: S310
                data = json.loads(resp.read().decode("utf-8"))
            return (data if isinstance(data, dict) else None), 200, None
        except urllib.error.HTTPError as exc:
            last_http_status = exc.code
            last_exc = exc
            sys.stderr.write(
                f"[rag.store] {label} attempt {attempt + 1}/{retries + 1} HTTP {exc.code}: {exc}\n"
            )
            if exc.code in {404, 405}:
                return None, last_http_status, last_exc
            if attempt < retries:
                time.sleep(0.1 * (2 ** attempt))
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            last_exc = exc
            sys.stderr.write(
                f"[rag.store] {label} attempt {attempt + 1}/{retries + 1} failed: {exc}\n"
            )
            if fail_fast_on_refused and _is_connection_refused_error(exc):
                return None, last_http_status, last_exc
            if attempt < retries:
                time.sleep(0.1 * (2 ** attempt))
    return None, last_http_status, last_exc


def _urlopen_json_with_retry(
    req: urllib.request.Request,
    *,
    timeout_s: float,
    max_retries: int,
    label: str,
) -> dict[str, Any] | None:
    data, _, _ = _urlopen_json_with_retry_meta(
        req, timeout_s=timeout_s, max_retries=max_retries, label=label
    )
    return data


def _openai_embeddings_url(base_url: str) -> str:
    clean = base_url.rstrip("/")
    if clean.endswith("/v1"):
        return f"{clean}/embeddings"
    return f"{clean}/v1/embeddings"


def fetch_local_embedding(
    text: str,
    *,
    base_url: str | None = None,
    model_id: str | None = None,
    embed_api: str | None = None,
    timeout_s: float = 25.0,
    max_retries: int = 2,
) -> list[float] | None:
    """Fetch a single embedding from local Ollama or OpenAI-compatible ``/v1/embeddings``."""
    resolved_model = (model_id or os.getenv("LC_EMBED_MODEL") or _DEFAULT_EMBED_MODEL).strip()
    url = (
        base_url
        or os.getenv("LC_EMBED_BASE_URL")
        or os.getenv("LC_OLLAMA_BASE_URL")
        or _DEFAULT_OLLAMA_URL
    ).rstrip("/")
    api = (embed_api or os.getenv("LC_EMBED_API") or _DEFAULT_EMBED_API).strip().lower()
    if not is_allowed_local_url(url) or not _embed_enabled():
        return None

    if api == "openai":
        body = json.dumps({"model": resolved_model, "input": text[:4000]}).encode("utf-8")
        req = urllib.request.Request(
            _openai_embeddings_url(url),
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        data = _urlopen_json_with_retry(
            req, timeout_s=timeout_s, max_retries=max_retries, label="openai /v1/embeddings"
        )
        if not data:
            return None
        items = data.get("data")
        if isinstance(items, list) and items and isinstance(items[0], dict):
            return _parse_valid_vector(items[0].get("embedding"))
        return None

    body = json.dumps({"model": resolved_model, "prompt": text[:4000]}).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/api/embeddings",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    data = _urlopen_json_with_retry(
        req, timeout_s=timeout_s, max_retries=max_retries, label="ollama /api/embeddings"
    )
    if not data:
        return None
    return _parse_valid_vector(data.get("embedding"))


def fetch_local_embeddings_batch(
    texts: list[str],
    *,
    base_url: str | None = None,
    model_id: str | None = None,
    embed_api: str | None = None,
    timeout_s: float = 20.0,
    batch_size: int = 32,
    max_retries: int = 2,
) -> list[list[float] | None]:
    """Batch-fetch embeddings via local Ollama ``/api/embed`` or OpenAI ``/v1/embeddings``."""
    if not texts:
        return []
    resolved_model = (model_id or os.getenv("LC_EMBED_MODEL") or _DEFAULT_EMBED_MODEL).strip()
    url = (
        base_url
        or os.getenv("LC_EMBED_BASE_URL")
        or os.getenv("LC_OLLAMA_BASE_URL")
        or _DEFAULT_OLLAMA_URL
    ).rstrip("/")
    api = (embed_api or os.getenv("LC_EMBED_API") or _DEFAULT_EMBED_API).strip().lower()
    if not is_allowed_local_url(url) or not _embed_enabled():
        return [None] * len(texts)

    step = max(1, int(batch_size))
    results: list[list[float] | None] = []
    circuit_open = False
    for start in range(0, len(texts), step):
        remaining = len(texts) - start
        if circuit_open:
            results.extend([None] * min(step, remaining))
            continue

        chunk = [str(t)[:4000] for t in texts[start : start + step]]
        if api == "openai":
            body = json.dumps({"model": resolved_model, "input": chunk}).encode("utf-8")
            req = urllib.request.Request(
                _openai_embeddings_url(url),
                data=body,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            data, status_code, last_exc = _urlopen_json_with_retry_meta(
                req,
                timeout_s=timeout_s,
                max_retries=max_retries,
                label="openai /v1/embeddings batch",
                fail_fast_on_refused=True,
            )
            if data is None:
                circuit_open = True
                sys.stderr.write(
                    f"[rag.store] Embedding circuit breaker OPEN for {url} ({resolved_model}): "
                    f"batch probe failed (status={status_code}, err={last_exc}); "
                    f"skipping {remaining} chunk(s) to prevent retry storm\n"
                )
                results.extend([None] * len(chunk))
                continue
            batch_vecs: list[list[float] | None] = [None] * len(chunk)
            if isinstance(data.get("data"), list):
                for item in data["data"]:
                    if not isinstance(item, dict):
                        continue
                    idx = item.get("index")
                    if isinstance(idx, int) and 0 <= idx < len(chunk):
                        batch_vecs[idx] = _parse_valid_vector(item.get("embedding"))
            results.extend(batch_vecs)
            continue

        body = json.dumps({"model": resolved_model, "input": chunk}).encode("utf-8")
        req = urllib.request.Request(
            f"{url}/api/embed",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        data, status_code, last_exc = _urlopen_json_with_retry_meta(
            req,
            timeout_s=timeout_s,
            max_retries=max_retries,
            label="ollama /api/embed batch",
            fail_fast_on_refused=True,
        )
        batch_vecs_opt: list[list[float] | None] | None = None
        if data:
            raw_list = data.get("embeddings")
            if isinstance(raw_list, list) and len(raw_list) == len(chunk):
                batch_vecs_opt = [_parse_valid_vector(item) for item in raw_list]

        if batch_vecs_opt is None:
            # Trip circuit breaker on transport/outage errors instead of 32x3 retry storm.
            # Only fall back to legacy /api/embeddings when server responded with HTTP 404/405
            # or returned a non-matching JSON shape, and probe chunk[0] once first.
            can_probe_legacy = status_code in {404, 405} or data is not None
            if not can_probe_legacy:
                circuit_open = True
                sys.stderr.write(
                    f"[rag.store] Embedding circuit breaker OPEN for {url} ({resolved_model}): "
                    f"batch probe failed (status={status_code}, err={last_exc}); "
                    f"skipping {remaining} chunk(s) to prevent retry storm\n"
                )
                results.extend([None] * len(chunk))
                continue

            first_vec = fetch_local_embedding(
                chunk[0],
                base_url=url,
                model_id=resolved_model,
                embed_api=api,
                timeout_s=timeout_s,
                max_retries=0,
            )
            if first_vec is None:
                circuit_open = True
                sys.stderr.write(
                    f"[rag.store] Embedding circuit breaker OPEN for {url} ({resolved_model}): "
                    f"legacy /api/embeddings probe failed; skipping {remaining} chunk(s)\n"
                )
                results.extend([None] * len(chunk))
                continue

            batch_vecs_opt = [first_vec]
            for t in chunk[1:]:
                vec = fetch_local_embedding(
                    t,
                    base_url=url,
                    model_id=resolved_model,
                    embed_api=api,
                    timeout_s=timeout_s,
                    max_retries=max_retries,
                )
                if vec is None:
                    circuit_open = True
                    sys.stderr.write(
                        f"[rag.store] Embedding circuit breaker OPEN mid-batch for {url} "
                        f"({resolved_model}); skipping remaining chunk(s)\n"
                    )
                    batch_vecs_opt.extend([None] * (len(chunk) - len(batch_vecs_opt)))
                    break
                batch_vecs_opt.append(vec)
        results.extend(batch_vecs_opt)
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

    norm_role = normalize_role(role)
    allowed_cls = _allowed_classifications_for_role(norm_role)
    placeholders = ",".join("?" for _ in allowed_cls)
    clauses.append(f"{alias}.classification IN ({placeholders})")
    params.extend(allowed_cls)

    # Enforce allowed_roles in SQL so LIMIT never lets restricted docs starve authorized users.
    if norm_role != "admin":
        clauses.append(
            f"(CASE WHEN {alias}.allowed_roles_json IS NOT NULL "
            f"AND json_valid({alias}.allowed_roles_json) = 1 "
            f"THEN CASE WHEN json_type({alias}.allowed_roles_json) = 'array' "
            f"THEN EXISTS (SELECT 1 FROM json_each({alias}.allowed_roles_json) "
            "WHERE type = 'text' AND LOWER(TRIM(value)) = ?) "
            "ELSE 0 END ELSE 0 END) = 1"
        )
        params.append(norm_role)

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
    keys = row.keys()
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
        "ocr_doc_id": str(row["ocr_doc_id"]) if "ocr_doc_id" in keys and row["ocr_doc_id"] else None,
        "blob_sha256": str(row["blob_sha256"]) if "blob_sha256" in keys and row["blob_sha256"] else None,
        "created_at": int(row["created_at"]),
        "updated_at": int(row["updated_at"] or row["created_at"]),
    }


def _check_review_status_allowed(status: Any) -> str | None:
    if status is None:
        return None
    norm = str(status).strip().lower()
    if not norm:
        return None
    if norm in _BLOCKED_REVIEW_STATUSES:
        raise ValueError(f"Refusing to index content with review_status={norm!r}")
    return norm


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
    embedding_model: str | None = None,
    embed_base_url: str | None = None,
    embed_api: str | None = None,
    ocr_doc_id: str | None = None,
    blob_sha256: str | None = None,
    chunk_provenance: dict[str, Any] | list[dict[str, Any]] | None = None,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Persist a document and its chunks with packed float32 embeddings, provenance, and FTS5 sync."""
    # Hard-refuse quarantined or rejected pages/chunks before touching the database.
    global_prov = chunk_provenance if isinstance(chunk_provenance, dict) else {}
    _check_review_status_allowed(global_prov.get("review_status"))
    prov_list = chunk_provenance if isinstance(chunk_provenance, list) else None
    merged_prov: list[dict[str, Any]] = []
    for idx, c in enumerate(chunks):
        item_prov: dict[str, Any] = dict(global_prov)
        if prov_list is not None and idx < len(prov_list) and isinstance(prov_list[idx], dict):
            item_prov.update(prov_list[idx])
        for key in (
            "embedding_model",
            "ocr_engine",
            "ocr_quality",
            "route_tier",
            "review_status",
            "section_path",
            "tile_id",
            "bbox_json",
        ):
            if key in c and c[key] is not None:
                item_prov[key] = c[key]
        _check_review_status_allowed(item_prov.get("review_status"))
        merged_prov.append(item_prov)

    raw_bytes = raw_text.encode("utf-8")
    digest = hashlib.sha256(raw_bytes).hexdigest()
    now_s = int(time.time())

    norm_doc_type = (doc_type or "sop").strip().lower() or "sop"
    norm_department = (department or "general").strip().lower() or "general"
    norm_classification = normalize_classification(classification)
    roles_list = _parse_allowed_roles(allowed_roles)
    roles_json = json.dumps(roles_list)
    clean_source_path = str(source_path or "")
    clean_ocr_doc_id = str(ocr_doc_id).strip() if ocr_doc_id else None
    clean_blob_sha256 = str(blob_sha256).strip() if blob_sha256 else None
    active_model = (
        str(embedding_model).strip()
        if embedding_model
        else (os.getenv("LC_EMBED_MODEL") or _DEFAULT_EMBED_MODEL if embed else None)
    )

    if skip_if_unchanged:
        with _managed_conn(db_path) as conn:
            existing = conn.execute(
                "SELECT id, filename, size_bytes, sha256, chunk_count, embedded, "
                "doc_type, department, classification, allowed_roles_json, source_path, "
                "ocr_doc_id, blob_sha256, created_at, updated_at FROM documents WHERE id = ?",
                (document_id,),
            ).fetchone()
            stored_models: set[str] = set()
            if existing is not None and embed and bool(existing["embedded"]):
                model_rows = conn.execute(
                    "SELECT DISTINCT embedding_model FROM document_chunks "
                    "WHERE document_id = ? AND embedding_dim > 0",
                    (document_id,),
                ).fetchall()
                stored_models = {str(r[0] or "") for r in model_rows}
        if existing is not None:
            same_meta = (
                str(existing["sha256"]) == digest
                and str(existing["department"]) == norm_department
                and normalize_classification(existing["classification"]) == norm_classification
                and str(existing["doc_type"]) == norm_doc_type
                and json.dumps(_parse_allowed_roles(existing["allowed_roles_json"])) == roles_json
                and (clean_ocr_doc_id is None or existing["ocr_doc_id"] == clean_ocr_doc_id)
                and (clean_blob_sha256 is None or existing["blob_sha256"] == clean_blob_sha256)
            )
            if same_meta and embed:
                # Never skip unembedded docs or docs indexed with a different embedding model.
                if not bool(existing["embedded"]):
                    same_meta = False
                elif active_model and stored_models != {active_model}:
                    same_meta = False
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
        vecs = fetch_local_embeddings_batch(
            [str(c.get("content", "")) for c in chunks],
            base_url=embed_base_url,
            model_id=active_model,
            embed_api=embed_api,
        )
    else:
        vecs = [None] * len(chunks)

    embedded_count = 0
    rows: list[tuple[Any, ...]] = []
    fts_rows: list[tuple[str, str, str, str]] = []
    for c, vec, prov in zip(chunks, vecs, merged_prov):
        content = str(c.get("content", ""))
        tags = list(c.get("tags", []))
        blob: bytes | None = None
        dim = 0
        chunk_model: str | None = None
        if vec is not None and len(vec) > 0:
            blob = pack_vector(vec)
            dim = len(vec)
            raw_cm = prov.get("embedding_model") or active_model
            chunk_model = str(raw_cm).strip() if raw_cm else None
            embedded_count += 1
        quality_raw = prov.get("ocr_quality")
        ocr_quality = float(quality_raw) if quality_raw is not None else None
        bbox_raw = prov.get("bbox_json")
        bbox_json = (
            bbox_raw
            if isinstance(bbox_raw, str)
            else (json.dumps(bbox_raw) if bbox_raw is not None else None)
        )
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
                chunk_model,
                str(prov["ocr_engine"]) if prov.get("ocr_engine") is not None else None,
                ocr_quality,
                str(prov["route_tier"]) if prov.get("route_tier") is not None else None,
                _check_review_status_allowed(prov.get("review_status")),
                str(prov["section_path"]) if prov.get("section_path") is not None else None,
                str(prov["tile_id"]) if prov.get("tile_id") is not None else None,
                bbox_json,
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
        # Atomically purge stale documents/chunks sharing the same ocr_doc_id or document_id.
        if clean_ocr_doc_id:
            stale_ids = [
                str(r[0])
                for r in conn.execute(
                    "SELECT id FROM documents WHERE ocr_doc_id = ? AND id != ?",
                    (clean_ocr_doc_id, document_id),
                ).fetchall()
            ]
            for stale_id in stale_ids:
                if has_fts:
                    conn.execute(
                        "DELETE FROM document_chunks_fts WHERE document_id = ?", (stale_id,)
                    )
                conn.execute("DELETE FROM documents WHERE id = ?", (stale_id,))

        if has_fts:
            conn.execute("DELETE FROM document_chunks_fts WHERE document_id = ?", (document_id,))
        conn.execute("DELETE FROM documents WHERE id = ?", (document_id,))
        conn.execute(
            """
            INSERT INTO documents (
                id, filename, size_bytes, sha256, chunk_count, embedded,
                doc_type, department, classification, allowed_roles_json,
                source_path, ocr_doc_id, blob_sha256, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                clean_ocr_doc_id,
                clean_blob_sha256,
                now_s,
                now_s,
            ),
        )
        if rows:
            conn.executemany(
                """
                INSERT INTO document_chunks (
                    chunk_id, document_id, page_no, content, tags_json,
                    embedding_json, embedding_blob, embedding_dim,
                    embedding_model, ocr_engine, ocr_quality, route_tier,
                    review_status, section_path, tile_id, bbox_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        "ocr_doc_id": clean_ocr_doc_id,
        "blob_sha256": clean_blob_sha256,
        "embedding_model": active_model,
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
        # Preserve single-digit industrial unit/train IDs ("Train 1", "Unit 2", "Stage 3").
        if (len(key) <= 1 and not key.isdigit()) or key in STOPWORDS or key in seen:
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
    """Run RBAC-prefiltered FTS5 BM25 search and return ``(chunk_id, score)`` best-first."""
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
    with _managed_conn(db_path) as conn:
        if not fts5_available(conn):
            return []
        try:
            rows = conn.execute(sql, [match_expr, *params, int(limit)]).fetchall()
        except sqlite3.OperationalError as exc:
            sys.stderr.write(f"[rag.store] fts_search OperationalError: {exc}\n")
            return []

    results: list[tuple[str, float]] = []
    for r in rows:
        allowed_roles = _parse_allowed_roles(r["allowed_roles_json"])
        if not role_can_access(role, str(r["classification"]), allowed_roles):
            continue
        raw_rank = float(r["rank"]) if r["rank"] is not None else 0.0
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
            "ocr_doc_id, blob_sha256, created_at, updated_at FROM documents WHERE id = ?",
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
                   c.embedding_dim, c.embedding_model, c.ocr_engine, c.ocr_quality,
                   c.route_tier, c.review_status, c.section_path, c.tile_id, c.bbox_json,
                   d.filename, d.sha256, d.ocr_doc_id, d.blob_sha256, d.doc_type,
                   d.department, d.classification, d.allowed_roles_json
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
        "ocr_doc_id": str(row["ocr_doc_id"]) if row["ocr_doc_id"] else None,
        "blob_sha256": str(row["blob_sha256"]) if row["blob_sha256"] else None,
        "page_no": int(row["page_no"]),
        "content": str(row["content"]),
        "tags": json.loads(row["tags_json"] or "[]"),
        "embedding_dim": int(row["embedding_dim"] or 0),
        "embedding_model": str(row["embedding_model"]) if row["embedding_model"] else None,
        "ocr_engine": str(row["ocr_engine"]) if row["ocr_engine"] else None,
        "ocr_quality": float(row["ocr_quality"]) if row["ocr_quality"] is not None else None,
        "route_tier": str(row["route_tier"]) if row["route_tier"] else None,
        "review_status": str(row["review_status"]) if row["review_status"] else None,
        "section_path": str(row["section_path"]) if row["section_path"] else None,
        "tile_id": str(row["tile_id"]) if row["tile_id"] else None,
        "bbox_json": str(row["bbox_json"]) if row["bbox_json"] else None,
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
        "d.ocr_doc_id, d.blob_sha256, d.created_at, d.updated_at "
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
    """Count documents visible to the given role using SQL aggregation."""
    where_sql, params = _build_doc_filter_sql(
        alias="d",
        role=role,
        department=department,
    )
    with _managed_conn(db_path) as conn:
        row = conn.execute(f"SELECT COUNT(*) FROM documents d WHERE {where_sql}", params).fetchone()
    return int(row[0]) if row is not None else 0


def kb_stats(*, role: str = "admin", db_path: str | Path | None = None) -> dict[str, Any]:
    """Return high-level KB metrics scoped to the given role via SQL aggregation."""
    resolved = resolve_db_path(db_path)
    where_sql, params = _build_doc_filter_sql(alias="d", role=role)
    with _managed_conn(resolved) as conn:
        has_fts = fts5_available(conn)
        row = conn.execute(
            "SELECT COUNT(*), COALESCE(SUM(d.chunk_count), 0), "
            "COALESCE(SUM(CASE WHEN d.embedded = 1 THEN 1 ELSE 0 END), 0) "
            f"FROM documents d WHERE {where_sql}",
            params,
        ).fetchone()
    db_bytes = resolved.stat().st_size if resolved.exists() else 0
    return {
        "documents": int(row[0]) if row is not None else 0,
        "chunks": int(row[1]) if row is not None else 0,
        "embedded_documents": int(row[2]) if row is not None else 0,
        "fts5_enabled": has_fts,
        "db_bytes": db_bytes,
    }


def rag_health(*, role: str = "admin", db_path: str | Path | None = None) -> dict[str, Any]:
    """Return embedding health and model-drift diagnostics via pure SQL queries."""
    resolved = resolve_db_path(db_path)
    where_sql, params = _build_doc_filter_sql(alias="d", role=role)
    with _managed_conn(resolved) as conn:
        doc_row = conn.execute(
            "SELECT "
            "COUNT(*), "
            "COALESCE(SUM(CASE WHEN d.embedded = 1 THEN 1 ELSE 0 END), 0), "
            "COALESCE(SUM(CASE WHEN d.embedded = 0 THEN 1 ELSE 0 END), 0) "
            f"FROM documents d WHERE {where_sql}",
            params,
        ).fetchone()
        model_rows = conn.execute(
            "SELECT DISTINCT COALESCE(NULLIF(TRIM(c.embedding_model), ''), 'unknown') AS model "
            "FROM document_chunks c "
            "JOIN documents d ON d.id = c.document_id "
            f"WHERE {where_sql} AND c.embedding_dim > 0 "
            "ORDER BY model ASC",
            params,
        ).fetchall()
        dim_rows = conn.execute(
            "SELECT DISTINCT c.embedding_dim AS dim "
            "FROM document_chunks c "
            "JOIN documents d ON d.id = c.document_id "
            f"WHERE {where_sql} AND c.embedding_dim > 0 "
            "ORDER BY dim ASC",
            params,
        ).fetchall()

    embedding_models = [str(r[0]) for r in model_rows if r[0] is not None]
    embedding_dims = [int(r[0]) for r in dim_rows if r[0] is not None]
    model_drift_detected = len(embedding_models) > 1 or len(embedding_dims) > 1
    return {
        "total_docs": int(doc_row[0]) if doc_row is not None else 0,
        "embedded_docs": int(doc_row[1]) if doc_row is not None else 0,
        "degraded_bm25_docs": int(doc_row[2]) if doc_row is not None else 0,
        "embedding_models": embedding_models,
        "embedding_dims": embedding_dims,
        "model_drift_detected": model_drift_detected,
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
    """Load RBAC-filtered chunks joined with document metadata and OCR provenance.

    Filters in SQL and checks ``role_can_access`` before unpacking float32 vectors.
    """
    where_sql, params = _build_doc_filter_sql(
        alias="d",
        role=role,
        department=department,
        document_ids=document_ids,
    )
    emb_cols = (
        "c.embedding_blob, c.embedding_json, c.embedding_dim, c.embedding_model"
        if include_embeddings
        else "NULL AS embedding_blob, NULL AS embedding_json, c.embedding_dim, c.embedding_model"
    )
    sql = (
        f"SELECT c.chunk_id, c.document_id, c.page_no, c.content, c.tags_json, {emb_cols}, "
        "c.ocr_engine, c.ocr_quality, c.route_tier, c.review_status, "
        "c.section_path, c.tile_id, c.bbox_json, "
        "d.filename, d.sha256, d.ocr_doc_id, d.blob_sha256, d.doc_type, d.department, "
        "d.classification, d.allowed_roles_json, d.source_path "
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
                if isinstance(parsed, list):
                    cand = [float(x) for x in parsed]
                    vec = cand if all(math.isfinite(x) for x in cand) else None
                else:
                    vec = None
        out.append(
            {
                "chunk_id": str(r["chunk_id"]),
                "document_id": str(r["document_id"]),
                "filename": str(r["filename"]),
                "sha256": str(r["sha256"]),
                "ocr_doc_id": str(r["ocr_doc_id"]) if r["ocr_doc_id"] else None,
                "blob_sha256": str(r["blob_sha256"]) if r["blob_sha256"] else None,
                "page_no": int(r["page_no"]),
                "content": str(r["content"]),
                "tags": json.loads(r["tags_json"] or "[]"),
                "embedding": vec,
                "embedding_dim": (
                    int(r["embedding_dim"] or len(vec))
                    if (not include_embeddings or vec)
                    else 0
                ),
                "embedding_model": str(r["embedding_model"]) if r["embedding_model"] else None,
                "ocr_engine": str(r["ocr_engine"]) if r["ocr_engine"] else None,
                "ocr_quality": float(r["ocr_quality"]) if r["ocr_quality"] is not None else None,
                "route_tier": str(r["route_tier"]) if r["route_tier"] else None,
                "review_status": str(r["review_status"]) if r["review_status"] else None,
                "section_path": str(r["section_path"]) if r["section_path"] else None,
                "tile_id": str(r["tile_id"]) if r["tile_id"] else None,
                "bbox_json": str(r["bbox_json"]) if r["bbox_json"] else None,
                "doc_type": str(r["doc_type"] or "sop"),
                "department": str(r["department"] or "general"),
                "classification": normalize_classification(r["classification"]),
                "allowed_roles": allowed_roles,
                "source_path": str(r["source_path"] or ""),
            }
        )
    return out


def backfill_document_embeddings(
    *,
    model_id: str,
    base_url: str | None = None,
    embed_api: str | None = None,
    department: str | None = None,
    limit: int = 100,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Re-embed documents where ``embedded = 0`` or chunk ``embedding_model`` differs."""
    clean_model = (model_id or _DEFAULT_EMBED_MODEL).strip()
    clauses: list[str] = [
        "(d.embedded = 0 OR EXISTS ("
        "SELECT 1 FROM document_chunks c WHERE c.document_id = d.id "
        "AND (c.embedding_dim = 0 OR c.embedding_model IS NULL OR c.embedding_model != ?)"
        "))"
    ]
    params: list[Any] = [clean_model]
    if department is not None and department.strip():
        clauses.append("d.department = ?")
        params.append(department.strip().lower())
    params.append(max(1, int(limit)))

    sql = f"SELECT d.id FROM documents d WHERE {' AND '.join(clauses)} ORDER BY d.created_at ASC LIMIT ?"
    with _managed_conn(db_path) as conn:
        doc_ids = [str(r[0]) for r in conn.execute(sql, params).fetchall()]

    backfilled_docs = 0
    skipped_docs = 0
    failed_docs = 0
    errors: list[dict[str, str]] = []

    for doc_id in doc_ids:
        with _managed_conn(db_path) as conn:
            chunk_rows = conn.execute(
                "SELECT chunk_id, content FROM document_chunks WHERE document_id = ? ORDER BY page_no ASC, chunk_id ASC",
                (doc_id,),
            ).fetchall()
        if not chunk_rows:
            skipped_docs += 1
            continue
        texts = [str(r["content"]) for r in chunk_rows]
        vecs = fetch_local_embeddings_batch(
            texts,
            base_url=base_url,
            model_id=clean_model,
            embed_api=embed_api,
        )
        valid_updates: list[tuple[bytes, int, str, str]] = []
        for row, vec in zip(chunk_rows, vecs):
            if vec is None:
                continue
            try:
                blob = pack_vector(vec)
            except ValueError as exc:
                sys.stderr.write(f"[rag.store] backfill pack_vector failed for {row['chunk_id']}: {exc}\n")
                continue
            valid_updates.append((blob, len(vec), clean_model, str(row["chunk_id"])))

        if len(valid_updates) != len(chunk_rows):
            failed_docs += 1
            errors.append(
                {
                    "document_id": doc_id,
                    "error": f"Embedded {len(valid_updates)}/{len(chunk_rows)} chunks",
                }
            )
        if valid_updates:
            with _managed_conn(db_path) as conn:
                conn.executemany(
                    "UPDATE document_chunks SET embedding_blob = ?, embedding_json = NULL, "
                    "embedding_dim = ?, embedding_model = ? WHERE chunk_id = ?",
                    valid_updates,
                )
                is_full = 1 if len(valid_updates) == len(chunk_rows) else 0
                conn.execute(
                    "UPDATE documents SET embedded = ?, updated_at = ? WHERE id = ?",
                    (is_full, int(time.time()), doc_id),
                )
            if len(valid_updates) == len(chunk_rows):
                backfilled_docs += 1

    return {
        "total_candidates": len(doc_ids),
        "backfilled_docs": backfilled_docs,
        "skipped_docs": skipped_docs,
        "failed_docs": failed_docs,
        "embedding_model": clean_model,
        "embed_api": (embed_api or _DEFAULT_EMBED_API).strip().lower(),
        "errors": errors,
    }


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
