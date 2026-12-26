"""Data transfer objects for knowledge-base ingestion and hybrid RRF search."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

DocType = Literal["sop", "manual", "inspection", "pid", "correspondence"]
ClassificationLevel = Literal["public", "internal", "confidential", "restricted"]
RoleName = Literal["admin", "engineer", "reviewer"]


@dataclass(slots=True)
class KbIngestRequest:
    """Request to index a local document into the hybrid knowledge base."""

    title: str
    source_path: str
    doc_type: DocType = "sop"
    classification: ClassificationLevel = "confidential"
    department: str = "general"
    allowed_roles: list[str] = field(default_factory=lambda: ["admin", "engineer", "reviewer"])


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
class KbCitation:
    """Rich citation payload returned for hybrid RAG search results."""

    chunk_id: str
    document_id: str
    filename: str
    page_no: int
    content: str
    tags: list[str]
    score: float
    bm25_score: float
    vector_score: float
    department: str
    classification: str
    sha256: str
    tile_ref: str | None = None


@dataclass(slots=True)
class KbSearchQuery:
    """Hybrid search request executed by ``kb.search``."""

    query: str
    top_k: int = 8
    doc_types: list[DocType] = field(default_factory=list)
    rrf_k: int = 60
    department: str | None = None
    role: str = "admin"
    document_ids: list[str] = field(default_factory=list)
    min_score: float = 0.0


@dataclass(slots=True)
class KbSearchHit:
    """Citation-backed search hit fused from BM25 and pgvector rankings."""

    document_id: str
    document_title: str
    page_no: int
    content: str
    score: float
    tile_ref: str | None = None
