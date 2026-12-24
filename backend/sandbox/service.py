"""Business logic for zero-egress container runs and Shadow Git rollback."""

from __future__ import annotations

import logging

from backend.sandbox.repository import SandboxRepository
from backend.sandbox.schemas import (
    SandboxExecRequest,
    SandboxExecResult,
    ShadowCheckpoint,
)


class SandboxService:
    """Enforces ``--network none`` execution and manages ``.shadow_git/`` undo points."""

    def __init__(
        self,
        repository: SandboxRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def execute_isolated(
        self,
        request: SandboxExecRequest,
        trace_id: str | None = None,
    ) -> SandboxExecResult:
        """Run code or commands inside a read-only, ``--network none`` sandbox."""
        self._logger.debug("sandbox.execute_isolated requested", extra={"trace_id": trace_id})
        # TODO(M2): Dispatch to Docker sandbox-worker (--cap-drop ALL, no-new-privileges).
        raise NotImplementedError("TODO(M2): implement zero-egress sandbox execution")

    def create_checkpoint(
        self,
        task_id: str,
        workspace_path: str,
        label: str,
        trace_id: str | None = None,
    ) -> ShadowCheckpoint:
        """Commit workspace state to ``.shadow_git/`` prior to mutating tools."""
        self._logger.debug("sandbox.create_checkpoint requested", extra={"trace_id": trace_id})
        # TODO(M1): Initialize/commit hidden .shadow_git repo without touching user .git.
        raise NotImplementedError("TODO(M1): implement Shadow Git checkpoint creation")

    def rollback_checkpoint(
        self,
        task_id: str,
        checkpoint_id: str,
        trace_id: str | None = None,
    ) -> ShadowCheckpoint:
        """Restore task workspace files to a prior Shadow Git commit."""
        self._logger.debug("sandbox.rollback_checkpoint requested", extra={"trace_id": trace_id})
        # TODO(M1): Rewind workspace safely and append audit event.
        raise NotImplementedError("TODO(M1): implement Shadow Git rollback")
