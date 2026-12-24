"""Business logic for local user administration and AD/LDAP stubbing."""

from __future__ import annotations

import logging

from backend.users.repository import UserRepository
from backend.users.schemas import CreateUserRequest, UpdateUserRequest, UserProfile


class UserService:
    """Handles CRUD for local RBAC users and future on-prem directory sync."""

    def __init__(
        self,
        repository: UserRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def create_user(
        self,
        request: CreateUserRequest,
        trace_id: str | None = None,
    ) -> UserProfile:
        """Provision a new local account with hashed credentials."""
        self._logger.debug("users.create_user requested", extra={"trace_id": trace_id})
        # TODO(M1): Hash password with argon2/bcrypt and persist via repository.
        raise NotImplementedError("TODO(M1): implement local user provisioning")

    def get_user(self, user_id: str, trace_id: str | None = None) -> UserProfile | None:
        """Fetch user metadata without exposing credential hashes."""
        self._logger.debug("users.get_user requested", extra={"trace_id": trace_id})
        # TODO(M1): Delegate to PostgreSQL UserRepository.
        raise NotImplementedError("TODO(M1): implement user lookup")

    def update_user(
        self,
        user_id: str,
        patch: UpdateUserRequest,
        trace_id: str | None = None,
    ) -> UserProfile:
        """Modify RBAC role or active flag (admin-only)."""
        self._logger.debug("users.update_user requested", extra={"trace_id": trace_id})
        # TODO(M1): Enforce admin role guard and persist update.
        raise NotImplementedError("TODO(M1): implement user update")
