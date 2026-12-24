"""Lightweight in-memory span tracer for debugging parallel swarm runs and model switches."""

from __future__ import annotations

import contextvars
import time
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Iterator

from backend.shared.utils import new_id, utc_now_iso

_active_span_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "localcodex_active_span_id", default=None
)


@dataclass(slots=True)
class DebugSpan:
    """Single timing span capturing parent/child lineage, metadata, and error state."""

    span_id: str
    name: str
    trace_id: str = ""
    parent_span_id: str | None = None
    started_at: str = ""
    ended_at: str = ""
    duration_ms: float = 0.0
    status: str = "running"
    metadata: dict[str, Any] = field(default_factory=dict)
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """Serialize this span into a plain dictionary."""
        return {
            "span_id": self.span_id,
            "name": self.name,
            "trace_id": self.trace_id,
            "parent_span_id": self.parent_span_id,
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "duration_ms": round(self.duration_ms, 3),
            "status": self.status,
            "metadata": dict(self.metadata),
            "error": self.error,
        }


class DebugTracer:
    """Bounded in-memory collector of ``DebugSpan`` objects."""

    def __init__(self, *, max_spans: int = 512) -> None:
        self._spans: deque[DebugSpan] = deque(maxlen=max(1, max_spans))

    def record(self, span: DebugSpan) -> DebugSpan:
        """Store a completed or in-progress span in the ring buffer."""
        self._spans.append(span)
        return span

    def clear(self) -> None:
        """Remove all recorded spans."""
        self._spans.clear()

    def to_list(self) -> list[dict[str, Any]]:
        """Export recorded spans in insertion order as JSON-compatible dictionaries."""
        return [span.to_dict() for span in self._spans]

    def spans_for_trace(self, trace_id: str) -> list[dict[str, Any]]:
        """Return all serialized spans associated with a specific ``trace_id``."""
        return [span.to_dict() for span in self._spans if span.trace_id == trace_id]


@contextmanager
def trace_span(
    tracer: DebugTracer | None,
    name: str,
    *,
    trace_id: str = "",
    metadata: dict[str, Any] | None = None,
) -> Iterator[DebugSpan]:
    """Context manager recording elapsed wall time, lineage, and errors for a step."""
    parent_span_id = _active_span_var.get()
    span = DebugSpan(
        span_id=new_id("span"),
        name=name,
        trace_id=trace_id,
        parent_span_id=parent_span_id,
        started_at=utc_now_iso(),
        metadata=dict(metadata) if metadata else {},
    )
    token = _active_span_var.set(span.span_id)
    start_perf = time.perf_counter()

    try:
        yield span
        span.status = "ok"
    except BaseException as exc:
        span.status = "error"
        span.error = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        span.duration_ms = (time.perf_counter() - start_perf) * 1000.0
        span.ended_at = utc_now_iso()
        _active_span_var.reset(token)
        if tracer is not None:
            tracer.record(span)
