"""Repository protocol for local PostgreSQL user persistence."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.users.schemas import UpdateUserRequest, UserProfile, UserRole


@runtime_checkable
class UserRepository(Protocol):
    """Abstract persistence contract for workbench user accounts.

    TODO(M1): Back with PostgreSQL ``users`` table (see ARCHITECTURE.md Section 14).
    """

    def get_by_id(self, user_id: str) -> UserProfile | None:
        """Load a user profile by UUID."""
        ...

    def list_users(self, limit: int = 100, offset: int = 0) -> list[UserProfile]:
        """List local workbench users for admin governance."""
        ...

    def create_user(
        self,
        username: str,
        password_hash: str,
        role: UserRole,
    ) -> UserProfile:
        """Insert a new local user with salted password hash."""
        ...

    def update_user(self, user_id: str, patch: UpdateUserRequest) -> UserProfile:
        """Update role or activation state for an existing user."""
        ...
