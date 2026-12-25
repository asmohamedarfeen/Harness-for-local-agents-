"""Offline OCR, P&ID overlapping tiling, and VLM fallback orchestration."""

from __future__ import annotations

import base64
import logging
from dataclasses import asdict
from pathlib import Path
from typing import Any

from backend.ocr.repository import OcrRepository
from backend.ocr.schemas import OcrExtractionBundle, OcrInspectRequest, PidTileSpec
from backend.ocr.tiler import TagDetection, compute_overlapping_tiles, deduplicate_tags

_MAGIC_SIGNATURES: tuple[tuple[bytes, str, frozenset[str]], ...] = (
    (b"%PDF-", "application/pdf", frozenset({".pdf"})),
    (b"\x89PNG\r\n\x1a\n", "image/png", frozenset({".png"})),
    (b"\xff\xd8\xff", "image/jpeg", frozenset({".jpg", ".jpeg"})),
    (b"II*\x00", "image/tiff", frozenset({".tif", ".tiff"})),
    (b"MM\x00*", "image/tiff", frozenset({".tif", ".tiff"})),
)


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
        if data.startswith(magic):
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
        }

    if action == "extract_document":
        import json
        import os
        import re
        import subprocess
        import tempfile
        import urllib.request
        from backend.shared.utils import is_allowed_local_url

        image_b64 = str(args["image_b64"])
        task = str(args.get("task", "Text Recognition:")).strip()
        model_id = str(args.get("model_id", "glm-ocr:q8_0"))
        base_url = os.getenv("LC_OLLAMA_BASE_URL", "http://127.0.0.1:11434").rstrip("/")
        if not is_allowed_local_url(base_url):
            raise ValueError(f"Blocked non-loopback Ollama URL: {base_url}")

        raw_bytes = base64.b64decode(image_b64)
        # Convert HEIC/HEIF locally via sips if needed
        if len(raw_bytes) >= 12 and raw_bytes[4:8] == b"ftyp" and raw_bytes[8:12] in {
            b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"mif1", b"msf1"
        }:
            with tempfile.TemporaryDirectory() as td:
                in_p = Path(td) / "in.heic"
                out_p = Path(td) / "out.png"
                in_p.write_bytes(raw_bytes)
                if Path("/usr/bin/sips").exists():
                    subprocess.run(
                        ["/usr/bin/sips", "-s", "format", "png", str(in_p), "--out", str(out_p)],
                        check=True,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                if out_p.exists():
                    image_b64 = base64.b64encode(out_p.read_bytes()).decode("ascii")

        payload = json.dumps(
            {
                "model": model_id,
                "prompt": task,
                "images": [image_b64],
                "stream": False,
                "options": {"num_predict": 2048, "temperature": 0.0},
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            f"{base_url}/api/generate",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=180) as resp:  # noqa: S310
            data = json.loads(resp.read().decode("utf-8"))
        text = str(data.get("response", "")).strip()
        tags = sorted(set(re.findall(r"\b[A-Z]{2,5}-\d{2,4}[A-Z]?\b", text)))
        return {
            "model": model_id,
            "task": task,
            "text": text,
            "tags": tags,
            "tag_count": len(tags),
            "tokens_out": int(data.get("eval_count", 0) or 0),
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
        trace_id: str | None = None,
    ) -> OcrExtractionBundle:
        """Stream-extract pages with Docling/PaddleOCR and escalate low-confidence pages to VLM."""
        self._logger.debug("ocr.inspect_document requested", extra={"trace_id": trace_id})
        # TODO(M2): Validate magic bytes, stream 1 page at a time at 250 DPI, and clean temp PNGs.
        raise NotImplementedError("TODO(M2): implement offline multimodal OCR pipeline")

    def build_pid_tiles(
        self,
        image_path: str,
        tile_size: int = 1024,
        overlap_ratio: float = 0.15,
        trace_id: str | None = None,
    ) -> list[PidTileSpec]:
        """Split large P&ID drawings into overlapping tiles so instrument tags are preserved."""
        self._logger.debug("ocr.build_pid_tiles requested", extra={"trace_id": trace_id})
        # TODO(M2): Implement Pillow/pyvips overlapping tiler with max-tile OOM guard.
        raise NotImplementedError("TODO(M2): implement P&ID overlapping tile splitter")
