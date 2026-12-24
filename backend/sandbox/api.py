"""Route contract metadata for sandbox execution and Shadow Git rollback.

Matches ARCHITECTURE.md Section 16:
- ``POST /api/tasks/{id}/rollback`` — Rewind task workspace to a Shadow Git checkpoint.
"""

from __future__ import annotations

ROUTE_PREFIX = "/api"

ROUTES: list[dict[str, str]] = [
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/sandbox/exec",
        "handler": "SandboxService.execute_isolated",
        "summary": "Execute Python calculation or script in --network none sandbox.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/tasks/{{task_id}}/checkpoints",
        "handler": "SandboxService.list_checkpoints",
        "summary": "List Shadow Git checkpoints and diff metadata for a task.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/tasks/{{task_id}}/rollback",
        "handler": "SandboxService.rollback_checkpoint",
        "summary": "Rewind task workspace to a selected Shadow Git checkpoint.",
    },
]
