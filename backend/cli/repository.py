"""Repository protocol for local CLI configuration and session token cache."""

from __future__ import annotations

from typing import Protocol, runtime_checkable


@runtime_checkable
class CliRepository(Protocol):
    """Abstract persistence contract for local CLI profile and daemon URL config.

    TODO(M3): Back with local ``~/.localcodex/`` state file (loopback URL and
    short-lived session token; never store plaintext secrets in repo).
    """

    def load_daemon_url(self) -> str:
        """Return configured loopback FastAPI daemon base URL."""
        ...

    def load_cached_token(self) -> str | None:
        """Return local JWT if present and unexpired."""
        ...
