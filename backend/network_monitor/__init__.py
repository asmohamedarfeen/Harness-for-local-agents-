"""Live zero-egress monitor and sovereignty proof module.

Continuously tracks outbound sockets/connections, verifies ``external_calls == 0``,
logs allowed loopback/internal service traffic, and exports sovereignty proof
snapshots per ARCHITECTURE.md Section 13 and PRD FR-32.
"""

from backend.network_monitor.service import NetworkMonitorService

__all__ = ["NetworkMonitorService"]
