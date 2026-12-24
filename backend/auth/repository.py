"""Repository protocol for local authentication and RBAC lookup."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.auth.schemas import AuthRecord


@runtime_checkable
class AuthRepository(Protocol):
    """Abstract persistence contract for user credentials and revoked tokens.

    TODO(M1): Back with PostgreSQL ``users`` table and local token-revocation
    store via asyncpg/SQLAlchemy.
    """

    def get_by_username(self, username: str) -> AuthRecord | None:
        """Fetch an active authentication record by unique username."""
        ...

    def record_login_attempt(
        self,
        username: str,
        success: bool,
        trace_id: str | None = None,
    ) -> None:
        """Persist login outcome for security audit correlation."""
        ...
