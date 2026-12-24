"""Orchestration service for the inner Agent Loop and outer Harness Loop."""

from __future__ import annotations

import logging

from backend.agent.repository import AgentRepository
from backend.agent.schemas import (
    SessionCreateRequest,
    TaskApprovalRequest,
    TaskSnapshot,
    TaskSubmitRequest,
)


class AgentService:
    """Coordinates prompt context assembly, loop turns, compaction, and approvals."""

    def __init__(
        self,
        repository: AgentRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def create_session(
        self,
        request: SessionCreateRequest,
        trace_id: str | None = None,
    ) -> str:
        """Create a persisted workbench session and return its ID."""
        self._logger.debug("agent.create_session requested", extra={"trace_id": trace_id})
        # TODO(M1): Persist session in PostgreSQL and initialize task workspace dir.
        raise NotImplementedError("TODO(M1): implement session creation")

    def submit_task(
        self,
        request: TaskSubmitRequest,
        trace_id: str | None = None,
    ) -> TaskSnapshot:
        """Start an async agent task with static prefix context and loop guards."""
        self._logger.debug("agent.submit_task requested", extra={"trace_id": trace_id})
        # TODO(M1): Wire Agent Loop, Model Router, 3-tier compactor, and Harness gate.
        raise NotImplementedError("TODO(M1): implement async agent loop execution")

    def handle_approval(
        self,
        request: TaskApprovalRequest,
        trace_id: str | None = None,
    ) -> TaskSnapshot:
        """Resume or deny a paused plan or ASK-gated tool batch."""
        self._logger.debug("agent.handle_approval requested", extra={"trace_id": trace_id})
        # TODO(M1): Resume paused task state machine and emit stream event.
        raise NotImplementedError("TODO(M1): implement approval continuation")
