"""Route contract metadata for tool catalog, lazy loading, and SKILL.md playbooks."""

from __future__ import annotations

ROUTE_PREFIX = "/api/tools"

ROUTES: list[dict[str, str]] = [
    {
        "method": "GET",
        "path": ROUTE_PREFIX,
        "handler": "ToolService.get_eager_catalog",
        "summary": "List registered built-in tools and lazy MCP server catalog.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/load",
        "handler": "ToolService.load_lazy_schema",
        "summary": "On-demand load of a lazy MCP tool schema for the current task.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/skills",
        "handler": "ToolService.list_skills",
        "summary": "List progressive SKILL.md SOP playbooks from config/skills/.",
    },
]
