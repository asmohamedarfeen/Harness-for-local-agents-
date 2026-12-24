"""Data transfer objects for OCR extraction, P&ID tiles, and VLM fallback."""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(slots=True)
class OcrInspectRequest:
    """Input specification for offline PDF or image extraction."""

    file_path: str
    task_id: str
    dpi: int = 250
    confidence_threshold: float = 0.80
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
    """Structured per-page extraction output with confidence and VLM flag."""

    page_no: int
    text_markdown: str
    avg_confidence: float
    used_vlm: bool = False
    extracted_tags: list[str] = field(default_factory=list)
    tile_refs: list[str] = field(default_factory=list)


@dataclass(slots=True)
class OcrExtractionBundle:
    """Aggregated OCR + VLM artifact written to ``ocr_extract.json``."""

    task_id: str
    source_sha256: str
    page_count: int
    pages: list[OcrPageResult] = field(default_factory=list)
    artifact_path: str = ""
