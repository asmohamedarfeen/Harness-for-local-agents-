"""Shared pure-stdlib constants for offline OCR and RAG pipelines."""

from __future__ import annotations

import re

EQUIPMENT_TAG_REGEX: str = r"\b[A-Z]{2,5}-\d{2,4}[A-Z]?\b"
EQUIPMENT_TAG_PATTERN: re.Pattern[str] = re.compile(EQUIPMENT_TAG_REGEX)

MAX_UPLOAD_BYTES: int = 50 * 1024 * 1024
MAX_INDEXED_TEXT_CHARS: int = 200_000
DEFAULT_OCR_DPI: int = 250
DEFAULT_QUALITY_THRESHOLD: float = 0.80
DEFAULT_MAX_TILES: int = 24

CLASSIFICATION_TIERS: tuple[str, ...] = (
    "public",
    "internal",
    "confidential",
    "restricted",
)
