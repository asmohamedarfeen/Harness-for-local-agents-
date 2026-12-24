"""Repository protocol for tool call logs, policy rules, and hook trust hashes."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.tools.schemas import ToolDescriptor, ToolExecutionResult


@runtime_checkable
class ToolRepository(Protocol):
    """Abstract persistence contract for tool catalog metadata and call records.

    TODO(M1): Back tool call persistence with PostgreSQL ``tool_calls`` table
    and load policy/hook hashes from ``config/policy.yaml`` and ``.hook-trust``.
    """

    def list_catalog(self, eager_only: bool = False) -> list[ToolDescriptor]:
        """Return eager core tools or the full registered tool catalog."""
        ...

    def get_tool_schema(self, tool_name: str) -> ToolDescriptor | None:
        """Load the full schema for a lazy MCP tool."""
        ...

    def save_tool_call(self, task_id: str, result: ToolExecutionResult) -> None:
        """Persist tool invocation telemetry and output artifact reference."""
        ...
