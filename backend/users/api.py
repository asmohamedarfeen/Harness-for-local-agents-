"""Route contract metadata for user management endpoints."""

from __future__ import annotations

ROUTE_PREFIX = "/api/users"

ROUTES: list[dict[str, str]] = [
    {
        "method": "GET",
        "path": ROUTE_PREFIX,
        "handler": "UserService.list_users",
        "summary": "List workbench users and RBAC roles (admin-only).",
    },
    {
        "method": "POST",
        "path": ROUTE_PREFIX,
        "handler": "UserService.create_user",
        "summary": "Create a new local workbench user.",
    },
    {
        "method": "PATCH",
        "path": f"{ROUTE_PREFIX}/{{user_id}}",
        "handler": "UserService.update_user",
        "summary": "Update role or active status of a local user.",
    },
]
