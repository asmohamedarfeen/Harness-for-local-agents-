"""Offline OCR, P&ID overlapping tiling, and VLM fallback orchestration."""

from __future__ import annotations

import logging

from backend.ocr.repository import OcrRepository
from backend.ocr.schemas import OcrExtractionBundle, OcrInspectRequest, PidTileSpec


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
