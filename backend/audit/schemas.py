"""Data transfer objects for hash-chained audit events and JSONL rollouts."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

AuditEventType = Literal["auth", "model_call", "tool_call", "egress_check", "artifact"]


@dataclass(slots=True)
class AuditEventInput:
    """Unsealed audit record emitted by control plane or tool workers."""

    event_type: AuditEventType
    user_id: str | None = None
    task_id: str | None = None
    payload: dict[str, Any] = field(default_factory=dict)
    trace_id: str | None = None


@dataclass(slots=True)
class AuditEventRecord:
    """Tamper-evident audit entry linked to ``prev_hash`` via SHA-256."""

    event_id: int
    event_type: AuditEventType
    prev_hash: str
    event_hash: str
    user_id: str | None = None
    task_id: str | None = None
    payload: dict[str, Any] = field(default_factory=dict)
    created_at: str = ""


@dataclass(slots=True)
class AuditChainVerification:
    """Verification report confirming unbroken SHA-256 hash chain integrity."""

    valid: bool
    checked_count: int
    broken_at_event_id: int | None = None
