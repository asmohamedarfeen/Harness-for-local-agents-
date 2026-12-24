"""Repository protocol for OCR job state and extracted artifact metadata."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.ocr.schemas import OcrExtractionBundle


@runtime_checkable
class OcrRepository(Protocol):
    """Abstract persistence contract for OCR extraction bundles and temp cleanup.

    TODO(M2): Back async OCR/VLM job tracking with PostgreSQL
    ``FOR UPDATE SKIP LOCKED`` queue and store ``ocr_extract.json`` artifacts.
    """

    def save_extraction(self, bundle: OcrExtractionBundle) -> str:
        """Persist extraction bundle and return artifact reference path."""
        ...

    def get_extraction(self, task_id: str, source_sha256: str) -> OcrExtractionBundle | None:
        """Fetch cached OCR output by document SHA-256 to avoid duplicate passes."""
        ...
