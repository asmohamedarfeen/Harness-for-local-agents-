"""Repository protocol for agent sessions, task state, and context checkpoints."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.agent.schemas import TaskSnapshot, TaskState


@runtime_checkable
class AgentRepository(Protocol):
    """Abstract persistence contract for sessions, tasks, and messages.

    TODO(M1): Back with PostgreSQL ``sessions``, ``messages``, and ``tasks``
    tables plus JSONL rollout mirror for crash recovery.
    """

    def create_task(self, snapshot: TaskSnapshot) -> TaskSnapshot:
        """Persist a newly created task record."""
        ...

    def get_task(self, task_id: str) -> TaskSnapshot | None:
        """Retrieve the latest state snapshot for a task."""
        ...

    def update_task_state(
        self,
        task_id: str,
        state: TaskState,
        turn_count: int | None = None,
    ) -> TaskSnapshot:
        """Atomically transition task state in PostgreSQL."""
        ...
