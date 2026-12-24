"""Route and WebSocket contract metadata for agent sessions and tasks.

Matches ARCHITECTURE.md Section 16:
- ``POST /api/sessions`` / ``GET /api/sessions``
- ``POST /api/tasks``
- ``POST /api/tasks/{id}/approve``
- ``WS /ws/tasks/{id}`` — Typed ``stream-json`` event envelope.
"""

from __future__ import annotations

ROUTE_PREFIX = "/api"

ROUTES: list[dict[str, str]] = [
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/sessions",
        "handler": "AgentService.create_session",
        "summary": "Create a new persistent workbench session.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/sessions",
        "handler": "AgentService.list_sessions",
        "summary": "List sessions owned by the authenticated user.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/tasks",
        "handler": "AgentService.submit_task",
        "summary": "Submit prompt, attachments, permission mode, and optional skill_id.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/tasks/{{task_id}}/approve",
        "handler": "AgentService.handle_approval",
        "summary": "Approve or reject pending plan or ASK-gated tool call.",
    },
    {
        "method": "WS",
        "path": "/ws/tasks/{task_id}",
        "handler": "AgentService.stream_task_events",
        "summary": "Stream typed events (model_selected, thought_delta, tool_call, artifact_ready).",
    },
]
