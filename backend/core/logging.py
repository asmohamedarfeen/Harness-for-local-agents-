"""Structured JSON logger with contextvars trace binding and zero external dependencies."""

from __future__ import annotations

import contextvars
import json
import logging
import os
import sys
from contextlib import contextmanager
from typing import Any, Iterator

from backend.shared.utils import utc_now_iso

_trace_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "localcodex_trace_id", default=None
)
_task_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "localcodex_task_id", default=None
)
_worker_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "localcodex_worker_id", default=None
)


class JsonLogFormatter(logging.Formatter):
    """Format log records as single-line JSON enriched with active trace context."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "timestamp": utc_now_iso(),
            "level": record.levelname,
            "logger": record.name,
            "event": getattr(record, "event_name", record.getMessage()),
            "message": record.getMessage(),
            "trace_id": _trace_id_var.get(),
            "task_id": _task_id_var.get(),
            "worker_id": _worker_id_var.get(),
        }

        event_fields = getattr(record, "event_fields", None)
        if isinstance(event_fields, dict) and event_fields:
            payload["fields"] = event_fields

        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)

        return json.dumps(payload, default=str, ensure_ascii=False)


def _resolve_log_level(level: str | int | None = None) -> int:
    if isinstance(level, int):
        return level
    raw = (level or os.getenv("LOCALCODEX_LOG_LEVEL") or "INFO").upper().strip()
    return getattr(logging, raw, logging.INFO)


def get_logger(name: str = "localcodex", *, level: str | int | None = None) -> logging.Logger:
    """Return a structured JSON logger configured once per logger name."""
    logger = logging.getLogger(name)
    target_level = _resolve_log_level(level)

    if not getattr(logger, "_localcodex_configured", False):
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(JsonLogFormatter())
        logger.addHandler(handler)
        logger.propagate = False
        logger._localcodex_configured = True  # type: ignore[attr-defined]

    logger.setLevel(target_level)
    return logger


def get_trace_context() -> dict[str, str | None]:
    """Return the currently bound trace, task, and worker identifiers."""
    return {
        "trace_id": _trace_id_var.get(),
        "task_id": _task_id_var.get(),
        "worker_id": _worker_id_var.get(),
    }


@contextmanager
def bind_trace_context(
    *,
    trace_id: str | None = None,
    task_id: str | None = None,
    worker_id: str | None = None,
) -> Iterator[dict[str, str | None]]:
    """Temporarily bind ``trace_id``, ``task_id``, and ``worker_id`` for structured logs."""
    tokens: list[tuple[contextvars.ContextVar[str | None], contextvars.Token[str | None]]] = []
    if trace_id is not None:
        tokens.append((_trace_id_var, _trace_id_var.set(trace_id)))
    if task_id is not None:
        tokens.append((_task_id_var, _task_id_var.set(task_id)))
    if worker_id is not None:
        tokens.append((_worker_id_var, _worker_id_var.set(worker_id)))

    try:
        yield get_trace_context()
    finally:
        for var, token in reversed(tokens):
            var.reset(token)


def log_event(
    logger: logging.Logger,
    event: str,
    *,
    level: int = logging.INFO,
    message: str | None = None,
    **fields: Any,
) -> None:
    """Emit a structured JSON log event with arbitrary key/value metadata."""
    logger.log(
        level,
        message or event,
        extra={"event_name": event, "event_fields": fields},
    )
