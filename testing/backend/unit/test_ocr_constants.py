"""Unit tests for shared OCR and RAG constants."""

from __future__ import annotations

import backend.ocr.service as ocr_service
import backend.rag.service as rag_service
from backend.shared.ocr_constants import (
    CLASSIFICATION_TIERS,
    DEFAULT_MAX_TILES,
    DEFAULT_OCR_DPI,
    DEFAULT_QUALITY_THRESHOLD,
    EQUIPMENT_TAG_PATTERN,
    EQUIPMENT_TAG_REGEX,
    MAX_INDEXED_TEXT_CHARS,
    MAX_UPLOAD_BYTES,
)


def test_equipment_tag_pattern_matches_mrpl_tags() -> None:
    """EQUIPMENT_TAG_PATTERN must match 2-5 letter prefixes including 5-letter tags."""
    assert EQUIPMENT_TAG_PATTERN.pattern == EQUIPMENT_TAG_REGEX
    for tag in ("PSV-101", "HCVAA-101", "TICVS-204B"):
        match = EQUIPMENT_TAG_PATTERN.search(tag)
        assert match is not None, f"Expected pattern to match {tag!r}"
        assert match.group(0) == tag


def test_ocr_and_rag_share_identical_tag_pattern() -> None:
    """OCR and RAG services must use the exact same equipment tag regex pattern."""
    assert ocr_service._TAG_RE.pattern == rag_service.EQUIPMENT_TAG_PATTERN.pattern
    assert ocr_service._TAG_RE.pattern == EQUIPMENT_TAG_PATTERN.pattern


def test_shared_ocr_limits_and_tiers() -> None:
    """Shared OCR/RAG numeric limits and classification tiers match spec."""
    assert MAX_UPLOAD_BYTES == 50 * 1024 * 1024
    assert MAX_INDEXED_TEXT_CHARS == 200_000
    assert DEFAULT_OCR_DPI == 250
    assert DEFAULT_QUALITY_THRESHOLD == 0.80
    assert DEFAULT_MAX_TILES == 24
    assert CLASSIFICATION_TIERS == (
        "public",
        "internal",
        "confidential",
        "restricted",
    )
