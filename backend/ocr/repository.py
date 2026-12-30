"""Repository protocol and SQLite WAL persistence for OCR blobs, docs, pages, and jobs."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import sys
import tempfile
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from backend.ocr.schemas import OcrExtractionBundle, OcrPageResult
from backend.shared.ocr_constants import DEFAULT_QUALITY_THRESHOLD

_VALID_DOC_STATUSES = frozenset(
    {"queued", "running", "completed", "needs_review", "failed", "indexed"}
)
_VALID_ROUTE_TIERS = frozenset({"digital", "ocr", "vlm", "human"})
_VALID_REVIEW_STATUSES = frozenset({"auto_pass", "quarantined", "approved", "rejected"})
_CORRECTION_ALLOWED_ROLES = frozenset({"admin", "engineer"})
_MIME_EXT_FALLBACK: dict[str, str] = {
    "application/pdf": "pdf",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/tiff": "tiff",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/webp": "webp",
}

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS ocr_blobs (
    sha256 TEXT PRIMARY KEY,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    storage_relpath TEXT NOT NULL,
    original_filename TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_accessed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ocr_documents (
    ocr_doc_id TEXT PRIMARY KEY,
    blob_sha256 TEXT NOT NULL,
    filename TEXT NOT NULL,
    page_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK(status IN ('queued','running','completed','needs_review','failed','indexed')),
    department TEXT NOT NULL DEFAULT '',
    classification TEXT NOT NULL DEFAULT 'internal',
    allowed_roles_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    truncated INTEGER NOT NULL DEFAULT 0,
    error_json TEXT,
    FOREIGN KEY(blob_sha256) REFERENCES ocr_blobs(sha256)
);

CREATE TABLE IF NOT EXISTS ocr_pages (
    ocr_doc_id TEXT NOT NULL,
    page_no INTEGER NOT NULL,
    route_tier TEXT NOT NULL CHECK(route_tier IN ('digital','ocr','vlm','human')),
    engine TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    quality REAL NOT NULL DEFAULT 0.0,
    qa_passed INTEGER NOT NULL DEFAULT 0,
    escalated INTEGER NOT NULL DEFAULT 0,
    retries INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    text_markdown TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    tile_refs_json TEXT NOT NULL DEFAULT '[]',
    review_status TEXT NOT NULL CHECK(review_status IN ('auto_pass','quarantined','approved','rejected')),
    reviewed_by TEXT,
    reviewed_at TEXT,
    PRIMARY KEY(ocr_doc_id, page_no),
    FOREIGN KEY(ocr_doc_id) REFERENCES ocr_documents(ocr_doc_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ocr_jobs (
    job_id TEXT PRIMARY KEY,
    ocr_doc_id TEXT NOT NULL,
    status TEXT NOT NULL,
    total_pages INTEGER NOT NULL DEFAULT 0,
    processed_pages INTEGER NOT NULL DEFAULT 0,
    quarantined_pages INTEGER NOT NULL DEFAULT 0,
    failed_pages INTEGER NOT NULL DEFAULT 0,
    error_text TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(ocr_doc_id) REFERENCES ocr_documents(ocr_doc_id) ON DELETE CASCADE
);
"""


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _safe_extension(filename: str, mime_type: str) -> str:
    raw_ext = Path(filename).suffix.lower().lstrip(".")
    cleaned = re.sub(r"[^a-z0-9]", "", raw_ext)
    if cleaned:
        return cleaned[:12]
    return _MIME_EXT_FALLBACK.get(mime_type.lower(), "bin")


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


@runtime_checkable
class OcrRepository(Protocol):
    """Abstract persistence contract for OCR extraction bundles and temp cleanup."""

    def save_extraction(self, bundle: OcrExtractionBundle) -> str:
        """Persist extraction bundle and return artifact reference path."""
        ...

    def get_extraction(self, task_id: str, source_sha256: str) -> OcrExtractionBundle | None:
        """Fetch cached OCR output by document SHA-256 to avoid duplicate passes."""
        ...


