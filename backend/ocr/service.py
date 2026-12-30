"""Offline OCR, P&ID overlapping tiling, and VLM fallback orchestration."""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from dataclasses import asdict
from pathlib import Path
from typing import Any

from backend.ocr.repository import OcrRepository, SqliteOcrRepository
from backend.ocr.schemas import (
    OcrExtractionBundle,
    OcrInspectRequest,
    OcrPageResult,
    PidTileSpec,
)
from backend.ocr.tiler import TagDetection, compute_overlapping_tiles, deduplicate_tags
from backend.shared.ocr_constants import (
    DEFAULT_MAX_TILES,
    DEFAULT_OCR_DPI,
    DEFAULT_QUALITY_THRESHOLD,
    EQUIPMENT_TAG_PATTERN as _TAG_RE,
    MAX_UPLOAD_BYTES,
)
from backend.shared.utils import is_allowed_local_url

_MAGIC_SIGNATURES: tuple[tuple[bytes, str, frozenset[str]], ...] = (
    (b"%PDF-", "application/pdf", frozenset({".pdf"})),
    (b"\x89PNG\r\n\x1a\n", "image/png", frozenset({".png"})),
    (b"\xff\xd8\xff", "image/jpeg", frozenset({".jpg", ".jpeg"})),
    (b"II*\x00", "image/tiff", frozenset({".tif", ".tiff"})),
    (b"MM\x00*", "image/tiff", frozenset({".tif", ".tiff"})),
)

_HEIC_BRANDS: frozenset[bytes] = frozenset(
    {
        b"heic",
        b"heix",
        b"hevc",
        b"hevx",
        b"heim",
        b"heis",
        b"hevm",
        b"hevs",
        b"mif1",
        b"msf1",
    }
)

_DEFAULT_OCR_MODEL = "glm-ocr:q8_0"
_DEFAULT_VLM_MODEL = "qwen3.5:9b"
_RETRY_BASE_BACKOFF_S = 0.05


def _extract_equipment_tags(text: str) -> list[str]:
    """Extract sorted unique equipment/instrument tags from OCR text."""
    return sorted(set(_TAG_RE.findall(text)))


def _is_heic_bytes(raw_bytes: bytes) -> bool:
    """Return True when raw bytes carry an ISO BMFF HEIC/HEIF ``ftyp`` header."""
    return (
        len(raw_bytes) >= 12
        and raw_bytes[4:8] == b"ftyp"
        and raw_bytes[8:12] in _HEIC_BRANDS
    )


def _is_webp_bytes(raw_bytes: bytes) -> bool:
    """Return True when raw bytes carry a ``RIFF....WEBP`` container header."""
    return len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP"


