"""Repository protocol for PostgreSQL audit_events and append-only JSONL rollouts."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.audit.schemas import AuditEventInput, AuditEventRecord


@runtime_checkable
class AuditRepository(Protocol):
    """Abstract persistence contract for tamper-evident audit storage.

    TODO(M1): Back with PostgreSQL ``audit_events`` table (hash-chained) and
    append-only ``audit/rollouts/<task_id>.jsonl`` writer.
    """

    def append_event(
        self,
        event: AuditEventInput,
        prev_hash: str,
        event_hash: str,
    ) -> AuditEventRecord:
        """Append a hash-chained event atomically to DB and JSONL rollout."""
        ...

    def list_events(
        self,
        task_id: str | None = None,
        limit: int = 100,
    ) -> list[AuditEventRecord]:
        """Query audit events for governance review or chain verification."""
        ...