class SqliteOcrRepository:
    """Pure-stdlib SQLite WAL repository with content-addressed OCR blob storage."""

    def __init__(
        self,
        db_path: str | Path = "data/ocr.db",
        blob_root: str | Path = "data/ocr_blobs",
    ) -> None:
        self._db_path = Path(db_path)
        self._blob_root = Path(blob_root)
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        self._blob_root.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    @property
    def db_path(self) -> Path:
        return self._db_path

    @property
    def blob_root(self) -> Path:
        return self._blob_root

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self._db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 5000")
        return conn

    def _init_schema(self) -> None:
        conn = self._connect()
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(_SCHEMA_SQL)
            conn.commit()
        finally:
            conn.close()

    def store_blob(
        self,
        data: bytes,
        mime_type: str,
        original_filename: str,
        expected_sha256: str | None = None,
    ) -> dict[str, Any]:
        """Store raw binary bytes under ``<blob_root>/<sha[:2]>/<sha>.<ext>`` with dedupe."""
        if not data:
            raise ValueError("Cannot store empty OCR blob")
        sha256 = hashlib.sha256(data).hexdigest()
        if expected_sha256 is not None and sha256 != expected_sha256.strip().lower():
            raise ValueError(
                f"Blob SHA-256 mismatch: expected {expected_sha256}, got {sha256}"
            )

        now = _utc_now_iso()
        ext = _safe_extension(original_filename, mime_type)
        relpath = f"{sha256[:2]}/{sha256}.{ext}"
        target = self._blob_root / relpath

        conn = self._connect()
        try:
            existing = conn.execute(
                "SELECT * FROM ocr_blobs WHERE sha256 = ?", (sha256,)
            ).fetchone()
            if existing is not None:
                existing_path = self._blob_root / str(existing["storage_relpath"])
                if existing_path.exists():
                    actual_sha = _sha256_file(existing_path)
                    if actual_sha != sha256:
                        raise ValueError(
                            f"Stored blob integrity check failed for {sha256}"
                        )
                    conn.execute(
                        "UPDATE ocr_blobs SET last_accessed_at = ? WHERE sha256 = ?",
                        (now, sha256),
                    )
                    conn.commit()
                    return {
                        "sha256": sha256,
                        "mime_type": str(existing["mime_type"]),
                        "size_bytes": int(existing["size_bytes"]),
                        "storage_relpath": str(existing["storage_relpath"]),
                        "original_filename": str(existing["original_filename"]),
                        "created_at": str(existing["created_at"]),
                        "last_accessed_at": now,
                        "deduplicated": True,
                    }
                # Re-materialize missing blob file if DB row existed.
                target = existing_path
                relpath = str(existing["storage_relpath"])

            target.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(prefix=".tmp_", dir=str(target.parent))
            try:
                with os.fdopen(fd, "wb") as fh:
                    fh.write(data)
                os.replace(tmp_name, target)
            except Exception:
                if os.path.exists(tmp_name):
                    os.unlink(tmp_name)
                raise

            actual_sha = _sha256_file(target)
            if actual_sha != sha256:
                target.unlink(missing_ok=True)
                raise ValueError(f"Written blob SHA-256 verification failed for {sha256}")

            conn.execute(
                """
                INSERT INTO ocr_blobs(
                    sha256, mime_type, size_bytes, storage_relpath,
                    original_filename, created_at, last_accessed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(sha256) DO UPDATE SET
                    last_accessed_at = excluded.last_accessed_at
                """,
                (sha256, mime_type, len(data), relpath, original_filename, now, now),
            )
            conn.commit()
            return {
                "sha256": sha256,
                "mime_type": mime_type,
                "size_bytes": len(data),
                "storage_relpath": relpath,
                "original_filename": original_filename,
                "created_at": now,
                "last_accessed_at": now,
                "deduplicated": existing is not None,
            }
        finally:
            conn.close()

    def verify_blob(self, sha256: str) -> Path:
        """Verify that a stored blob exists and its SHA-256 matches ``sha256``."""
        norm = sha256.strip().lower()
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT storage_relpath FROM ocr_blobs WHERE sha256 = ?", (norm,)
            ).fetchone()
        finally:
            conn.close()
        if row is None:
            raise FileNotFoundError(f"OCR blob not found: {norm}")
        blob_path = self._blob_root / str(row["storage_relpath"])
        if not blob_path.exists():
            raise FileNotFoundError(f"OCR blob file missing on disk: {blob_path}")
        actual = _sha256_file(blob_path)
        if actual != norm:
            raise ValueError(f"OCR blob SHA-256 mismatch: expected {norm}, got {actual}")
        return blob_path

    def save_document(self, doc: dict[str, Any]) -> dict[str, Any]:
        """Insert or update an ``ocr_documents`` record."""
        status = str(doc.get("status", "queued"))
        if status not in _VALID_DOC_STATUSES:
            raise ValueError(f"Invalid ocr_documents status: {status!r}")

        now = _utc_now_iso()
        ocr_doc_id = str(doc["ocr_doc_id"])
        blob_sha256 = str(doc["blob_sha256"])
        filename = str(doc.get("filename", ""))
        page_count = int(doc.get("page_count", 0))
        department = str(doc.get("department", ""))
        classification = str(doc.get("classification", "internal"))
        allowed_roles = doc.get("allowed_roles", [])
        allowed_roles_json = (
            allowed_roles
            if isinstance(allowed_roles, str)
            else json.dumps(list(allowed_roles))
        )
        created_by = str(doc.get("created_by", ""))
        created_at = str(doc.get("created_at") or now)
        updated_at = str(doc.get("updated_at") or now)
        truncated = 1 if doc.get("truncated", False) else 0
        error_val = doc.get("error")
        if error_val is None:
            error_json = doc.get("error_json")
        else:
            error_json = (
                error_val if isinstance(error_val, str) else json.dumps(error_val)
            )

        conn = self._connect()
        try:
            conn.execute(
                """
                INSERT INTO ocr_documents(
                    ocr_doc_id, blob_sha256, filename, page_count, status,
                    department, classification, allowed_roles_json, created_by,
                    created_at, updated_at, truncated, error_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(ocr_doc_id) DO UPDATE SET
                    blob_sha256 = excluded.blob_sha256,
                    filename = excluded.filename,
                    page_count = excluded.page_count,
                    status = excluded.status,
                    department = excluded.department,
                    classification = excluded.classification,
                    allowed_roles_json = excluded.allowed_roles_json,
                    updated_at = excluded.updated_at,
                    truncated = excluded.truncated,
                    error_json = excluded.error_json
                """,
                (
                    ocr_doc_id,
                    blob_sha256,
                    filename,
                    page_count,
                    status,
                    department,
                    classification,
                    allowed_roles_json,
                    created_by,
                    created_at,
                    updated_at,
                    truncated,
                    error_json,
                ),
            )
            conn.commit()
        finally:
            conn.close()

        return {
            "ocr_doc_id": ocr_doc_id,
            "blob_sha256": blob_sha256,
            "filename": filename,
            "page_count": page_count,
            "status": status,
            "department": department,
            "classification": classification,
            "allowed_roles": json.loads(allowed_roles_json),
            "created_by": created_by,
            "created_at": created_at,
            "updated_at": updated_at,
            "truncated": bool(truncated),
            "error": json.loads(error_json) if error_json else None,
        }

    def save_page(self, page: dict[str, Any]) -> dict[str, Any]:
        """Insert or update an ``ocr_pages`` record."""
        route_tier = str(page.get("route_tier", "ocr"))
        if route_tier not in _VALID_ROUTE_TIERS:
            raise ValueError(f"Invalid ocr_pages route_tier: {route_tier!r}")
        review_status = str(page.get("review_status", "quarantined"))
        if review_status not in _VALID_REVIEW_STATUSES:
            raise ValueError(f"Invalid ocr_pages review_status: {review_status!r}")

        ocr_doc_id = str(page["ocr_doc_id"])
        page_no = int(page["page_no"])
        engine = str(page.get("engine", ""))
        model_id = str(page.get("model_id", ""))
        quality = float(page.get("quality", 0.0))
        qa_passed = 1 if page.get("qa_passed", False) else 0
        escalated = 1 if page.get("escalated", False) else 0
        retries = int(page.get("retries", 0))
        latency_ms = int(page.get("latency_ms", 0))
        tokens_out = int(page.get("tokens_out", 0))
        text_markdown = str(page.get("text_markdown", ""))
        tags = page.get("tags", [])
        tags_json = tags if isinstance(tags, str) else json.dumps(list(tags))
        tile_refs = page.get("tile_refs", [])
        tile_refs_json = (
            tile_refs if isinstance(tile_refs, str) else json.dumps(list(tile_refs))
        )
        reviewed_by = page.get("reviewed_by")
        reviewed_at = page.get("reviewed_at")

        conn = self._connect()
        try:
            conn.execute(
                """
                INSERT INTO ocr_pages(
                    ocr_doc_id, page_no, route_tier, engine, model_id, quality,
                    qa_passed, escalated, retries, latency_ms, tokens_out,
                    text_markdown, tags_json, tile_refs_json, review_status,
                    reviewed_by, reviewed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(ocr_doc_id, page_no) DO UPDATE SET
                    route_tier = excluded.route_tier,
                    engine = excluded.engine,
                    model_id = excluded.model_id,
                    quality = excluded.quality,
                    qa_passed = excluded.qa_passed,
                    escalated = excluded.escalated,
                    retries = excluded.retries,
                    latency_ms = excluded.latency_ms,
                    tokens_out = excluded.tokens_out,
                    text_markdown = excluded.text_markdown,
                    tags_json = excluded.tags_json,
                    tile_refs_json = excluded.tile_refs_json,
                    review_status = excluded.review_status,
                    reviewed_by = excluded.reviewed_by,
                    reviewed_at = excluded.reviewed_at
                """,
                (
                    ocr_doc_id,
                    page_no,
                    route_tier,
                    engine,
                    model_id,
                    quality,
                    qa_passed,
                    escalated,
                    retries,
                    latency_ms,
                    tokens_out,
                    text_markdown,
                    tags_json,
                    tile_refs_json,
                    review_status,
                    reviewed_by,
                    reviewed_at,
                ),
            )
            conn.commit()
        finally:
            conn.close()

        return {
            "ocr_doc_id": ocr_doc_id,
            "page_no": page_no,
            "route_tier": route_tier,
            "engine": engine,
            "model_id": model_id,
            "quality": quality,
            "qa_passed": bool(qa_passed),
            "escalated": bool(escalated),
            "retries": retries,
            "latency_ms": latency_ms,
            "tokens_out": tokens_out,
            "text_markdown": text_markdown,
            "tags": json.loads(tags_json),
            "tile_refs": json.loads(tile_refs_json),
            "review_status": review_status,
            "reviewed_by": reviewed_by,
            "reviewed_at": reviewed_at,
        }

    @staticmethod
    def _row_to_page(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "ocr_doc_id": str(row["ocr_doc_id"]),
            "page_no": int(row["page_no"]),
            "route_tier": str(row["route_tier"]),
            "engine": str(row["engine"]),
            "model_id": str(row["model_id"]),
            "quality": float(row["quality"]),
            "qa_passed": bool(row["qa_passed"]),
            "escalated": bool(row["escalated"]),
            "retries": int(row["retries"]),
            "latency_ms": int(row["latency_ms"]),
            "tokens_out": int(row["tokens_out"]),
            "text_markdown": str(row["text_markdown"]),
            "tags": json.loads(str(row["tags_json"] or "[]")),
            "tile_refs": json.loads(str(row["tile_refs_json"] or "[]")),
            "review_status": str(row["review_status"]),
            "reviewed_by": row["reviewed_by"],
            "reviewed_at": row["reviewed_at"],
        }

    @staticmethod
    def _row_to_doc(row: sqlite3.Row) -> dict[str, Any]:
        err_raw = row["error_json"]
        return {
            "ocr_doc_id": str(row["ocr_doc_id"]),
            "blob_sha256": str(row["blob_sha256"]),
            "filename": str(row["filename"]),
            "page_count": int(row["page_count"]),
            "status": str(row["status"]),
            "department": str(row["department"]),
            "classification": str(row["classification"]),
            "allowed_roles": json.loads(str(row["allowed_roles_json"] or "[]")),
            "created_by": str(row["created_by"]),
            "created_at": str(row["created_at"]),
            "updated_at": str(row["updated_at"]),
            "truncated": bool(row["truncated"]),
            "error": json.loads(str(err_raw)) if err_raw else None,
        }

    def get_document_with_pages(self, ocr_doc_id: str) -> dict[str, Any] | None:
        """Fetch an OCR document along with all persisted pages ordered by ``page_no``."""
        conn = self._connect()
        try:
            doc_row = conn.execute(
                "SELECT * FROM ocr_documents WHERE ocr_doc_id = ?", (ocr_doc_id,)
            ).fetchone()
            if doc_row is None:
                return None
            page_rows = conn.execute(
                "SELECT * FROM ocr_pages WHERE ocr_doc_id = ? ORDER BY page_no ASC",
                (ocr_doc_id,),
            ).fetchall()
        finally:
            conn.close()

        doc = self._row_to_doc(doc_row)
        doc["pages"] = [self._row_to_page(r) for r in page_rows]
        return doc

    def list_review_queue(
        self,
        department: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        """List quarantined OCR pages awaiting human review."""
        if limit <= 0:
            raise ValueError(f"limit must be positive, got {limit}")
        if offset < 0:
            raise ValueError(f"offset must be non-negative, got {offset}")

        params: list[Any] = []
        dept_clause = ""
        if department:
            dept_clause = "AND d.department = ?"
            params.append(department)
        params.extend([limit, offset])

        conn = self._connect()
        try:
            rows = conn.execute(
                f"""
                SELECT p.*, d.filename, d.department, d.classification, d.blob_sha256
                FROM ocr_pages p
                JOIN ocr_documents d ON d.ocr_doc_id = p.ocr_doc_id
                WHERE p.review_status = 'quarantined' {dept_clause}
                ORDER BY d.updated_at DESC, p.ocr_doc_id ASC, p.page_no ASC
                LIMIT ? OFFSET ?
                """,
                params,
            ).fetchall()
        finally:
            conn.close()

        items: list[dict[str, Any]] = []
        for row in rows:
            item = self._row_to_page(row)
            item["filename"] = str(row["filename"])
            item["department"] = str(row["department"])
            item["classification"] = str(row["classification"])
            item["blob_sha256"] = str(row["blob_sha256"])
            items.append(item)
        return items

    def submit_page_correction(
        self,
        ocr_doc_id: str,
        page_no: int,
        corrected_text: str,
        user_role: str,
        reviewed_by: str = "",
        threshold: float = DEFAULT_QUALITY_THRESHOLD,
        validator: Callable[[str], tuple[float, list[str]]] | None = None,
    ) -> dict[str, Any]:
        """Apply a human correction to a page, enforcing RBAC and re-running QA."""
        role = (user_role or "").strip().lower()
        if role not in _CORRECTION_ALLOWED_ROLES:
            raise PermissionError(
                f"Role {user_role!r} is not permitted to submit OCR page corrections"
            )

        if validator is None:
            from backend.ocr.service import _extract_equipment_tags, estimate_ocr_quality

            quality = estimate_ocr_quality(corrected_text)
            tags = _extract_equipment_tags(corrected_text)
        else:
            quality, tags = validator(corrected_text)

        stripped = corrected_text.strip()
        qa_passed = bool(stripped) and quality >= threshold
        review_status = "approved" if qa_passed else "quarantined"
        now = _utc_now_iso()

        conn = self._connect()
        try:
            existing = conn.execute(
                "SELECT * FROM ocr_pages WHERE ocr_doc_id = ? AND page_no = ?",
                (ocr_doc_id, int(page_no)),
            ).fetchone()
            if existing is None:
                raise KeyError(f"OCR page not found: {ocr_doc_id} p.{page_no}")

            conn.execute(
                """
                UPDATE ocr_pages SET
                    route_tier = 'human',
                    text_markdown = ?,
                    quality = ?,
                    qa_passed = ?,
                    tags_json = ?,
                    review_status = ?,
                    reviewed_by = ?,
                    reviewed_at = ?
                WHERE ocr_doc_id = ? AND page_no = ?
                """,
                (
                    stripped,
                    float(quality),
                    1 if qa_passed else 0,
                    json.dumps(tags),
                    review_status,
                    reviewed_by,
                    now,
                    ocr_doc_id,
                    int(page_no),
                ),
            )

            quarantined_remaining = conn.execute(
                """
                SELECT COUNT(*) FROM ocr_pages
                WHERE ocr_doc_id = ? AND review_status = 'quarantined'
                """,
                (ocr_doc_id,),
            ).fetchone()[0]
            doc_status = "needs_review" if int(quarantined_remaining) > 0 else "completed"
            conn.execute(
                "UPDATE ocr_documents SET status = ?, updated_at = ? WHERE ocr_doc_id = ?",
                (doc_status, now, ocr_doc_id),
            )
            conn.commit()
            updated = conn.execute(
                "SELECT * FROM ocr_pages WHERE ocr_doc_id = ? AND page_no = ?",
                (ocr_doc_id, int(page_no)),
            ).fetchone()
        finally:
            conn.close()

        print(
            json.dumps(
                {
                    "event": "ocr_page_correction",
                    "ocr_doc_id": ocr_doc_id,
                    "page_no": int(page_no),
                    "user_role": role,
                    "reviewed_by": reviewed_by,
                    "review_status": review_status,
                    "quality": quality,
                    "qa_passed": qa_passed,
                }
            ),
            file=sys.stderr,
        )

        assert updated is not None
        result = self._row_to_page(updated)
        result["doc_status"] = doc_status
        result["qa_verified"] = qa_passed
        return result

    def save_job(self, job: dict[str, Any]) -> dict[str, Any]:
        """Insert or update an ``ocr_jobs`` record."""
        now = _utc_now_iso()
        job_id = str(job["job_id"])
        ocr_doc_id = str(job["ocr_doc_id"])
        status = str(job.get("status", "queued"))
        total_pages = int(job.get("total_pages", 0))
        processed_pages = int(job.get("processed_pages", 0))
        quarantined_pages = int(job.get("quarantined_pages", 0))
        failed_pages = int(job.get("failed_pages", 0))
        error_text = job.get("error_text")
        created_at = str(job.get("created_at") or now)
        updated_at = str(job.get("updated_at") or now)

        conn = self._connect()
        try:
            conn.execute(
                """
                INSERT INTO ocr_jobs(
                    job_id, ocr_doc_id, status, total_pages, processed_pages,
                    quarantined_pages, failed_pages, error_text, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(job_id) DO UPDATE SET
                    status = excluded.status,
                    total_pages = excluded.total_pages,
                    processed_pages = excluded.processed_pages,
                    quarantined_pages = excluded.quarantined_pages,
                    failed_pages = excluded.failed_pages,
                    error_text = excluded.error_text,
                    updated_at = excluded.updated_at
                """,
                (
                    job_id,
                    ocr_doc_id,
                    status,
                    total_pages,
                    processed_pages,
                    quarantined_pages,
                    failed_pages,
                    error_text,
                    created_at,
                    updated_at,
                ),
            )
            conn.commit()
        finally:
            conn.close()

        return {
            "job_id": job_id,
            "ocr_doc_id": ocr_doc_id,
            "status": status,
            "total_pages": total_pages,
            "processed_pages": processed_pages,
            "quarantined_pages": quarantined_pages,
            "failed_pages": failed_pages,
            "error_text": error_text,
            "created_at": created_at,
            "updated_at": updated_at,
        }

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        """Fetch an ``ocr_jobs`` row by ``job_id``."""
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT * FROM ocr_jobs WHERE job_id = ?", (job_id,)
            ).fetchone()
        finally:
            conn.close()
        if row is None:
            return None
        return {
            "job_id": str(row["job_id"]),
            "ocr_doc_id": str(row["ocr_doc_id"]),
            "status": str(row["status"]),
            "total_pages": int(row["total_pages"]),
            "processed_pages": int(row["processed_pages"]),
            "quarantined_pages": int(row["quarantined_pages"]),
            "failed_pages": int(row["failed_pages"]),
            "error_text": row["error_text"],
            "created_at": str(row["created_at"]),
            "updated_at": str(row["updated_at"]),
        }

    def mark_document_indexed(self, ocr_doc_id: str) -> dict[str, Any]:
        """Mark an OCR document as ``indexed`` after RAG ingestion completes."""
        now = _utc_now_iso()
        conn = self._connect()
        try:
            cur = conn.execute(
                "UPDATE ocr_documents SET status = 'indexed', updated_at = ? WHERE ocr_doc_id = ?",
                (now, ocr_doc_id),
            )
            if cur.rowcount == 0:
                raise KeyError(f"OCR document not found: {ocr_doc_id}")
            conn.commit()
            row = conn.execute(
                "SELECT * FROM ocr_documents WHERE ocr_doc_id = ?", (ocr_doc_id,)
            ).fetchone()
        finally:
            conn.close()
        assert row is not None
        return self._row_to_doc(row)

    def save_extraction(self, bundle: OcrExtractionBundle) -> str:
        """Persist an ``OcrExtractionBundle`` conforming to ``OcrRepository``."""
        has_quarantined = any(p.review_status == "quarantined" for p in bundle.pages)
        doc_status = "needs_review" if has_quarantined else "completed"
        conn = self._connect()
        try:
            blob_exists = conn.execute(
                "SELECT 1 FROM ocr_blobs WHERE sha256 = ?", (bundle.source_sha256,)
            ).fetchone()
        finally:
            conn.close()
        if blob_exists is None:
            raise ValueError(
                f"Blob {bundle.source_sha256} must be stored via store_blob() before save_extraction()"
            )
        self.save_document(
            {
                "ocr_doc_id": bundle.task_id,
                "blob_sha256": bundle.source_sha256,
                "filename": Path(bundle.artifact_path).name if bundle.artifact_path else bundle.task_id,
                "page_count": bundle.page_count,
                "status": doc_status,
                "truncated": bundle.truncated,
            }
        )
        for page in bundle.pages:
            self.save_page(
                {
                    "ocr_doc_id": bundle.task_id,
                    "page_no": page.page_no,
                    "route_tier": page.route_tier,
                    "engine": page.engine,
                    "model_id": page.model_id,
                    "quality": page.avg_confidence,
                    "qa_passed": page.qa_passed,
                    "escalated": page.escalated or page.used_vlm,
                    "retries": page.retries,
                    "latency_ms": page.latency_ms,
                    "tokens_out": page.tokens_out,
                    "text_markdown": page.text_markdown,
                    "tags": page.extracted_tags,
                    "tile_refs": page.tile_refs,
                    "review_status": page.review_status,
                    "reviewed_by": page.reviewed_by,
                    "reviewed_at": page.reviewed_at,
                }
            )
        return str(self._db_path)

    def get_extraction(self, task_id: str, source_sha256: str) -> OcrExtractionBundle | None:
        """Fetch a persisted ``OcrExtractionBundle`` matching ``task_id`` and ``source_sha256``."""
        doc = self.get_document_with_pages(task_id)
        if doc is None or doc["blob_sha256"] != source_sha256:
            return None
        pages = [
            OcrPageResult(
                page_no=int(p["page_no"]),
                text_markdown=str(p["text_markdown"]),
                avg_confidence=float(p["quality"]),
                used_vlm=bool(p["escalated"]),
                extracted_tags=list(p["tags"]),
                tile_refs=list(p["tile_refs"]),
                route_tier=str(p["route_tier"]),
                engine=str(p["engine"]),
                model_id=str(p["model_id"]),
                qa_passed=bool(p["qa_passed"]),
                escalated=bool(p["escalated"]),
                retries=int(p["retries"]),
                latency_ms=int(p["latency_ms"]),
                tokens_out=int(p["tokens_out"]),
                review_status=str(p["review_status"]),
                reviewed_by=p["reviewed_by"],
                reviewed_at=p["reviewed_at"],
            )
            for p in doc["pages"]
        ]
        return OcrExtractionBundle(
            task_id=task_id,
            source_sha256=source_sha256,
            page_count=len(pages),
            pages=pages,
            artifact_path=str(self._db_path),
            truncated=bool(doc["truncated"]),
            total_pages=int(doc["page_count"]),
        )
