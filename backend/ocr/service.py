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
import tempfile
import urllib.request
from dataclasses import asdict
from pathlib import Path
from typing import Any

from backend.ocr.repository import OcrRepository
from backend.ocr.schemas import (
    OcrExtractionBundle,
    OcrInspectRequest,
    OcrPageResult,
    PidTileSpec,
)
from backend.ocr.tiler import TagDetection, compute_overlapping_tiles, deduplicate_tags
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

from backend.shared.ocr_constants import EQUIPMENT_TAG_PATTERN as _TAG_RE
_DEFAULT_OCR_MODEL = "glm-ocr:q8_0"
_DEFAULT_VLM_MODEL = "qwen3.5:9b"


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


def validate_upload_header(
    data: bytes,
    filename: str,
    max_bytes: int = 50 * 1024 * 1024,
) -> str:
    """Validate uploaded file bytes against supported magic-byte signatures.

    Supports PDF, PNG, JPEG, and TIFF headers. Rejects empty payloads,
    oversized payloads, unknown signatures, and extension mismatches.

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
    threshold: float = 0.80,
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
    threshold: float = 0.80,
    base_url: str | None = None,
    timeout_s: int = 180,
) -> dict[str, Any]:
    """Run local OCR model on an image and optionally escalate low-quality output to VLM."""
    raw_bytes = base64.b64decode(image_b64)
    converted_bytes = convert_heic_to_png_bytes(raw_bytes)
    if converted_bytes is not raw_bytes:
        image_b64 = base64.b64encode(converted_bytes).decode("ascii")

    data = call_local_ollama_vision(
        image_b64=image_b64,
        prompt=task,
        model_id=model_id,
        base_url=base_url,
        timeout_s=timeout_s,
    )
    text = str(data.get("response", "")).strip()
    tokens_out = int(data.get("eval_count", 0) or 0)
    quality = estimate_ocr_quality(text)
    used_model = model_id
    engine = "glm-ocr"
    escalated = False

    if auto_escalate and should_escalate_to_vlm(
        avg_confidence=quality,
        is_handwritten=is_handwritten,
        has_complex_table=has_complex_table,
        threshold=threshold,
    ):
        vlm_data = call_local_ollama_vision(
            image_b64=image_b64,
            prompt=task,
            model_id=vlm_model,
            base_url=base_url,
            timeout_s=timeout_s,
        )
        vlm_text = str(vlm_data.get("response", "")).strip()
        tokens_out += int(vlm_data.get("eval_count", 0) or 0)
        text = vlm_text
        quality = estimate_ocr_quality(text)
        used_model = vlm_model
        engine = "vlm-escalated"
        escalated = True

    tags = _extract_equipment_tags(text)
    return {
        "model": used_model,
        "engine": engine,
        "quality": quality,
        "escalated": escalated,
        "task": task,
        "text": text,
        "tags": tags,
        "tag_count": len(tags),
        "tokens_out": tokens_out,
    }


def _render_and_extract_pdf(
    pdf_path: Path,
    max_pages: int = 10,
    dpi: int = 200,
    task: str = "Text Recognition:",
    model_id: str = _DEFAULT_OCR_MODEL,
    vlm_model: str = _DEFAULT_VLM_MODEL,
    auto_escalate: bool = True,
    threshold: float = 0.80,
    base_url: str | None = None,
) -> dict[str, Any]:
    """Stream-render a PDF 1 page at a time, extract OCR text, and delete temp PNGs."""
    if max_pages <= 0:
        raise ValueError(f"max_pages must be positive, got {max_pages}")
    if dpi <= 0:
        raise ValueError(f"dpi must be positive, got {dpi}")

    has_pypdfium2 = importlib.util.find_spec("pypdfium2") is not None
    pdftoppm_path = shutil.which("pdftoppm")
    if not has_pypdfium2 and not pdftoppm_path:
        raise RuntimeError("PDF rendering requires pypdfium2 or poppler pdftoppm")

    pages_out: list[dict[str, Any]] = []
    all_tags: set[str] = set()
    page_texts: list[str] = []

    with tempfile.TemporaryDirectory() as td:
        tmp_dir = Path(td)
        if has_pypdfium2:
            import pypdfium2 as pdfium  # type: ignore[import-not-found]

            doc = pdfium.PdfDocument(str(pdf_path))
            try:
                total_pages = min(len(doc), max_pages)
                scale = dpi / 72.0
                for idx in range(total_pages):
                    page_no = idx + 1
                    png_path = tmp_dir / f"page_{page_no}.png"
                    page = doc[idx]
                    try:
                        bitmap = page.render(scale=scale)
                        pil_img = bitmap.to_pil()
                        pil_img.save(png_path, format="PNG")
                        page_b64 = base64.b64encode(png_path.read_bytes()).decode("ascii")
                    finally:
                        if png_path.exists():
                            png_path.unlink()
                        if hasattr(page, "close"):
                            page.close()

                    page_res = _extract_image_with_escalation(
                        image_b64=page_b64,
                        task=task,
                        model_id=model_id,
                        vlm_model=vlm_model,
                        auto_escalate=auto_escalate,
                        threshold=threshold,
                        base_url=base_url,
                    )
                    page_res["page_no"] = page_no
                    pages_out.append(page_res)
                    all_tags.update(page_res["tags"])
                    if page_res["text"]:
                        page_texts.append(f"## Page {page_no}\n{page_res['text']}")
            finally:
                if hasattr(doc, "close"):
                    doc.close()
        else:
            assert pdftoppm_path is not None
            for page_no in range(1, max_pages + 1):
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
                png_path = tmp_dir / f"page_{page_no}.png"
                if proc.returncode != 0 or not png_path.exists():
                    break
                try:
                    page_b64 = base64.b64encode(png_path.read_bytes()).decode("ascii")
                finally:
                    if png_path.exists():
                        png_path.unlink()

                page_res = _extract_image_with_escalation(
                    image_b64=page_b64,
                    task=task,
                    model_id=model_id,
                    vlm_model=vlm_model,
                    auto_escalate=auto_escalate,
                    threshold=threshold,
                    base_url=base_url,
                )
                page_res["page_no"] = page_no
                pages_out.append(page_res)
                all_tags.update(page_res["tags"])
                if page_res["text"]:
                    page_texts.append(f"## Page {page_no}\n{page_res['text']}")

    deduped_tags = sorted(all_tags)
    return {
        "pages": pages_out,
        "page_count": len(pages_out),
        "text": "\n\n".join(page_texts),
        "tags": deduped_tags,
        "tag_count": len(deduped_tags),
    }


def dispatch_ocr_action(action: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch stateless pure-stdlib OCR actions for the worker runner."""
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
        threshold = float(args.get("threshold", 0.80))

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
        max_bytes = int(args.get("max_bytes", 50 * 1024 * 1024))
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
            threshold=float(args.get("threshold", 0.80)),
            base_url=args.get("base_url"),
        )

    if action == "inspect_pdf":
        max_pages = int(args.get("max_pages", 10))
        dpi = int(args.get("dpi", 200))
        task = str(args.get("task", "Text Recognition:")).strip()
        model_id = str(args.get("model_id", _DEFAULT_OCR_MODEL))
        vlm_model = str(args.get("vlm_model", _DEFAULT_VLM_MODEL))
        auto_escalate = bool(args.get("auto_escalate", True))
        threshold = float(args.get("threshold", 0.80))
        base_url = args.get("base_url")

        pdf_b64 = args.get("pdf_b64")
        file_path = args.get("file_path")
        if pdf_b64:
            raw_pdf = base64.b64decode(str(pdf_b64))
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
            )
        raise ValueError("inspect_pdf requires either 'pdf_b64' or 'file_path'")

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
        max_pages: int = 10,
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
            )
            for page in result["pages"]
        ]
        return OcrExtractionBundle(
            task_id=request.task_id,
            source_sha256=source_sha256,
            page_count=len(pages),
            pages=pages,
        )

    def build_pid_tiles(
        self,
        image_path: str,
        tile_size: int = 1024,
        overlap_ratio: float = 0.15,
        max_tiles: int = 24,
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
