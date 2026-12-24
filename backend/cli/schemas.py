"""Data transfer objects for CLI invocations and stream-json output frames."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

OutputFormat = Literal["tui", "stream-json", "acp-stdio"]


@dataclass(slots=True)
class CliCommandInput:
    """Parsed CLI subcommand targeting the local FastAPI daemon."""

    command: str
    args: list[str] = field(default_factory=list)
    daemon_url: str = "http://127.0.0.1:8000"
    output_format: OutputFormat = "tui"
    permission_mode: str = "request_review"


@dataclass(slots=True)
class CliCommandResult:
    """Exit code and structured output emitted by the thin CLI client."""

    exit_code: int
    events: list[dict[str, Any]] = field(default_factory=list)
    summary: str = ""
