"""Typed exception hierarchy with structured serialization for debugging and APIs."""

from __future__ import annotations

from typing import Any


class WorkbenchError(Exception):
    """Base exception for all structured workbench errors."""

    default_code: str = "WORKBENCH_ERROR"

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        context: dict[str, Any] | None = None,
        cause: BaseException | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code or self.default_code
        self.context: dict[str, Any] = dict(context) if context else {}
        self.cause = cause
        if cause is not None:
            self.__cause__ = cause

    def to_dict(self) -> dict[str, Any]:
        """Serialize the error into a deterministic debug/API payload."""
        return {
            "error_type": type(self).__name__,
            "code": self.code,
            "message": self.message,
            "context": dict(self.context),
            "cause": f"{type(self.cause).__name__}: {self.cause}" if self.cause else None,
        }


class ConfigurationError(WorkbenchError):
    """Raised when configuration loading or validation fails."""

    default_code = "CONFIGURATION_ERROR"


class SovereigntyViolationError(WorkbenchError):
    """Raised when a URL or runtime setting violates zero-egress local-only policy."""

    default_code = "SOVEREIGNTY_VIOLATION"


class ModelRoutingError(WorkbenchError):
    """Raised when no suitable local model or adapter can satisfy a routing request."""

    default_code = "MODEL_ROUTING_ERROR"


class ModelSwapError(WorkbenchError):
    """Raised when unloading or loading a local model during VRAM swapping fails."""

    default_code = "MODEL_SWAP_ERROR"


class SwarmExecutionError(WorkbenchError):
    """Raised when swarm planning or execution encounters an unrecoverable failure."""

    default_code = "SWARM_EXECUTION_ERROR"


class WorkerTimeoutError(WorkbenchError):
    """Raised when an isolated swarm worker exceeds its assigned timeout budget."""

    default_code = "WORKER_TIMEOUT"