def convert_heic_to_png_bytes(raw_bytes: bytes) -> bytes:
    """Convert HEIC/HEIF bytes to PNG using available local CLI converters.

    Tries ``/usr/bin/sips`` (macOS), then ``magick`` (ImageMagick), then
    ``heif-convert`` (libheif). Non-HEIC inputs are returned unchanged.

    Raises:
        RuntimeError: If the input is HEIC/HEIF and no local converter succeeds.
    """
    if not _is_heic_bytes(raw_bytes):
        return raw_bytes

    sips_path = "/usr/bin/sips" if Path("/usr/bin/sips").exists() else shutil.which("sips")
    magick_path = shutil.which("magick")
    heif_convert_path = shutil.which("heif-convert")

    converters: list[tuple[str, list[str]]] = []
    with tempfile.TemporaryDirectory() as td:
        in_p = Path(td) / "input.heic"
        out_p = Path(td) / "output.png"
        in_p.write_bytes(raw_bytes)

        if sips_path:
            converters.append(
                (sips_path, [sips_path, "-s", "format", "png", str(in_p), "--out", str(out_p)])
            )
        if magick_path:
            converters.append((magick_path, [magick_path, str(in_p), str(out_p)]))
        if heif_convert_path:
            converters.append((heif_convert_path, [heif_convert_path, str(in_p), str(out_p)]))

        if not converters:
            raise RuntimeError(
                "HEIC/HEIF conversion requires /usr/bin/sips, magick, or heif-convert"
            )

        errors: list[str] = []
        for tool_name, cmd in converters:
            try:
                subprocess.run(
                    cmd,
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                if out_p.exists() and out_p.stat().st_size > 0:
                    return out_p.read_bytes()
                errors.append(f"{tool_name}: produced empty output")
            except (OSError, subprocess.SubprocessError) as exc:
                errors.append(f"{tool_name}: {exc}")

    raise RuntimeError(f"Failed to convert HEIC/HEIF to PNG: {'; '.join(errors)}")


def estimate_ocr_quality(text: str) -> float:
    """Return a deterministic OCR quality score in ``[0.0, 1.0]``.

    Penalizes empty text, Unicode replacement characters, non-printable control
    characters, and excessive garbled/symbol-only noise.
    """
    stripped = text.strip()
    if not stripped:
        return 0.0

    total = len(stripped)
    replacement_count = stripped.count("\ufffd")
    control_count = sum(
        1 for ch in stripped if not ch.isprintable() and ch not in {"\n", "\r", "\t"}
    )
    alnum_count = sum(1 for ch in stripped if ch.isalnum())
    word_count = len(re.findall(r"[A-Za-z0-9]{2,}", stripped))
    # Count characters that are neither normal ASCII/whitespace nor alphanumeric.
    symbol_noise_count = sum(
        1
        for ch in stripped
        if not ch.isalnum()
        and not ch.isspace()
        and ch not in ".,;:!?()[]{}'\"-/\\|@#%&*+=$<>"
    )

    replacement_ratio = replacement_count / total
    control_ratio = control_count / total
    noise_ratio = symbol_noise_count / total
    alnum_ratio = alnum_count / total

    score = 1.0
    score -= min(1.0, replacement_ratio * 4.0)
    score -= min(1.0, control_ratio * 5.0)
    score -= min(0.8, noise_ratio * 2.0)

    if alnum_ratio < 0.25:
        score -= (0.25 - alnum_ratio) * 2.0
    if word_count == 0 and total >= 4:
        score -= 0.4

    return round(max(0.0, min(1.0, score)), 4)


def call_local_ollama_vision(
    image_b64: str,
    prompt: str,
    model_id: str,
    base_url: str | None = None,
    timeout_s: int = 180,
) -> dict[str, Any]:
    """Call a loopback/internal Ollama vision model via ``/api/generate``."""
    resolved_url = (
        base_url if base_url is not None else os.getenv("LC_OLLAMA_BASE_URL", "http://127.0.0.1:11434")
    ).rstrip("/")
    if not is_allowed_local_url(resolved_url):
        raise ValueError(f"Blocked non-loopback Ollama URL: {resolved_url}")

    payload = json.dumps(
        {
            "model": model_id,
            "prompt": prompt,
            "images": [image_b64],
            "stream": False,
            "options": {"num_predict": 2048, "temperature": 0.0},
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        f"{resolved_url}/api/generate",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:  # noqa: S310
        return json.loads(resp.read().decode("utf-8"))


def _call_vision_with_retry(
    image_b64: str,
    prompt: str,
    model_id: str,
    base_url: str | None = None,
    timeout_s: int = 180,
    max_retries: int = 2,
) -> tuple[dict[str, Any], int]:
    """Invoke ``call_local_ollama_vision`` with short exponential backoff on transient errors."""
    if max_retries < 0:
        raise ValueError(f"max_retries must be non-negative, got {max_retries}")

    retries = 0
    for attempt in range(max_retries + 1):
        try:
            data = call_local_ollama_vision(
                image_b64=image_b64,
                prompt=prompt,
                model_id=model_id,
                base_url=base_url,
                timeout_s=timeout_s,
            )
            return data, retries
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            if attempt >= max_retries:
                raise
            retries += 1
            delay = _RETRY_BASE_BACKOFF_S * (2**attempt)
            print(
                f"ocr: transient error calling {model_id} (attempt {attempt + 1}/{max_retries + 1}): {exc}; retrying in {delay:.2f}s",
                file=sys.stderr,
            )
            time.sleep(delay)

    raise RuntimeError("Unreachable retry loop exit")


def validate_upload_header(
    data: bytes,
    filename: str,
    max_bytes: int = MAX_UPLOAD_BYTES,
) -> str:
    """Validate uploaded file bytes against supported magic-byte signatures.

    Supports PDF, PNG, JPEG, TIFF, HEIC/HEIF, and WebP headers. Rejects empty
    payloads, oversized payloads, unknown signatures, and extension mismatches.

    Returns:
        Detected MIME type string.

    Raises:
        ValueError: If validation fails.
    """
    if not data:
        raise ValueError("Uploaded file is empty")
    if len(data) > max_bytes:
        raise ValueError(
            f"Uploaded file size {len(data)} bytes exceeds limit of {max_bytes} bytes"
        )

    detected_mime: str | None = None
    allowed_exts: frozenset[str] = frozenset()
    for magic, mime, exts in _MAGIC_SIGNATURES:
        matched = (
            data.find(magic, 0, 1024) >= 0
            if magic == b"%PDF-"
            else data.startswith(magic)
        )
        if matched:
            detected_mime = mime
            allowed_exts = exts
            break

    if detected_mime is None and _is_heic_bytes(data):
        detected_mime = "image/heic"
        allowed_exts = frozenset({".heic", ".heif"})
    elif detected_mime is None and _is_webp_bytes(data):
        detected_mime = "image/webp"
        allowed_exts = frozenset({".webp"})

    if detected_mime is None:
        raise ValueError(f"Unsupported or unrecognized file header for '{filename}'")

    ext = Path(filename).suffix.lower()
    if ext and ext not in allowed_exts:
        raise ValueError(
            f"Extension '{ext}' does not match detected content type '{detected_mime}'"
        )

    return detected_mime


def should_escalate_to_vlm(
    avg_confidence: float,
    is_handwritten: bool = False,
    has_complex_table: bool = False,
    threshold: float = DEFAULT_QUALITY_THRESHOLD,
) -> bool:
    """Return True when a page should be routed to the local Vision-Language Model."""
    return is_handwritten or has_complex_table or avg_confidence < threshold


def _extract_image_with_escalation(
    image_b64: str,
    task: str = "Text Recognition:",
    model_id: str = _DEFAULT_OCR_MODEL,
    vlm_model: str = _DEFAULT_VLM_MODEL,
    auto_escalate: bool = True,
    is_handwritten: bool = False,
    has_complex_table: bool = False,
    threshold: float = DEFAULT_QUALITY_THRESHOLD,
    base_url: str | None = None,
    timeout_s: int = 180,
    profile_ocr_model: str | None = None,
    profile_vlm_model: str | None = None,
    max_retries: int = 2,
    filename: str = "",
) -> dict[str, Any]:
    """Run local OCR model on an image with retries, keep-best VLM escalation, and QA gate."""
    start_t = time.monotonic()
    raw_bytes = base64.b64decode(image_b64)
    validate_upload_header(raw_bytes, filename=filename)

    converted_bytes = convert_heic_to_png_bytes(raw_bytes)
    if converted_bytes is not raw_bytes:
        image_b64 = base64.b64encode(converted_bytes).decode("ascii")

    eff_ocr_model = (profile_ocr_model or "").strip() or model_id
    eff_vlm_model = (profile_vlm_model or "").strip() or vlm_model

    data, total_retries = _call_vision_with_retry(
        image_b64=image_b64,
        prompt=task,
        model_id=eff_ocr_model,
        base_url=base_url,
        timeout_s=timeout_s,
        max_retries=max_retries,
    )
    ocr_text = str(data.get("response", "")).strip()
    tokens_out = int(data.get("eval_count", 0) or 0)
    ocr_quality = estimate_ocr_quality(ocr_text)

    text = ocr_text
    quality = ocr_quality
    used_model = eff_ocr_model
    engine = "glm-ocr"
    route_tier = "ocr"
    escalated = False

    if auto_escalate and should_escalate_to_vlm(
        avg_confidence=ocr_quality,
        is_handwritten=is_handwritten,
        has_complex_table=has_complex_table,
        threshold=threshold,
    ):
        escalated = True
        try:
            vlm_data, vlm_retries = _call_vision_with_retry(
                image_b64=image_b64,
                prompt=task,
                model_id=eff_vlm_model,
                base_url=base_url,
                timeout_s=timeout_s,
                max_retries=max_retries,
            )
            total_retries += vlm_retries
            vlm_text = str(vlm_data.get("response", "")).strip()
            tokens_out += int(vlm_data.get("eval_count", 0) or 0)
            vlm_quality = estimate_ocr_quality(vlm_text)

            # Keep-best comparison: never let a lower-scoring VLM overwrite better cheap OCR.
            if vlm_quality > ocr_quality:
                text = vlm_text
                quality = vlm_quality
                used_model = eff_vlm_model
                engine = "vlm-escalated"
                route_tier = "vlm"
            else:
                print(
                    f"ocr: keeping cheap OCR output ({eff_ocr_model} quality={ocr_quality}) over VLM ({eff_vlm_model} quality={vlm_quality})",
                    file=sys.stderr,
                )
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            print(
                f"ocr: VLM escalation failed ({eff_vlm_model}): {exc}; retaining cheap OCR output",
                file=sys.stderr,
            )

    latency_ms = int((time.monotonic() - start_t) * 1000)
    qa_verified = bool(text.strip()) and quality >= threshold
    review_status = "auto_pass" if qa_verified else "quarantined"
    tags = _extract_equipment_tags(text)

    return {
        "model": used_model,
        "engine": engine,
        "route_tier": route_tier,
        "quality": quality,
        "qa_passed": qa_verified,
        "qa_verified": qa_verified,
        "review_status": review_status,
        "escalated": escalated,
        "retries": total_retries,
        "latency_ms": latency_ms,
        "task": task,
        "text": text,
        "tags": tags,
        "tag_count": len(tags),
        "tokens_out": tokens_out,
    }


def _extract_native_pdf_text(pdf_path: Path) -> list[str] | None:
    """Attempt native selectable text extraction using PyMuPDF, pypdf, or pdftotext."""
    if importlib.util.find_spec("fitz") is not None:
        try:
            import fitz  # type: ignore[import-not-found]

            doc = fitz.open(str(pdf_path))
            try:
                return [str(page.get_text("text") or "") for page in doc]
            finally:
                doc.close()
        except Exception as exc:  # noqa: BLE001
            print(f"ocr: fitz native text extraction failed: {exc}", file=sys.stderr)

    if importlib.util.find_spec("pypdf") is not None:
        try:
            import pypdf  # type: ignore[import-not-found]

            reader = pypdf.PdfReader(str(pdf_path))
            return [str(page.extract_text() or "") for page in reader.pages]
        except Exception as exc:  # noqa: BLE001
            print(f"ocr: pypdf native text extraction failed: {exc}", file=sys.stderr)

    pdftotext_path = shutil.which("pdftotext")
    if pdftotext_path:
        try:
            proc = subprocess.run(
                [pdftotext_path, "-layout", str(pdf_path), "-"],
                capture_output=True,
                text=True,
                check=False,
            )
            if proc.returncode == 0:
                raw_pages = proc.stdout.split("\f")
                if raw_pages and raw_pages[-1] == "":
                    raw_pages.pop()
                if raw_pages:
                    return raw_pages
        except (OSError, subprocess.SubprocessError) as exc:
            print(f"ocr: pdftotext extraction failed: {exc}", file=sys.stderr)

    return None


def _count_pdf_pages_via_pdfinfo(pdf_path: Path) -> int | None:
    """Return total PDF page count via poppler ``pdfinfo`` if available."""
    pdfinfo_path = shutil.which("pdfinfo")
    if not pdfinfo_path:
        return None
    try:
        proc = subprocess.run(
            [pdfinfo_path, str(pdf_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0:
            match = re.search(r"^Pages:\s+(\d+)\s*$", proc.stdout, flags=re.MULTILINE)
            if match:
                return int(match.group(1))
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"ocr: pdfinfo failed: {exc}", file=sys.stderr)
    return None


def _render_single_pdf_page_b64(
    pdf_path: Path,
    page_no: int,
    dpi: int,
    tmp_dir: Path,
    pdfium_doc: Any | None,
    pdftoppm_path: str | None,
) -> str | None:
    """Render a single 1-indexed PDF page to base64 PNG and delete the temp file."""
    png_path = tmp_dir / f"page_{page_no}.png"
    try:
        if pdfium_doc is not None:
            idx = page_no - 1
            if idx >= len(pdfium_doc):
                return None
            page = pdfium_doc[idx]
            try:
                bitmap = page.render(scale=dpi / 72.0)
                pil_img = bitmap.to_pil()
                pil_img.save(png_path, format="PNG")
                return base64.b64encode(png_path.read_bytes()).decode("ascii")
            finally:
                if hasattr(page, "close"):
                    page.close()

        if pdftoppm_path is not None:
            prefix = tmp_dir / f"page_{page_no}"
            proc = subprocess.run(
                [
                    pdftoppm_path,
                    "-png",
                    "-r",
                    str(dpi),
                    "-f",
                    str(page_no),
                    "-l",
                    str(page_no),
                    "-singlefile",
                    str(pdf_path),
                    str(prefix),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
            if proc.returncode != 0 or not png_path.exists():
                return None
            return base64.b64encode(png_path.read_bytes()).decode("ascii")
        return None
    finally:
        if png_path.exists():
            png_path.unlink()


def _build_digital_page_result(page_no: int, text: str, quality: float, task: str) -> dict[str, Any]:
    stripped = text.strip()
    tags = _extract_equipment_tags(stripped)
    return {
        "page_no": page_no,
        "model": "native-text",
        "engine": "digital",
        "route_tier": "digital",
        "quality": quality,
        "qa_passed": True,
        "qa_verified": True,
        "review_status": "auto_pass",
        "escalated": False,
        "retries": 0,
        "latency_ms": 0,
        "task": task,
        "text": stripped,
        "tags": tags,
        "tag_count": len(tags),
        "tokens_out": 0,
    }


def _render_and_extract_pdf(
    pdf_path: Path,
    max_pages: int = 0,
    dpi: int = DEFAULT_OCR_DPI,
    task: str = "Text Recognition:",
    model_id: str = _DEFAULT_OCR_MODEL,
    vlm_model: str = _DEFAULT_VLM_MODEL,
    auto_escalate: bool = True,
    threshold: float = DEFAULT_QUALITY_THRESHOLD,
    base_url: str | None = None,
    profile_ocr_model: str | None = None,
    profile_vlm_model: str | None = None,
    max_retries: int = 2,
) -> dict[str, Any]:
    """Check native digital text first, then stream-render remaining PDF pages for OCR/VLM."""
    if max_pages < 0:
        raise ValueError(f"max_pages must be non-negative (0 = all), got {max_pages}")
    if dpi <= 0:
        raise ValueError(f"dpi must be positive, got {dpi}")

    raw_pdf = pdf_path.read_bytes()
    validate_upload_header(raw_pdf, pdf_path.name)

    native_pages = _extract_native_pdf_text(pdf_path)
    digital_results: dict[int, dict[str, Any]] = {}
    total_pages = 0
    truncated = False
    pages_needing_ocr: list[int] = []

    if native_pages:
        total_pages = len(native_pages)
        target_pages = total_pages if max_pages == 0 else min(total_pages, max_pages)
        truncated = max_pages > 0 and total_pages > max_pages
        for page_no in range(1, target_pages + 1):
            candidate = native_pages[page_no - 1].strip()
            q = estimate_ocr_quality(candidate)
            if candidate and q >= threshold:
                digital_results[page_no] = _build_digital_page_result(page_no, candidate, q, task)
            else:
                pages_needing_ocr.append(page_no)

    pages_out: list[dict[str, Any]] = []
    if native_pages and not pages_needing_ocr:
        target_pages = total_pages if max_pages == 0 else min(total_pages, max_pages)
        pages_out = [digital_results[p] for p in range(1, target_pages + 1)]
    else:
        has_pypdfium2 = importlib.util.find_spec("pypdfium2") is not None
        pdftoppm_path = shutil.which("pdftoppm")
        if not has_pypdfium2 and not pdftoppm_path:
            raise RuntimeError("PDF rendering requires pypdfium2 or poppler pdftoppm")

        with tempfile.TemporaryDirectory() as td:
            tmp_dir = Path(td)
            pdfium_doc = None
            try:
                if has_pypdfium2:
                    import pypdfium2 as pdfium  # type: ignore[import-not-found]

                    pdfium_doc = pdfium.PdfDocument(str(pdf_path))
                    if total_pages == 0:
                        total_pages = len(pdfium_doc)
                    target_pages = total_pages if max_pages == 0 else min(total_pages, max_pages)
                    truncated = max_pages > 0 and total_pages > max_pages
                    page_numbers = list(range(1, target_pages + 1))
                else:
                    assert pdftoppm_path is not None
                    if total_pages == 0:
                        counted = _count_pdf_pages_via_pdfinfo(pdf_path)
                        if counted is not None:
                            total_pages = counted
                            target_pages = total_pages if max_pages == 0 else min(total_pages, max_pages)
                            truncated = max_pages > 0 and total_pages > max_pages
                            page_numbers = list(range(1, target_pages + 1))
                        else:
                            page_numbers = []
                    else:
                        target_pages = total_pages if max_pages == 0 else min(total_pages, max_pages)
                        truncated = max_pages > 0 and total_pages > max_pages
                        page_numbers = list(range(1, target_pages + 1))

                if page_numbers:
                    for page_no in page_numbers:
                        if page_no in digital_results:
                            pages_out.append(digital_results[page_no])
                            continue
                        page_b64 = _render_single_pdf_page_b64(
                            pdf_path=pdf_path,
                            page_no=page_no,
                            dpi=dpi,
                            tmp_dir=tmp_dir,
                            pdfium_doc=pdfium_doc,
                            pdftoppm_path=pdftoppm_path,
                        )
                        if page_b64 is None:
                            break
                        page_res = _extract_image_with_escalation(
                            image_b64=page_b64,
                            task=task,
                            model_id=model_id,
                            vlm_model=vlm_model,
                            auto_escalate=auto_escalate,
                            threshold=threshold,
                            base_url=base_url,
                            profile_ocr_model=profile_ocr_model,
                            profile_vlm_model=profile_vlm_model,
                            max_retries=max_retries,
                            filename=f"page_{page_no}.png",
                        )
                        page_res["page_no"] = page_no
                        pages_out.append(page_res)
                else:
                    # Unknown total page count under pdftoppm without pdfinfo.
                    page_no = 1
                    while max_pages == 0 or page_no <= max_pages:
                        page_b64 = _render_single_pdf_page_b64(
                            pdf_path=pdf_path,
                            page_no=page_no,
                            dpi=dpi,
                            tmp_dir=tmp_dir,
                            pdfium_doc=None,
                            pdftoppm_path=pdftoppm_path,
                        )
                        if page_b64 is None:
                            break
                        page_res = _extract_image_with_escalation(
                            image_b64=page_b64,
                            task=task,
                            model_id=model_id,
                            vlm_model=vlm_model,
                            auto_escalate=auto_escalate,
                            threshold=threshold,
                            base_url=base_url,
                            profile_ocr_model=profile_ocr_model,
                            profile_vlm_model=profile_vlm_model,
                            max_retries=max_retries,
                            filename=f"page_{page_no}.png",
                        )
                        page_res["page_no"] = page_no
                        pages_out.append(page_res)
                        page_no += 1
                    total_pages = len(pages_out)
                    if max_pages > 0 and len(pages_out) == max_pages:
                        extra = _render_single_pdf_page_b64(
                            pdf_path=pdf_path,
                            page_no=max_pages + 1,
                            dpi=dpi,
                            tmp_dir=tmp_dir,
                            pdfium_doc=None,
                            pdftoppm_path=pdftoppm_path,
                        )
                        if extra is not None:
                            truncated = True
                            total_pages = max_pages + 1
            finally:
                if pdfium_doc is not None and hasattr(pdfium_doc, "close"):
                    pdfium_doc.close()

    all_tags: set[str] = set()
    page_texts: list[str] = []
    for page_res in pages_out:
        all_tags.update(page_res.get("tags", []))
        if page_res.get("text"):
            page_texts.append(f"## Page {page_res['page_no']}\n{page_res['text']}")

    deduped_tags = sorted(all_tags)
    qa_verified = bool(pages_out) and all(bool(p.get("qa_verified", False)) for p in pages_out)
    return {
        "pages": pages_out,
        "page_count": len(pages_out),
        "total_pages": total_pages,
        "truncated": truncated,
        "qa_verified": qa_verified,
        "review_status": "auto_pass" if qa_verified else "quarantined",
        "text": "\n\n".join(page_texts),
        "tags": deduped_tags,
        "tag_count": len(deduped_tags),
    }


def _open_repo(args: dict[str, Any]) -> SqliteOcrRepository:
    db_path = args.get("db_path") or os.getenv("LC_OCR_DB_PATH") or "data/ocr.db"
    blob_root = args.get("blob_root") or os.getenv("LC_OCR_BLOB_ROOT") or "data/ocr_blobs"
    return SqliteOcrRepository(db_path=db_path, blob_root=blob_root)


def dispatch_ocr_action(action: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch stateless and repository-backed OCR actions for the worker runner."""
    if action == "plan_pid_tiles":
        tiles = compute_overlapping_tiles(
            image_width=int(args["image_width"]),
            image_height=int(args["image_height"]),
            tile_size=int(args.get("tile_size", 1024)),
            overlap_ratio=float(args.get("overlap_ratio", 0.15)),
        )
        return {
            "tiles": [asdict(tile) for tile in tiles],
            "count": len(tiles),
            "qa_verified": True,
        }

    if action == "deduplicate_tags":
        raw_detections = args.get("detections", [])
        detections = [
            TagDetection(
                tag=str(item["tag"]),
                tile_id=str(item["tile_id"]),
                x=float(item.get("x", 0.0)),
                y=float(item.get("y", 0.0)),
                confidence=float(item.get("confidence", 0.0)),
            )
            for item in raw_detections
        ]
        deduped = deduplicate_tags(detections)
        return {
            "tags": deduped,
            "count": len(deduped),
            "qa_verified": True,
        }

    if action == "route_page":
        has_selectable_text = bool(args.get("has_selectable_text", False))
        avg_confidence = float(args.get("avg_confidence", 1.0))
        is_handwritten = bool(args.get("is_handwritten", False))
        has_complex_table = bool(args.get("has_complex_table", False))
        threshold = float(args.get("threshold", DEFAULT_QUALITY_THRESHOLD))

        escalate = should_escalate_to_vlm(
            avg_confidence=avg_confidence,
            is_handwritten=is_handwritten,
            has_complex_table=has_complex_table,
            threshold=threshold,
        )
        if has_selectable_text and not escalate:
            engine = "digital"
        elif escalate:
            engine = "vlm"
        else:
            engine = "ocr"
        return {
            "engine": engine,
            "escalate_vlm": escalate,
            "qa_verified": True,
        }

    if action == "validate_magic":
        header_b64 = str(args["header_b64"])
        filename = str(args["filename"])
        max_bytes = int(args.get("max_bytes", MAX_UPLOAD_BYTES))
        raw = base64.b64decode(header_b64, validate=True)
        mime_type = validate_upload_header(raw, filename, max_bytes=max_bytes)
        return {
            "valid": True,
            "mime_type": mime_type,
            "filename": filename,
            "qa_verified": True,
        }

    if action == "extract_document":
        return _extract_image_with_escalation(
            image_b64=str(args["image_b64"]),
            task=str(args.get("task", "Text Recognition:")).strip(),
            model_id=str(args.get("model_id", _DEFAULT_OCR_MODEL)),
            vlm_model=str(args.get("vlm_model", _DEFAULT_VLM_MODEL)),
            auto_escalate=bool(args.get("auto_escalate", True)),
            is_handwritten=bool(args.get("is_handwritten", False)),
            has_complex_table=bool(args.get("has_complex_table", False)),
            threshold=float(args.get("threshold", DEFAULT_QUALITY_THRESHOLD)),
            base_url=args.get("base_url"),
            profile_ocr_model=args.get("profile_ocr_model"),
            profile_vlm_model=args.get("profile_vlm_model"),
            max_retries=int(args.get("max_retries", 2)),
            filename=str(args.get("filename", "")),
        )

    if action == "inspect_pdf":
        max_pages = int(args.get("max_pages", 0))
        dpi = int(args.get("dpi", DEFAULT_OCR_DPI))
        task = str(args.get("task", "Text Recognition:")).strip()
        model_id = str(args.get("model_id", _DEFAULT_OCR_MODEL))
        vlm_model = str(args.get("vlm_model", _DEFAULT_VLM_MODEL))
        auto_escalate = bool(args.get("auto_escalate", True))
        threshold = float(args.get("threshold", DEFAULT_QUALITY_THRESHOLD))
        base_url = args.get("base_url")
        profile_ocr_model = args.get("profile_ocr_model")
        profile_vlm_model = args.get("profile_vlm_model")
        max_retries = int(args.get("max_retries", 2))

        pdf_b64 = args.get("pdf_b64")
        file_path = args.get("file_path")
        if pdf_b64:
            raw_pdf = base64.b64decode(str(pdf_b64))
            upload_name = str(args.get("filename", "input.pdf"))
            validate_upload_header(raw_pdf, upload_name)
            with tempfile.TemporaryDirectory() as td:
                tmp_pdf = Path(td) / "input.pdf"
                tmp_pdf.write_bytes(raw_pdf)
                return _render_and_extract_pdf(
                    pdf_path=tmp_pdf,
                    max_pages=max_pages,
                    dpi=dpi,
                    task=task,
                    model_id=model_id,
                    vlm_model=vlm_model,
                    auto_escalate=auto_escalate,
                    threshold=threshold,
                    base_url=base_url,
                    profile_ocr_model=profile_ocr_model,
                    profile_vlm_model=profile_vlm_model,
                    max_retries=max_retries,
                )
        if file_path:
            pdf_path = Path(str(file_path))
            if not pdf_path.exists():
                raise FileNotFoundError(f"PDF file not found: {pdf_path}")
            return _render_and_extract_pdf(
                pdf_path=pdf_path,
                max_pages=max_pages,
                dpi=dpi,
                task=task,
                model_id=model_id,
                vlm_model=vlm_model,
                auto_escalate=auto_escalate,
                threshold=threshold,
                base_url=base_url,
                profile_ocr_model=profile_ocr_model,
                profile_vlm_model=profile_vlm_model,
                max_retries=max_retries,
            )
        raise ValueError("inspect_pdf requires either 'pdf_b64' or 'file_path'")

    if action == "build_pid_tiles":
        service = OcrService(repository=None)  # type: ignore[arg-type]
        specs = service.build_pid_tiles(
            image_path=str(args["image_path"]),
            tile_size=int(args.get("tile_size", 1024)),
            overlap_ratio=float(args.get("overlap_ratio", 0.15)),
            max_tiles=int(args.get("max_tiles", DEFAULT_MAX_TILES)),
            output_dir=args.get("output_dir"),
        )
        return {
            "tiles": [asdict(spec) for spec in specs],
            "count": len(specs),
            "qa_verified": True,
        }

    if action == "get_ocr_doc":
        repo = _open_repo(args)
        doc = repo.get_document_with_pages(str(args["ocr_doc_id"]))
        return {
            "found": doc is not None,
            "document": doc,
            "qa_verified": doc is not None,
        }

    if action == "list_review_queue":
        repo = _open_repo(args)
        items = repo.list_review_queue(
            department=args.get("department"),
            limit=int(args.get("limit", 100)),
            offset=int(args.get("offset", 0)),
        )
        return {
            "items": items,
            "count": len(items),
            "qa_verified": True,
        }

    if action == "submit_page_correction":
        repo = _open_repo(args)
        return repo.submit_page_correction(
            ocr_doc_id=str(args["ocr_doc_id"]),
            page_no=int(args["page_no"]),
            corrected_text=str(args["corrected_text"]),
            user_role=str(args.get("user_role", "")),
            reviewed_by=str(args.get("reviewed_by", "")),
            threshold=float(args.get("threshold", DEFAULT_QUALITY_THRESHOLD)),
            validator=lambda text: (estimate_ocr_quality(text), _extract_equipment_tags(text)),
        )

    if action == "store_ocr_job":
        repo = _open_repo(args)
        job_payload = args["job"] if isinstance(args.get("job"), dict) else args
        saved = repo.save_job(job_payload)
        return {
            "job": saved,
            "qa_verified": True,
        }

    if action == "get_ocr_job":
        repo = _open_repo(args)
        job = repo.get_job(str(args["job_id"]))
        return {
            "found": job is not None,
            "job": job,
            "qa_verified": job is not None,
        }

    raise ValueError(f"Unsupported OCR action: {action!r}")


class OcrService:
    """Routes digital PDFs, scanned pages, and large P&IDs through local extractors."""

    def __init__(
        self,
        repository: OcrRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def inspect_document(
        self,
        request: OcrInspectRequest,
        max_pages: int = 0,
        trace_id: str | None = None,
    ) -> OcrExtractionBundle:
        """Stream-extract pages 1 at a time and escalate low-confidence pages to VLM."""
        self._logger.debug("ocr.inspect_document requested", extra={"trace_id": trace_id})
        pdf_path = Path(request.file_path)
        if not pdf_path.exists():
            raise FileNotFoundError(f"Document not found: {pdf_path}")

        raw_bytes = pdf_path.read_bytes()
        validate_upload_header(raw_bytes, pdf_path.name)
        source_sha256 = hashlib.sha256(raw_bytes).hexdigest()

        result = _render_and_extract_pdf(
            pdf_path=pdf_path,
            max_pages=max_pages,
            dpi=request.dpi,
            auto_escalate=request.enable_vlm_fallback,
            threshold=request.confidence_threshold,
        )
        pages = [
            OcrPageResult(
                page_no=int(page["page_no"]),
                text_markdown=str(page["text"]),
                avg_confidence=float(page["quality"]),
                used_vlm=bool(page["escalated"]),
                extracted_tags=list(page["tags"]),
                route_tier=str(page.get("route_tier", "ocr")),
                engine=str(page.get("engine", "")),
                model_id=str(page.get("model", "")),
                qa_passed=bool(page.get("qa_passed", False)),
                escalated=bool(page.get("escalated", False)),
                retries=int(page.get("retries", 0)),
                latency_ms=int(page.get("latency_ms", 0)),
                tokens_out=int(page.get("tokens_out", 0)),
                review_status=str(page.get("review_status", "quarantined")),
            )
            for page in result["pages"]
        ]
        return OcrExtractionBundle(
            task_id=request.task_id,
            source_sha256=source_sha256,
            page_count=len(pages),
            pages=pages,
            truncated=bool(result.get("truncated", False)),
            total_pages=int(result.get("total_pages", len(pages))),
        )

    def build_pid_tiles(
        self,
        image_path: str,
        tile_size: int = 1024,
        overlap_ratio: float = 0.15,
        max_tiles: int = DEFAULT_MAX_TILES,
        output_dir: str | None = None,
        trace_id: str | None = None,
    ) -> list[PidTileSpec]:
        """Split large P&ID drawings into overlapping PNG tiles with an OOM guard."""
        self._logger.debug("ocr.build_pid_tiles requested", extra={"trace_id": trace_id})
        if max_tiles <= 0:
            raise ValueError(f"max_tiles must be positive, got {max_tiles}")

        src_path = Path(image_path)
        if not src_path.exists():
            raise FileNotFoundError(f"P&ID image not found: {src_path}")

        try:
            from PIL import Image  # type: ignore[import-not-found]
        except ImportError as exc:
            raise RuntimeError("P&ID tile cropping requires Pillow (PIL)") from exc

        out_path = Path(output_dir) if output_dir else src_path.parent / f"{src_path.stem}_tiles"
        with Image.open(src_path) as img:
            width, height = img.size
            tile_boxes = compute_overlapping_tiles(
                image_width=width,
                image_height=height,
                tile_size=tile_size,
                overlap_ratio=overlap_ratio,
            )
            if len(tile_boxes) > max_tiles:
                raise ValueError(
                    f"Tile count {len(tile_boxes)} exceeds max_tiles guard ({max_tiles})"
                )

            out_path.mkdir(parents=True, exist_ok=True)
            specs: list[PidTileSpec] = []
            for box in tile_boxes:
                crop = img.crop((box.x, box.y, box.x + box.width, box.y + box.height))
                tile_file = out_path / f"{box.tile_id}.png"
                crop.save(tile_file, format="PNG")
                specs.append(
                    PidTileSpec(
                        tile_id=box.tile_id,
                        source_path=str(tile_file),
                        x=box.x,
                        y=box.y,
                        width=box.width,
                        height=box.height,
                        overlap_ratio=overlap_ratio,
                    )
                )
        return specs
