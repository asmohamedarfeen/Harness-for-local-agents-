"""Data transfer objects for OCR extraction, P&ID tiles, jobs, and VLM fallback."""

from __future__ import annotations

from dataclasses import dataclass, field

from backend.shared.ocr_constants import DEFAULT_OCR_DPI, DEFAULT_QUALITY_THRESHOLD


@dataclass(slots=True)
class OcrInspectRequest:
    """Input specification for offline PDF or image extraction."""

    file_path: str
    task_id: str
    dpi: int = DEFAULT_OCR_DPI
    confidence_threshold: float = DEFAULT_QUALITY_THRESHOLD
    enable_vlm_fallback: bool = True


@dataclass(slots=True)
class PidTileSpec:
    """Overlapping tile coordinates for high-resolution engineering drawings."""

    tile_id: str
    source_path: str
    x: int
    y: int
    width: int = 1024
    height: int = 1024
    overlap_ratio: float = 0.15


@dataclass(slots=True)
class OcrPageResult:
    """Structured per-page extraction output with confidence, routing, and review state."""

    page_no: int
    text_markdown: str
    avg_confidence: float
    used_vlm: bool = False
    extracted_tags: list[str] = field(default_factory=list)
    tile_refs: list[str] = field(default_factory=list)
    route_tier: str = "ocr"
    engine: str = ""
    model_id: str = ""
    qa_passed: bool = False
    escalated: bool = False
    retries: int = 0
    latency_ms: int = 0
    tokens_out: int = 0
    review_status: str = "quarantined"
    reviewed_by: str | None = None
    reviewed_at: str | None = None


@dataclass(slots=True)
class OcrExtractionBundle:
    """Aggregated OCR + VLM artifact written to ``ocr_extract.json``."""

    task_id: str
    source_sha256: str
    page_count: int
    pages: list[OcrPageResult] = field(default_factory=list)
    artifact_path: str = ""
    truncated: bool = False
    total_pages: int = 0


@dataclass(slots=True)
class OcrBlobRecord:
    """Content-addressed binary blob metadata stored in ``ocr_blobs``."""

    sha256: str
    mime_type: str
    size_bytes: int
    storage_relpath: str
    original_filename: str
    created_at: str
    last_accessed_at: str


@dataclass(slots=True)
class OcrJobRecord:
    """Background OCR job progress metadata stored in ``ocr_jobs``."""

    job_id: str
    ocr_doc_id: str
    status: str
    total_pages: int = 0
    processed_pages: int = 0
    quarantined_pages: int = 0
    failed_pages: int = 0
    error_text: str | None = None
    created_at: str = ""
    updated_at: str = ""
