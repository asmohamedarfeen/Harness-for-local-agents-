"""Tool registry, deny-first policy evaluator, and read/write scheduler."""

from __future__ import annotations

import logging

from backend.tools.repository import ToolRepository
from backend.tools.schemas import (
    ToolCallRequest,
    ToolDescriptor,
    ToolExecutionResult,
    ToolPolicyDecision,
)


class ToolService:
    """Manages lazy MCP loading, SHA-256 hook verification, and batch execution."""

    def __init__(
        self,
        repository: ToolRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def get_eager_catalog(self) -> list[ToolDescriptor]:
        """Return the 6 eager core tools injected into the static prompt prefix."""
        return self._repository.list_catalog(eager_only=True)

    def load_lazy_schema(
        self,
        tool_name: str,
        trace_id: str | None = None,
    ) -> ToolDescriptor:
        """Resolve and cache an on-demand MCP tool schema."""
        self._logger.debug("tools.load_lazy_schema", extra={"trace_id": trace_id})
        # TODO(M1): Verify MCP server registration and return full JSON schema.
        raise NotImplementedError("TODO(M1): implement lazy MCP schema loader")

    def evaluate_policy(
        self,
        call: ToolCallRequest,
        trace_id: str | None = None,
    ) -> ToolPolicyDecision:
        """Evaluate Hooks -> DENY -> ASK -> Role/Mode -> ALLOW hierarchy."""
        self._logger.debug("tools.evaluate_policy", extra={"trace_id": trace_id})
        # TODO(M1): Evaluate config/policy.yaml deny-first rules and .hook-trust SHA-256.
        raise NotImplementedError("TODO(M1): implement deny-first policy gate")

    def execute_batch(
        self,
        calls: list[ToolCallRequest],
        trace_id: str | None = None,
    ) -> list[ToolExecutionResult]:
        """Run READ_SAFE calls concurrently and MUTATING calls serially with workspace lock."""
        self._logger.debug("tools.execute_batch", extra={"trace_id": trace_id})
        # TODO(M1): Partition READ_SAFE vs MUTATING, snapshot Shadow Git, and invoke sandboxed MCPs.
        raise NotImplementedError("TODO(M1): implement read-parallel/write-serial tool scheduler")
