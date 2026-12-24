"""Repository protocol for PostgreSQL pgvector + tsvector hybrid knowledge base."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.rag.schemas import KbChunk, KbIngestRequest, KbSearchHit, KbSearchQuery


@runtime_checkable
class RagRepository(Protocol):
    """Abstract persistence contract for ``kb_documents`` and ``kb_chunks``.

    TODO(M2): Back with PostgreSQL ``pgvector`` HNSW index and ``tsvector``
    BM25 GIN index (see ARCHITECTURE.md Section 14).
    """

    def store_document_chunks(
        self,
        request: KbIngestRequest,
        sha256_hash: str,
        chunks: list[KbChunk],
    ) -> str:
        """Persist document metadata and embedded chunks; return document_id."""
        ...

    def hybrid_search(self, query: KbSearchQuery) -> list[KbSearchHit]:
        """Run BM25 + pgvector cosine search and fuse scores with RRF."""
        ...
