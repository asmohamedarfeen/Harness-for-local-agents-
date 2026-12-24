"""Data transfer objects for user management and RBAC directory stubs."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Literal

UserRole = Literal["admin", "engineer", "reviewer"]


@dataclass(slots=True)
class CreateUserRequest:
    """Payload to provision a local workbench user."""

    username: str
    password: str
    role: UserRole = "engineer"
    display_name: str = ""


@dataclass(slots=True)
class UpdateUserRequest:
    """Mutable administrative attributes for an existing user."""

    role: UserRole | None = None
    is_active: bool | None = None
    display_name: str | None = None


@dataclass(slots=True)
class UserProfile:
    """Sanitized user view returned by API and session endpoints."""

    user_id: str
    username: str
    role: UserRole
    is_active: bool
    created_at: datetime | None = None
    directory_source: str = "local"
