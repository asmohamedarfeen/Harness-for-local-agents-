"""Optional thin local CLI/TUI client module for LocalCodex.

Speaks the exact same FastAPI daemon HTTP/WebSocket ``stream-json`` contract
(plus optional ACP stdio adapter) as the React Web UI per ARCHITECTURE.md
Sections 1, 15, and 16.
"""

from backend.cli.service import CliService

__all__ = ["CliService"]
