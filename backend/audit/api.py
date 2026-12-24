"""Route contract metadata for audit event inspection and chain verification.

Matches ARCHITECTURE.md Section 16:
- ``GET /api/audit/events``
"""

from __future__ import annotations

ROUTE_PREFIX = "/api/audit"

ROUTES: list[dict[str, str]] = [
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/events",
        "handler": "AuditService.list_events",
        "summary": "Query tamper-evident hash-chained audit events.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/rollouts/{{task_id}}",
        "handler": "AuditService.get_rollout",
        "summary": "Export append-only JSONL rollout log for a task.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/verify-chain",
        "handler": "AuditService.verify_chain",
        "summary": "Verify SHA-256 prev_hash/event_hash integrity across audit logs.",
    },
]
