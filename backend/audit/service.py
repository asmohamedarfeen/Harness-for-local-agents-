"""Business logic for SHA-256 hash-chained audit logging and verification."""

from __future__ import annotations

import logging

from backend.audit.repository import AuditRepository
from backend.audit.schemas import (
    AuditChainVerification,
    AuditEventInput,
    AuditEventRecord,
)


class AuditService:
    """Records immutable audit events and verifies SHA-256 chain integrity."""

    def __init__(
        self,
        repository: AuditRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def record_event(
        self,
        event: AuditEventInput,
        trace_id: str | None = None,
    ) -> AuditEventRecord:
        """Compute ``event_hash = sha256(prev_hash + canonical_payload)`` and persist."""
        self._logger.debug("audit.record_event requested", extra={"trace_id": trace_id})
        # TODO(M1): Serialize canonical JSON, chain from latest prev_hash, write DB + JSONL.
        raise NotImplementedError("TODO(M1): implement hash-chained audit append")

    def verify_chain(
        self,
        task_id: str | None = None,
        trace_id: str | None = None,
    ) -> AuditChainVerification:
        """Recompute SHA-256 links across stored audit events to detect tampering."""
        self._logger.debug("audit.verify_chain requested", extra={"trace_id": trace_id})
        # TODO(M1): Walk audit_events sequentially and validate every prev_hash link.
        raise NotImplementedError("TODO(M1): implement audit hash-chain verification")
