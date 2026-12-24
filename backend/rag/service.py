"""Business logic for semantic chunking, local embedding, and hybrid RRF search."""

from __future__ import annotations

import logging

from backend.rag.repository import RagRepository
from backend.rag.schemas import KbIngestRequest, KbSearchHit, KbSearchQuery


class RagService:
    """Coordinates offline document chunking, local embeddings, and ``kb.search``."""

    def __init__(
        self,
        repository: RagRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def ingest_document(
        self,
        request: KbIngestRequest,
        trace_id: str | None = None,
    ) -> str:
        """Chunk extracted markdown preserving tag IDs/tables and embed locally."""
        self._logger.debug("rag.ingest_document requested", extra={"trace_id": trace_id})
        # TODO(M2): Call local embedder role (nomic-embed-text / bge-m3) and store in pgvector.
        raise NotImplementedError("TODO(M2): implement offline KB ingestion")

    def search(
        self,
        query: KbSearchQuery,
        trace_id: str | None = None,
    ) -> list[KbSearchHit]:
        """Execute hybrid BM25 + pgvector Reciprocal Rank Fusion search."""
        self._logger.debug("rag.search requested", extra={"trace_id": trace_id})
        # TODO(M2): Embed query locally and execute hybrid RRF query against PostgreSQL.
        raise NotImplementedError("TODO(M2): implement hybrid BM25 + pgvector search")
