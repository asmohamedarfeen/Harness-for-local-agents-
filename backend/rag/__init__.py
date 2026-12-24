"""Hybrid local RAG module (BM25 tsvector + pgvector HNSW + RRF).

Provides air-gapped knowledge-base ingestion and hybrid retrieval combining
exact PostgreSQL ``tsvector`` tag matching with ``pgvector`` semantic search
via Reciprocal Rank Fusion per ARCHITECTURE.md Section 11.
"""

from backend.rag.service import RagService

__all__ = ["RagService"]
