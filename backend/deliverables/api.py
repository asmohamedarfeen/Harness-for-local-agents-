"""Route contract metadata for deliverable generation and artifact downloads.

Matches ARCHITECTURE.md Section 16:
- ``GET /api/artifacts/{id}/download`` — Download verified artifact with SHA-256 header.
"""

from __future__ import annotations

ROUTE_PREFIX = "/api/artifacts"

ROUTES: list[dict[str, str]] = [
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/docx",
        "handler": "DeliverableService.generate_deliverable",
        "summary": "Generate and QA-verify a .docx approval note from structured findings.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/xlsx",
        "handler": "DeliverableService.generate_deliverable",
        "summary": "Generate and LibreOffice-recalc verify a live-formula .xlsx workbook.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/{{artifact_id}}/verify",
        "handler": "DeliverableService.verify_with_libreoffice",
        "summary": "Run LibreOffice PDF/PNG render and formula error QA check.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/{{artifact_id}}/download",
        "handler": "DeliverableService.get_download",
        "summary": "Download sealed deliverable with SHA-256 integrity header.",
    },
]
