"""Route contract metadata for the authentication and RBAC module.

Matches ARCHITECTURE.md Section 16:
- ``POST /api/auth/login`` — Local JWT issuance (role-scoped).
- ``POST /api/auth/logout`` — Revoke active local session token.
- ``GET /api/auth/me`` — Inspect current authenticated principal.
"""

from __future__ import annotations

ROUTE_PREFIX = "/api/auth"

ROUTES: list[dict[str, str]] = [
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/login",
        "handler": "AuthService.login",
        "summary": "Issue local role-scoped JWT for admin, engineer, or reviewer.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/logout",
        "handler": "AuthService.logout",
        "summary": "Invalidate current session token locally.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/me",
        "handler": "AuthService.verify_token",
        "summary": "Return authenticated user claims and active RBAC role.",
    },
]
