"""Business logic for zero-egress monitoring and sovereignty proof generation."""

from __future__ import annotations

import logging

from backend.network_monitor.repository import NetworkMonitorRepository
from backend.network_monitor.schemas import EgressSnapshot, SovereigntyProofReport


class NetworkMonitorService:
    """Monitors outbound endpoints and proves zero external egress."""

    def __init__(
        self,
        repository: NetworkMonitorRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def get_status(self, trace_id: str | None = None) -> EgressSnapshot:
        """Return live zero-egress counters and active loopback destinations."""
        self._logger.debug("network_monitor.get_status requested", extra={"trace_id": trace_id})
        # TODO(M1): Inspect psutil/socket table + container stats and assert external_calls == 0.
        raise NotImplementedError("TODO(M1): implement live zero-egress status monitor")

    def export_proof(self, trace_id: str | None = None) -> SovereigntyProofReport:
        """Generate a signed/hashed sovereignty proof bundle for auditors."""
        self._logger.debug("network_monitor.export_proof requested", extra={"trace_id": trace_id})
        # TODO(M1): Aggregate session egress counters with audit hash-chain digest.
        raise NotImplementedError("TODO(M1): implement exportable sovereignty proof")
