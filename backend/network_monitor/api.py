"""Route contract metadata for live zero-egress monitor endpoints.

Matches ARCHITECTURE.md Section 16:
- ``GET /api/network/status`` — Live Zero-Egress Proof counters.
"""

from __future__ import annotations

ROUTE_PREFIX = "/api/network"

ROUTES: list[dict[str, str]] = [
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/status",
        "handler": "NetworkMonitorService.get_status",
        "summary": "Return external_calls (must be 0), allowed local calls, and blocked attempts.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/proof",
        "handler": "NetworkMonitorService.export_proof",
        "summary": "Export hashed sovereignty proof report confirming zero external egress.",
    },
]
