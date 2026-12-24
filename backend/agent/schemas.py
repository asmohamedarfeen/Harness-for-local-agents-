"""Data transfer objects for sessions, tasks, compaction, and stream events."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

PermissionMode = Literal["plan", "request_review", "sandbox_auto", "reviewer"]
TaskState = Literal[
    "CREATED",
    "PLANNING",
    "AWAITING_PLAN_APPROVAL",
    "EXECUTING",
    "COMPACTING",
    "AWAITING_PERMISSION",
    "VERIFYING",
    "PAUSED",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
]


@dataclass(slots=True)
class SessionCreateRequest:
    """Request to open a new workbench session."""

    user_id: str
    title: str
    permission_mode: PermissionMode = "request_review"


@dataclass(slots=True)
class TaskSubmitRequest:
    """Prompt submission payload for ``POST /api/tasks``."""

    session_id: str
    prompt: str
    permission_mode: PermissionMode = "request_review"
    skill_id: str | None = None
    attachment_ids: list[str] = field(default_factory=list)
    max_turns: int = 20


@dataclass(slots=True)
class TaskApprovalRequest:
    """Human decision for ``POST /api/tasks/{id}/approve``."""

    task_id: str
    call_id: str | None = None
    approved: bool = True
    reason: str = ""
    scope: Literal["once", "task"] = "once"


@dataclass(slots=True)
class StreamEvent:
    """Typed WebSocket/SSE envelope matching ARCHITECTURE.md Section 16."""

    event: str
    task_id: str
    payload: dict[str, Any] = field(default_factory=dict)
    trace_id: str | None = None


@dataclass(slots=True)
class TaskSnapshot:
    """Persisted state snapshot for an active or historical agent task."""

    task_id: str
    session_id: str
    state: TaskState
    active_model_role: str = "planner"
    turn_count: int = 0
    tokens_in: int = 0
    tokens_out: int = 0
    pinned_constraints: list[str] = field(default_factory=list)
