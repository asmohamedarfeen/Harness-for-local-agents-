"""Pure-stdlib SQLite durable RAG store with optional local Ollama embeddings."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from backend.shared.utils import is_allowed_local_url

_DEFAULT_DB_PATH = Path("data") / "localcodex.db"
_DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
_DEFAULT_EMBED_MODEL = "nomic-embed-text"


def resolve_db_path(db_path: str | Path | None = None) -> Path:
    """Resolve the SQLite database path (env override: ``LOCALCODEX_DB_PATH``)."""
    raw = db_path or os.getenv("LOCALCODEX_DB_PATH") or _DEFAULT_DB_PATH
    path = Path(raw)
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def _connect(db_path: str | Path | None = None) -> sqlite3.Connection:
    conn = sqlite3.connect(str(resolve_db_path(db_path)))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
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
    return conn


def fetch_local_embedding(
    text: str,
    *,
    base_url: str | None = None,
    model_id: str = _DEFAULT_EMBED_MODEL,
    timeout_s: float = 10.0,
) -> list[float] | None:
    """Fetch a 768-dim embedding from loopback Ollama; return ``None`` if unavailable."""
    url = (base_url or os.getenv("LC_OLLAMA_BASE_URL") or _DEFAULT_OLLAMA_URL).rstrip("/")
    if not is_allowed_local_url(url):
        return None
    if os.getenv("LC_RAG_EMBED", "1").strip().lower() in {"0", "false", "no", "off"}:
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


def upsert_document(
    document_id: str,
    filename: str,
    raw_text: str,
    chunks: list[dict[str, Any]],
    *,
    embed: bool = True,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Persist a document and its chunks (plus optional 768-dim local embeddings)."""
    digest = hashlib.sha256(raw_text.encode("utf-8")).hexdigest()
    now_s = int(time.time())
    embedded_count = 0

    rows: list[tuple[Any, ...]] = []
    for c in chunks:
        content = str(c.get("content", ""))
        vec = fetch_local_embedding(content) if embed else None
        if vec is not None:
            embedded_count += 1
        rows.append(
            (
                str(c["chunk_id"]),
                document_id,
                int(c.get("page_no", 1)),
                content,
                json.dumps(list(c.get("tags", []))),
                json.dumps(vec) if vec is not None else None,
            )
        )

    is_embedded = 1 if chunks and embedded_count == len(chunks) else 0
    with _connect(db_path) as conn:
        conn.execute("DELETE FROM documents WHERE id = ?", (document_id,))
        conn.execute(
            """
            INSERT INTO documents (id, filename, size_bytes, sha256, chunk_count, embedded, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                document_id,
                filename,
                len(raw_text.encode("utf-8")),
                digest,
                len(chunks),
                is_embedded,
                now_s,
            ),
        )
        conn.executemany(
            """
            INSERT INTO document_chunks (chunk_id, document_id, page_no, content, tags_json, embedding_json)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            rows,
        )
        conn.commit()

    return {
        "document_id": document_id,
        "filename": filename,
        "size_bytes": len(raw_text.encode("utf-8")),
        "sha256": digest,
        "chunk_count": len(chunks),
        "embedded_count": embedded_count,
        "embedded": bool(is_embedded),
        "created_at": now_s,
    }


def list_documents(*, db_path: str | Path | None = None) -> list[dict[str, Any]]:
    """List all indexed documents stored in SQLite."""
    with _connect(db_path) as conn:
        rows = conn.execute(
            "SELECT id, filename, size_bytes, sha256, chunk_count, embedded, created_at "
            "FROM documents ORDER BY created_at DESC"
        ).fetchall()
    return [
        {
            "document_id": str(r["id"]),
            "filename": str(r["filename"]),
            "size_bytes": int(r["size_bytes"]),
            "sha256": str(r["sha256"]),
            "chunk_count": int(r["chunk_count"]),
            "embedded": bool(r["embedded"]),
            "created_at": int(r["created_at"]),
        }
        for r in rows
    ]


def delete_document(document_id: str, *, db_path: str | Path | None = None) -> bool:
    """Delete a document and cascade-remove all its chunks."""
    with _connect(db_path) as conn:
        cur = conn.execute("DELETE FROM documents WHERE id = ?", (document_id,))
        conn.commit()
        return cur.rowcount > 0


def load_all_chunks(*, db_path: str | Path | None = None) -> list[dict[str, Any]]:
    """Load all stored chunks (with parsed tags and optional embedding vectors)."""
    with _connect(db_path) as conn:
        rows = conn.execute(
            "SELECT chunk_id, document_id, page_no, content, tags_json, embedding_json "
            "FROM document_chunks"
        ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        emb_raw = r["embedding_json"]
        out.append(
            {
                "chunk_id": str(r["chunk_id"]),
                "document_id": str(r["document_id"]),
                "page_no": int(r["page_no"]),
                "content": str(r["content"]),
                "tags": json.loads(r["tags_json"] or "[]"),
                "embedding": json.loads(emb_raw) if emb_raw else None,
            }
        )
    return out
