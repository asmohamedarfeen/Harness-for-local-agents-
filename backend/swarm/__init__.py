"""Hardware-aware parallel swarm engine with event streaming and auto-escalation."""

from __future__ import annotations

from backend.swarm.events import SwarmEventBus
from backend.swarm.orchestrator import SwarmOrchestrator, SwarmRunReport
from backend.swarm.scheduler import ExecutionBatch, SwarmScheduler
from backend.swarm.worker import SwarmWorker, WorkerExecutor

__all__ = [
    "ExecutionBatch",
    "SwarmEventBus",
    "SwarmOrchestrator",
    "SwarmRunReport",
    "SwarmScheduler",
    "SwarmWorker",
    "WorkerExecutor",
]
