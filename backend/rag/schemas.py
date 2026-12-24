"""Data transfer objects for knowledge-base ingestion and hybrid RRF search."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

DocType = Literal["sop", "manual", "inspection", "pid", "correspondence"]
ClassificationLevel = Literal["confidential", "internal", "public"]


@dataclass(slots=True)
class KbIngestRequest:
    """Request to index a local document into the hybrid knowledge base."""

    title: str
    source_path: str
    doc_type: DocType = "sop"
    classification: ClassificationLevel = "confidential"


@dataclass(slots=True)
class KbChunk:
    """Semantic chunk paired with page/tile citation and optional vector."""

    chunk_id: str
    document_id: str
    page_no: int
    content: str
    tile_ref: str | None = None
    embedding: list[float] = field(default_factory=list)


@dataclass(slots=True)
class KbSearchQuery:
    """Hybrid search request executed by ``kb.search``."""

    query: str
    top_k: int = 8
    doc_types: list[DocType] = field(default_factory=list)
    rrf_k: int = 60


@dataclass(slots=True)
class KbSearchHit:
    """Citation-backed search hit fused from BM25 and pgvector rankings."""

    document_id: str
    document_title: str
    page_no: int
    content: str
    score: float
    tile_ref: str | None = None
