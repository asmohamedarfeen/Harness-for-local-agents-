"""Data transfer objects for zero-egress monitoring and sovereignty proofs."""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(slots=True)
class EgressAttempt:
    """Observed outbound connection event classified as local-allowed or external."""

    destination: str
    port: int
    protocol: str = "tcp"
    allowed: bool = True
    blocked: bool = False
    process_name: str = ""
    timestamp: str = ""


@dataclass(slots=True)
class EgressSnapshot:
    """Live counter snapshot streamed via ``egress_snapshot`` and ``/api/network/status``."""

    external_calls: int = 0
    allowed_local_calls: int = 0
    blocked_attempts: int = 0
    sovereign_ok: bool = True
    active_destinations: list[str] = field(default_factory=list)


@dataclass(slots=True)
class SovereigntyProofReport:
    """Exportable JSONL/JSON proof confirming zero external network calls."""

    generated_at: str
    external_calls: int
    blocked_attempts: int
    allowed_local_endpoints: list[str] = field(default_factory=list)
    audit_chain_hash: str = ""
