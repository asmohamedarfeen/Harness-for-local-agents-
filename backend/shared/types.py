"""Shared enums and strongly typed dataclasses for routing and swarm orchestration."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class EffortLevel(str, Enum):
    """Autonomous reasoning effort tier selected for a task or subtask."""

    LOW = "low"
    MEDIUM = "medium"


class ModelRole(str, Enum):
    """Logical model role decoupled from specific open-weight model identifiers."""

    PLANNER = "planner"
    CODER = "coder"
    VISION = "vision"
    FAST = "fast"
    EMBEDDER = "embedder"


class HardwareBackend(str, Enum):
    """Supported local inference hardware targets."""

    METAL = "metal"
    CUDA = "cuda"
    CPU = "cpu"


class SwapPolicy(str, Enum):
    """VRAM residency strategy for heavy local models."""

    SINGLE_ACTIVE_HEAVY = "single_active_heavy"
    CONCURRENT_RESIDENT = "concurrent_resident"


class AccessMode(str, Enum):
    """Workspace access mode used by the scheduler to separate parallel reads from writes."""

    READ_SAFE = "read_safe"
    MUTATING = "mutating"


class TaskStatus(str, Enum):
    """Execution lifecycle status for a swarm subtask."""

    PENDING = "pending"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    ESCALATED = "escalated"
    TIMED_OUT = "timed_out"


@dataclass(slots=True)
class RoutingDecision:
    """Decision record emitted by the autonomous effort and model router."""

    effort: EffortLevel
    model_role: ModelRole
    model_id: str
    reason: str
    confidence: float
    signals: dict[str, Any] = field(default_factory=dict)
    can_escalate: bool = False
    max_turns: int = 8
    token_budget: int = 4096
    timeout_s: float = 120.0
    escalated_from: EffortLevel | None = None

    def to_dict(self) -> dict[str, Any]:
        """Serialize the routing decision to a JSON-compatible dictionary."""
        return {
            "effort": self.effort.value,
            "model_role": self.model_role.value,
            "model_id": self.model_id,
            "reason": self.reason,
            "confidence": round(self.confidence, 4),
            "signals": dict(self.signals),
            "can_escalate": self.can_escalate,
            "max_turns": self.max_turns,
            "token_budget": self.token_budget,
            "timeout_s": self.timeout_s,
            "escalated_from": self.escalated_from.value if self.escalated_from else None,
        }


@dataclass(slots=True)
class SubtaskSpec:
    """Input specification describing a single unit of work for the swarm."""

    id: str
    prompt: str
    preferred_role: ModelRole | None = None
    effort_hint: EffortLevel | None = None
    attachments: tuple[str, ...] = ()
    access_mode: AccessMode = AccessMode.READ_SAFE
    has_tools: bool = False
    is_complex_override: bool = False
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        """Serialize the subtask specification for diagnostics and event payloads."""
        return {
            "id": self.id,
            "prompt": self.prompt,
            "preferred_role": self.preferred_role.value if self.preferred_role else None,
            "effort_hint": self.effort_hint.value if self.effort_hint else None,
            "attachments": list(self.attachments),
            "access_mode": self.access_mode.value,
            "has_tools": self.has_tools,
            "is_complex_override": self.is_complex_override,
            "metadata": dict(self.metadata),
        }


@dataclass(slots=True)
class SubtaskResult:
    """Outcome produced by a single swarm worker execution."""

    subtask_id: str
    worker_id: str
    status: TaskStatus
    routing: RoutingDecision
    output: Any = None
    error: str | None = None
    attempts: int = 1
    duration_ms: float = 0.0
    escalated: bool = False
    trace_id: str = ""

    def to_dict(self) -> dict[str, Any]:
        """Serialize the subtask result to a JSON-compatible dictionary."""
        return {
            "subtask_id": self.subtask_id,
            "worker_id": self.worker_id,
            "status": self.status.value,
            "routing": self.routing.to_dict(),
            "output": self.output,
            "error": self.error,
            "attempts": self.attempts,
            "duration_ms": round(self.duration_ms, 3),
            "escalated": self.escalated,
            "trace_id": self.trace_id,
        }


@dataclass(slots=True)
class SwarmEvent:
    """Structured event envelope emitted during swarm planning and execution."""

    event: str
    trace_id: str
    task_id: str
    timestamp: str
    worker_id: str | None = None
    payload: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        """Serialize the event envelope for streaming, logging, or audit capture."""
        return {
            "event": self.event,
            "trace_id": self.trace_id,
            "task_id": self.task_id,
            "timestamp": self.timestamp,
            "worker_id": self.worker_id,
            "payload": dict(self.payload),
        }
