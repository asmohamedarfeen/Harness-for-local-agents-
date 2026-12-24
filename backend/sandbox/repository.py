"""Repository protocol for Shadow Git checkpoints and sandbox run metadata."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.sandbox.schemas import ShadowCheckpoint


@runtime_checkable
class SandboxRepository(Protocol):
    """Abstract persistence contract for task workspace checkpoints.

    TODO(M1): Back checkpoint metadata with PostgreSQL ``checkpoints`` table
    synchronized with per-task ``.shadow_git/`` commits.
    """

    def save_checkpoint(self, checkpoint: ShadowCheckpoint) -> ShadowCheckpoint:
        """Record a Shadow Git snapshot before a mutating tool batch."""
        ...

    def list_checkpoints(self, task_id: str) -> list[ShadowCheckpoint]:
        """List chronological checkpoints available for diff or rollback."""
        ...
