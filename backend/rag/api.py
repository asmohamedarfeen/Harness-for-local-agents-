"""Route contract metadata for local knowledge base ingestion and hybrid search.

Matches ARCHITECTURE.md Section 16:
- ``POST /api/kb/ingest``
- ``GET /api/kb/search``
"""

from __future__ import annotations

ROUTE_PREFIX = "/api/kb"

ROUTES: list[dict[str, str]] = [
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/ingest",
        "handler": "RagService.ingest_document",
        "summary": "Ingest local SOP, manual, inspection PDF, or P&ID into pgvector + tsvector.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/search",
        "handler": "RagService.search",
        "summary": "Hybrid BM25 + pgvector RRF search with page/tile citations.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/documents",
        "handler": "RagService.list_documents",
        "summary": "List indexed local knowledge base documents and classification levels.",
    },
]
