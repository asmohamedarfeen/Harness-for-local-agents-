"""Data transfer objects for tool schemas, policy decisions, and batch scheduling."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

ToolSafetyClass = Literal["read_safe", "mutating"]
PolicyVerdict = Literal["allow", "ask", "deny"]


@dataclass(slots=True)
class ToolDescriptor:
    """Compact tool catalog entry or full lazy-loaded JSON schema."""

    name: str
    summary: str
    safety_class: ToolSafetyClass = "read_safe"
    eager: bool = False
    server_name: str = "builtin"
    json_schema: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class ToolCallRequest:
    """Validated tool call submitted by the Agent Loop to the Harness gate."""

    call_id: str
    task_id: str
    tool_name: str
    arguments: dict[str, Any] = field(default_factory=dict)
    user_role: str = "engineer"
    permission_mode: str = "request_review"
    trace_id: str | None = None


@dataclass(slots=True)
class ToolPolicyDecision:
    """Outcome of the deny-first 6-stage policy pipeline."""

    verdict: PolicyVerdict
    matched_rule: str
    reason: str
    requires_shadow_snapshot: bool = False


@dataclass(slots=True)
class ToolExecutionResult:
    """Normalized observation returned to the Agent Loop."""

    call_id: str
    tool_name: str
    status: Literal["ok", "denied", "error"]
    summary: str
    output_ref: str | None = None
    exit_code: int = 0
    duration_ms: int = 0
