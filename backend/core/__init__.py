"""Core configuration, errors, structured logging, and debug tracing primitives."""

from __future__ import annotations

from backend.core.config import (
    HardwareConfig,
    ModelSpec,
    WorkbenchConfig,
    available_profiles,
    load_config,
)
from backend.core.debug import DebugSpan, DebugTracer, trace_span
from backend.core.errors import (
    ConfigurationError,
    ModelRoutingError,
    ModelSwapError,
    SovereigntyViolationError,
    WorkbenchError,
)
from backend.core.logging import bind_trace_context, get_logger, log_event

__all__ = [
    "ConfigurationError",
    "DebugSpan",
    "DebugTracer",
    "HardwareConfig",
    "ModelRoutingError",
    "ModelSpec",
    "ModelSwapError",
    "SovereigntyViolationError",
    "WorkbenchConfig",
    "WorkbenchError",
    "available_profiles",
    "bind_trace_context",
    "get_logger",
    "load_config",
    "log_event",
    "trace_span",
]
