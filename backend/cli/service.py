"""Thin CLI/TUI client service speaking to the local FastAPI daemon."""

from __future__ import annotations

import logging

from backend.cli.repository import CliRepository
from backend.cli.schemas import CliCommandInput, CliCommandResult


class CliService:
    """Dispatches terminal commands to the FastAPI daemon over loopback HTTP/WS."""

    def __init__(
        self,
        repository: CliRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def execute_command(
        self,
        command_input: CliCommandInput,
        trace_id: str | None = None,
    ) -> CliCommandResult:
        """Dispatch a CLI subcommand to the local daemon and stream typed events."""
        self._logger.debug("cli.execute_command requested", extra={"trace_id": trace_id})
        # TODO(M3): Implement HTTP/WebSocket stream-json client + optional ACP stdio adapter.
        raise NotImplementedError("TODO(M3): implement thin CLI daemon client")
