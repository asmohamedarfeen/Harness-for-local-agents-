"""Async-safe in-memory swarm event bus with bounded ring buffer for debugging."""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Callable
from typing import Any

from backend.shared.types import SwarmEvent
from backend.shared.utils import utc_now_iso

EventSubscriber = Callable[[SwarmEvent], Any]


class SwarmEventBus:
    """Pub/sub event bus recording structured ``SwarmEvent`` envelopes in memory."""

    def __init__(self, *, max_history: int = 500) -> None:
        self._history: deque[SwarmEvent] = deque(maxlen=max(1, max_history))
        self._subscribers: list[EventSubscriber] = []

    def subscribe(self, callback: EventSubscriber) -> Callable[[], None]:
        """Register a sync or async subscriber and return an unsubscribe callable."""
        self._subscribers.append(callback)

        def _unsubscribe() -> None:
            if callback in self._subscribers:
                self._subscribers.remove(callback)

        return _unsubscribe

    async def emit(
        self,
        event: str,
        *,
        trace_id: str,
        task_id: str,
        worker_id: str | None = None,
        payload: dict[str, Any] | None = None,
    ) -> SwarmEvent:
        """Record an event in history and notify all registered subscribers."""
        envelope = SwarmEvent(
            event=event,
            trace_id=trace_id,
            task_id=task_id,
            timestamp=utc_now_iso(),
            worker_id=worker_id,
            payload=dict(payload) if payload else {},
        )
        self._history.append(envelope)

        for subscriber in list(self._subscribers):
            result = subscriber(envelope)
            if asyncio.iscoroutine(result):
                await result

        return envelope

    async def emit_swarm_started(
        self, *, trace_id: str, task_id: str, payload: dict[str, Any]
    ) -> SwarmEvent:
        """Emit a ``swarm_started`` lifecycle event."""
        return await self.emit(
            "swarm_started", trace_id=trace_id, task_id=task_id, payload=payload
        )

    async def emit_effort_routed(
        self, *, trace_id: str, task_id: str, payload: dict[str, Any]
    ) -> SwarmEvent:
        """Emit an ``effort_routed`` decision event."""
        return await self.emit(
            "effort_routed", trace_id=trace_id, task_id=task_id, payload=payload
        )

    async def emit_worker_spawned(
        self, *, trace_id: str, task_id: str, worker_id: str, payload: dict[str, Any]
    ) -> SwarmEvent:
        """Emit a ``worker_spawned`` event when an isolated worker starts."""
        return await self.emit(
            "worker_spawned",
            trace_id=trace_id,
            task_id=task_id,
            worker_id=worker_id,
            payload=payload,
        )

    async def emit_model_switched(
        self,
        *,
        trace_id: str,
        task_id: str,
        worker_id: str | None,
        payload: dict[str, Any],
    ) -> SwarmEvent:
        """Emit a ``model_switched`` event whenever a heavy model swap occurs."""
        return await self.emit(
            "model_switched",
            trace_id=trace_id,
            task_id=task_id,
            worker_id=worker_id,
            payload=payload,
        )

    async def emit_worker_escalated(
        self, *, trace_id: str, task_id: str, worker_id: str, payload: dict[str, Any]
    ) -> SwarmEvent:
        """Emit a ``worker_escalated`` event on ``LOW -> MEDIUM`` escalation."""
        return await self.emit(
            "worker_escalated",
            trace_id=trace_id,
            task_id=task_id,
            worker_id=worker_id,
            payload=payload,
        )

    async def emit_worker_completed(
        self, *, trace_id: str, task_id: str, worker_id: str, payload: dict[str, Any]
    ) -> SwarmEvent:
        """Emit a ``worker_completed`` event when a worker finishes."""
        return await self.emit(
            "worker_completed",
            trace_id=trace_id,
            task_id=task_id,
            worker_id=worker_id,
            payload=payload,
        )

    async def emit_swarm_aggregated(
        self, *, trace_id: str, task_id: str, payload: dict[str, Any]
    ) -> SwarmEvent:
        """Emit a ``swarm_aggregated`` event once all batches complete."""
        return await self.emit(
            "swarm_aggregated", trace_id=trace_id, task_id=task_id, payload=payload
        )

    def history(self, *, trace_id: str | None = None) -> list[dict[str, Any]]:
        """Export recorded events (optionally filtered by ``trace_id``) as dicts."""
        if trace_id is None:
            return [item.to_dict() for item in self._history]
        return [item.to_dict() for item in self._history if item.trace_id == trace_id]

    def clear(self) -> None:
        """Clear all buffered events."""
        self._history.clear()
