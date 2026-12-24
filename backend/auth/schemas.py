"""Data transfer objects for the authentication and RBAC module."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal

RoleName = Literal["admin", "engineer", "reviewer"]


@dataclass(slots=True)
class LoginRequest:
    """Credentials submitted to ``POST /api/auth/login``."""

    username: str
    password: str


@dataclass(slots=True)
class TokenClaims:
    """Verified local JWT claims attached to authenticated requests."""

    user_id: str
    username: str
    role: RoleName
    issued_at: datetime
    expires_at: datetime
    trace_id: str | None = None


@dataclass(slots=True)
class LoginResponse:
    """Issued local access token and user summary."""

    access_token: str
    user_id: str
    username: str
    role: RoleName
    expires_at: datetime
    token_type: str = "bearer"


@dataclass(slots=True)
class AuthRecord:
    """Persistence projection of user credentials and active RBAC role."""

    user_id: str
    username: str
    password_hash: str
    role: RoleName
    is_active: bool = True
    metadata: dict[str, str] = field(default_factory=dict)
