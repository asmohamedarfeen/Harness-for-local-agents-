"""Repository protocol for egress telemetry snapshots and proof exports."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.network_monitor.schemas import EgressAttempt, EgressSnapshot


@runtime_checkable
class NetworkMonitorRepository(Protocol):
    """Abstract persistence contract for outbound connection telemetry.

    TODO(M1): Back with PostgreSQL/JSONL egress audit stream and OS socket/psutil
    inspection state.
    """

    def record_attempt(self, attempt: EgressAttempt) -> None:
        """Record an observed local or blocked external outbound connection."""
        ...

    def get_latest_snapshot(self) -> EgressSnapshot:
        """Return aggregated egress counters since daemon startup."""
        ...
