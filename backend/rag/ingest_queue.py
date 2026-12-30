"""Pure-stdlib bulk folder ingestion queue with OCR fallback and dedup ledger.

Zero third-party packages, zero network calls — safe for air-gapped deployments.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import sys
import time
import uuid
from pathlib import Path
from typing import Any

from backend.rag.extractors import extract_text_from_bytes
from backend.rag.store import (
    create_ingest_job,
    fetch_local_embeddings_batch,
    get_ingest_job,
    list_ingest_jobs,
    normalize_role,
    resolve_embedding_config,
    update_ingest_job,
    upsert_document,
)
from backend.shared.ocr_constants import MAX_INDEXED_TEXT_CHARS, MAX_UPLOAD_BYTES

SUPPORTED_EXTENSIONS: frozenset[str] = frozenset(
    {
        ".pdf",
        ".docx",
        ".xlsx",
        ".xlsm",
        ".md",
        ".txt",
        ".csv",
        ".json",
        ".log",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".heic",
    }
)

IMAGE_EXTENSIONS: frozenset[str] = frozenset({".png", ".jpg", ".jpeg", ".webp", ".heic"})

SKIP_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        ".shadow_git",
        "node_modules",
        "__pycache__",
        ".venv",
        "venv",
        "target",
        "dist",
        ".next",
    }
)

MAX_FILE_BYTES = MAX_UPLOAD_BYTES
MAX_ERRORS = 100
MIN_PDF_TEXT_CHARS = 50
_SLUG_CLEAN_RE = re.compile(r"[^a-z0-9]+")


def _build_document_id(rel_path: str) -> str:
    """Build a collision-free deterministic document ID from a normalized relative path."""
    norm = rel_path.replace("\\", "/").strip("/")
    stem_slug = _SLUG_CLEAN_RE.sub("-", norm.lower()).strip("-")
    if len(stem_slug) > 48:
        stem_slug = stem_slug[:48].rstrip("-")
    digest = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:10]
    return f"{stem_slug}-{digest}" if stem_slug else f"doc-{digest}"


def _is_within_root(path: Path, root: Path) -> bool:
    """Return True when ``path`` resolves inside ``root`` (blocks symlink escapes)."""
    try:
        resolved = path.resolve(strict=False)
        resolved.relative_to(root)
        return True
    except (OSError, ValueError):
        return False


def _discover_files(root: Path, *, recursive: bool, max_files: int) -> list[tuple[str, Path]]:
    """Discover eligible files under ``root`` sorted deterministically by relative path."""
    if max_files <= 0:
        raise ValueError(f"max_files must be positive, got {max_files}")

    discovered: list[tuple[str, Path]] = []

    if recursive:
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            # Prune skipped/hidden directories and sort in-place for deterministic traversal.
            dirnames[:] = sorted(
                d for d in dirnames if d not in SKIP_DIRS and not (Path(dirpath) / d).is_symlink()
            )
            base_dir = Path(dirpath)
            for name in sorted(filenames):
                candidate = base_dir / name
                if candidate.suffix.lower() not in SUPPORTED_EXTENSIONS:
                    continue
                if candidate.is_symlink() and not _is_within_root(candidate, root):
                    continue
                if not _is_within_root(candidate, root):
                    continue
                if not candidate.is_file():
                    continue
                rel = candidate.relative_to(root).as_posix()
                discovered.append((rel, candidate))
    else:
        for candidate in sorted(root.iterdir(), key=lambda p: p.name):
            if candidate.is_dir():
                continue
            if candidate.suffix.lower() not in SUPPORTED_EXTENSIONS:
                continue
            if candidate.is_symlink() and not _is_within_root(candidate, root):
                continue
            if not _is_within_root(candidate, root):
                continue
            if not candidate.is_file():
                continue
            rel = candidate.relative_to(root).as_posix()
            discovered.append((rel, candidate))

    discovered.sort(key=lambda pair: pair[0])
    return discovered[:max_files]


def _split_pages(text: str) -> list[tuple[int, str]]:
    """Split extracted text on form-feed markers into ``(page_no, page_text)`` pairs."""
    if "\f" not in text:
        stripped = text.strip()
        return [(1, stripped)] if stripped else []

    pages: list[tuple[int, str]] = []
    for idx, part in enumerate(text.split("\f"), start=1):
        cleaned = part.strip()
        if cleaned:
            pages.append((idx, cleaned))
    return pages


def _extract_via_ocr_with_meta(
    file_path: Path, raw_bytes: bytes, ext: str
) -> tuple[list[tuple[int, str]], dict[str, Any]]:
    """Run local OCR fallback via ``backend.ocr.service.dispatch_ocr_action`` (all pages)."""
    from backend.ocr.service import dispatch_ocr_action

    if ext == ".pdf":
        ocr_result = dispatch_ocr_action(
            "inspect_pdf",
            {"file_path": str(file_path), "max_pages": 0},
        )
        ocr_meta = {
            "truncated": bool(ocr_result.get("truncated", False)),
            "total_pages": ocr_result.get("total_pages"),
        }
        pages_raw = ocr_result.get("pages")
        if isinstance(pages_raw, list) and pages_raw:
            out: list[tuple[int, str]] = []
            for idx, page in enumerate(pages_raw, start=1):
                if not isinstance(page, dict):
                    continue
                page_no = int(page.get("page_no", idx))
                page_text = str(page.get("text", "")).strip()
                if page_text:
                    out.append((page_no, page_text))
            if out:
                return out, ocr_meta
        fallback_text = str(ocr_result.get("text", "")).strip()
        return ([(1, fallback_text)] if fallback_text else []), ocr_meta

    image_b64 = base64.b64encode(raw_bytes).decode("ascii")
    ocr_result = dispatch_ocr_action("extract_document", {"image_b64": image_b64})
    text = str(ocr_result.get("text", "")).strip()
    ocr_meta = {
        "truncated": bool(ocr_result.get("truncated", False)),
        "total_pages": 1,
    }
    return ([(1, text)] if text else []), ocr_meta


def _extract_via_ocr(file_path: Path, raw_bytes: bytes, ext: str) -> list[tuple[int, str]]:
    """Run local OCR fallback via ``backend.ocr.service.dispatch_ocr_action``."""
    pages, _ = _extract_via_ocr_with_meta(file_path, raw_bytes, ext)
    return pages


def classify_ingest_error(message: str) -> tuple[str, str, str]:
    """Classify an ingest error message into ``(reason, reason_label, hint)``."""
    lower = str(message or "").lower()
    if "exceeds limit of" in lower or "too large" in lower:
        return (
            "file_too_large",
            "File Too Large",
            "Exceeds the 50 MB per-file limit. Split or compress the file before re-ingesting.",
        )
    if (
        "password-protected" in lower
        or "requires a password" in lower
        or "without a password" in lower
    ):
        return (
            "encrypted_pdf",
            "Password-Protected PDF",
            "Remove the PDF open password and re-ingest.",
        )
    if "not a valid pdf" in lower or "missing %pdf" in lower:
        return (
            "invalid_pdf",
            "Invalid PDF Header",
            "File does not contain a valid %PDF header in its first 1024 bytes or is corrupted.",
        )
    if "ocr fallback disabled" in lower:
        return (
            "ocr_disabled",
            "OCR Disabled",
            "Enable the OCR fallback checkbox and re-ingest to extract text from images.",
        )
    if (
        "ocr extraction unavailable" in lower
        or "ocr failed" in lower
        or "ocr returned no text" in lower
    ):
        return (
            "ocr_failed",
            "OCR Failed",
            "Check that local Ollama (glm-ocr:q8_0) is running, "
            "or process this file in OCR Studio.",
        )
    if "no selectable text" in lower or "no readable text" in lower:
        return (
            "scanned_or_no_text",
            "Scanned / No Text Layer",
            "Enable OCR fallback and re-ingest, or extract pages in OCR Studio.",
        )
    if "not supported offline" in lower or "unsupported" in lower:
        return (
            "unsupported_format",
            "Unsupported Format",
            "Convert the file to .pdf, .docx, .xlsx, .md, or .txt and re-ingest.",
        )
    if "symlink target escapes" in lower:
        return (
            "symlink_escape",
            "Outside Root Folder",
            "Copy the file directly inside the selected folder and re-ingest.",
        )
    return (
        "extraction_error",
        "Extraction Error",
        "Inspect the file locally to confirm it opens cleanly, then retry.",
    )


def _record_error(errors: list[dict[str, str]], rel_path: str, message: str) -> None:
    if len(errors) < MAX_ERRORS:
        msg = str(message)
        reason, label, hint = classify_ingest_error(msg)
        errors.append(
            {
                "file": rel_path,
                "error": msg[:500],
                "reason": reason,
                "reason_label": label,
                "hint": hint,
            }
        )


def _serialize_errors(errors: list[dict[str, str]]) -> list[str]:
    return [json.dumps(item, ensure_ascii=True) for item in errors]


def _decode_job_errors(job: dict[str, Any] | None) -> dict[str, Any] | None:
    if job is None:
        return None
    out = dict(job)
    decoded: list[Any] = []
    counts: dict[str, dict[str, Any]] = {}
    for item in out.get("errors", []):
        entry: Any = item
        if isinstance(item, str):
            try:
                parsed = json.loads(item)
                if isinstance(parsed, dict) and "file" in parsed and "error" in parsed:
                    entry = parsed
            except ValueError:
                entry = item
        elif not isinstance(item, dict):
            entry = str(item)

        if isinstance(entry, dict):
            enriched = dict(entry)
            if (
                not enriched.get("reason")
                or not enriched.get("reason_label")
                or not enriched.get("hint")
            ):
                reason, label, hint = classify_ingest_error(str(enriched.get("error", "")))
                enriched.setdefault("reason", reason)
                enriched.setdefault("reason_label", label)
                enriched.setdefault("hint", hint)
            reason_key = str(enriched["reason"])
            bucket = counts.get(reason_key)
            if bucket is None:
                counts[reason_key] = {
                    "reason": reason_key,
                    "label": str(enriched["reason_label"]),
                    "count": 1,
                    "hint": str(enriched["hint"]),
                }
            else:
                bucket["count"] += 1
            decoded.append(enriched)
        else:
            decoded.append(entry)

    out["errors"] = decoded
    out["error_breakdown"] = sorted(
        counts.values(),
        key=lambda item: (-item["count"], item["reason"]),
    )
    return out


def ingest_folder(
    folder_path: str | Path,
    *,
    department: str = "general",
    classification: str = "internal",
    allowed_roles: list[str] | None = None,
    doc_type: str = "sop",
    recursive: bool = True,
    embed: bool = True,
    ocr_fallback: bool = True,
    max_files: int = 500,
    user_role: str = "admin",
    profile_embed_model: str | None = None,
    profile_embed_base_url: str | None = None,
    profile_embed_api: str | None = None,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Scan a local folder, extract/OCR pages, chunk, embed, and upsert into the RAG store."""
    if normalize_role(user_role) == "reviewer":
        raise PermissionError("reviewer role cannot ingest documents")

    if folder_path is None or not str(folder_path).strip():
        raise ValueError("folder_path must be a valid directory path")

    raw_path = Path(folder_path)
    if not raw_path.exists():
        raise ValueError(f"Folder does not exist: {folder_path}")
    if not raw_path.is_dir():
        raise ValueError(f"Path is not a directory: {folder_path}")

    root = raw_path.resolve()
    files = _discover_files(root, recursive=recursive, max_files=max_files)
    total_files = len(files)
    embed_model, embed_base_url, embed_api = resolve_embedding_config(
        {
            "profile_embed_model": profile_embed_model,
            "profile_embed_base_url": profile_embed_base_url,
            "profile_embed_api": profile_embed_api,
        }
    )

    job_id = f"job-{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}"
    create_ingest_job(
        job_id,
        str(root),
        total_files=total_files,
        department=department,
        classification=classification,
        status="running",
        db_path=db_path,
    )

    from backend.rag.service import chunk_document

    processed_files = 0
    indexed_files = 0
    skipped_files = 0
    failed_files = 0
    truncated_files = 0
    errors: list[dict[str, str]] = []
    warnings: list[str] = []
    update_every = 1 if total_files <= 10 else 5

    for idx, (rel_path, file_path) in enumerate(files, start=1):
        try:
            if not _is_within_root(file_path, root):
                raise ValueError("Symlink target escapes root folder")

            size_bytes = file_path.stat().st_size
            if size_bytes > MAX_FILE_BYTES:
                raise ValueError(
                    f"File size {size_bytes} bytes exceeds limit of {MAX_FILE_BYTES} bytes"
                )

            raw_bytes = file_path.read_bytes()
            blob_sha256 = hashlib.sha256(raw_bytes).hexdigest()
            ext = file_path.suffix.lower()
            pages: list[tuple[int, str]] = []
            ocr_truncated = False
            extract_error: Exception | None = None

            if ext in IMAGE_EXTENSIONS:
                if not ocr_fallback:
                    raise ValueError(f"OCR fallback disabled for image file '{rel_path}'")
                try:
                    pages, ocr_meta = _extract_via_ocr_with_meta(file_path, raw_bytes, ext)
                    ocr_truncated = bool(ocr_meta.get("truncated", False))
                except Exception as exc:
                    raise RuntimeError(f"OCR extraction unavailable/failed: {exc}") from exc
                if not pages:
                    raise ValueError(f"OCR returned no text for image '{rel_path}'")
            else:
                extracted_text = ""
                try:
                    extracted_text, _ = extract_text_from_bytes(file_path.name, raw_bytes)
                except Exception as exc:
                    extract_error = exc

                if (
                    ext == ".pdf"
                    and extract_error is not None
                    and "password-protected" in str(extract_error).lower()
                ):
                    raise extract_error

                if ext == ".pdf" and (extract_error is not None or len(extracted_text.strip()) < MIN_PDF_TEXT_CHARS):
                    if ocr_fallback:
                        try:
                            pages, ocr_meta = _extract_via_ocr_with_meta(file_path, raw_bytes, ext)
                            ocr_truncated = bool(ocr_meta.get("truncated", False))
                        except Exception as ocr_exc:
                            msg = f"PDF text extraction insufficient and OCR failed: {ocr_exc}"
                            raise RuntimeError(msg) from ocr_exc
                    elif extract_error is not None:
                        raise extract_error
                    else:
                        pages = _split_pages(extracted_text)
                elif extract_error is not None:
                    raise extract_error
                else:
                    pages = _split_pages(extracted_text)

                if not pages:
                    raise ValueError(f"No readable text extracted from '{rel_path}'")

            doc_id = _build_document_id(rel_path)
            combined_parts: list[str] = []
            total_chars = 0
            text_truncated = False
            all_chunks: list[dict[str, Any]] = []

            for page_no, page_text in pages:
                remaining = MAX_INDEXED_TEXT_CHARS - total_chars
                if remaining <= 0:
                    text_truncated = True
                    break
                if len(page_text) > remaining:
                    text_truncated = True
                bounded_text = page_text[:remaining]
                total_chars += len(bounded_text)
                combined_parts.append(bounded_text)
                page_chunks = chunk_document(
                    bounded_text,
                    doc_id,
                    page_no=page_no,
                    max_chars=900,
                    filename=file_path.name,
                )
                all_chunks.extend(page_chunks)

            if ocr_truncated or text_truncated:
                truncated_files += 1
                reason_bits: list[str] = []
                if ocr_truncated:
                    reason_bits.append("OCR page limit reached")
                if text_truncated:
                    reason_bits.append(f"text exceeded {MAX_INDEXED_TEXT_CHARS} chars")
                warn_msg = f"Truncated '{rel_path}': {', '.join(reason_bits)}"
                warnings.append(warn_msg)
                sys.stderr.write(f"[rag.ingest_queue] {warn_msg}\n")

            combined_text = "\f".join(combined_parts)
            embeddings = (
                fetch_local_embeddings_batch(
                    [str(c.get("content", "")) for c in all_chunks],
                    base_url=embed_base_url,
                    model_id=embed_model,
                    embed_api=embed_api,
                )
                if embed and all_chunks
                else None
            )

            meta = upsert_document(
                doc_id,
                file_path.name,
                combined_text,
                all_chunks,
                embed=embed,
                embeddings=embeddings,
                embedding_model=embed_model,
                embed_base_url=embed_base_url,
                embed_api=embed_api,
                blob_sha256=blob_sha256,
                doc_type=doc_type,
                department=department,
                classification=classification,
                allowed_roles=allowed_roles,
                source_path=str(file_path),
                skip_if_unchanged=True,
                db_path=db_path,
            )
            if meta.get("skipped"):
                skipped_files += 1
            else:
                indexed_files += 1
        except Exception as exc:
            failed_files += 1
            _record_error(errors, rel_path, str(exc))
        finally:
            processed_files += 1
            if idx % update_every == 0 or idx == total_files:
                update_ingest_job(
                    job_id,
                    status="running",
                    processed_files=processed_files,
                    indexed_files=indexed_files,
                    skipped_files=skipped_files,
                    failed_files=failed_files,
                    errors=_serialize_errors(errors),
                    db_path=db_path,
                )

    final_status = "failed" if total_files > 0 and failed_files == total_files else "completed"
    update_ingest_job(
        job_id,
        status=final_status,
        total_files=total_files,
        processed_files=processed_files,
        indexed_files=indexed_files,
        skipped_files=skipped_files,
        failed_files=failed_files,
        errors=_serialize_errors(errors),
        db_path=db_path,
    )

    job = _decode_job_errors(get_ingest_job(job_id, db_path=db_path)) or {}
    summary = {
        "job_id": job_id,
        "status": final_status,
        "total_files": total_files,
        "processed_files": processed_files,
        "indexed_files": indexed_files,
        "skipped_files": skipped_files,
        "failed_files": failed_files,
        "truncated_files": truncated_files,
        "error_count": len(errors),
        "warning_count": len(warnings),
    }
    return {
        **job,
        "truncated": truncated_files > 0,
        "truncated_files": truncated_files,
        "warnings": warnings,
        "summary": summary,
    }


def list_jobs(limit: int = 25, db_path: str | Path | None = None) -> dict[str, Any]:
    """List recent ingest jobs with decoded error entries."""
    jobs = [_decode_job_errors(j) for j in list_ingest_jobs(limit=limit, db_path=db_path)]
    clean_jobs = [j for j in jobs if j is not None]
    return {"jobs": clean_jobs, "count": len(clean_jobs)}


def get_job(job_id: str, db_path: str | Path | None = None) -> dict[str, Any]:
    """Fetch a single ingest job with decoded error entries."""
    job = _decode_job_errors(get_ingest_job(job_id, db_path=db_path))
    return {"job": job, "found": job is not None}
