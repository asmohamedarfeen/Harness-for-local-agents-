"""Autonomous effort routing, VRAM-aware model routing, and local inference adapters."""

from __future__ import annotations

from backend.models.adapters import (
    AdapterRequest,
    AdapterResponse,
    ModelAdapter,
    OllamaAdapter,
    VLLMAdapter,
)
from backend.models.effort_router import EffortAutoRouter
from backend.models.router import ModelRouter

__all__ = [
    "AdapterRequest",
    "AdapterResponse",
    "EffortAutoRouter",
    "ModelAdapter",
    "ModelRouter",
    "OllamaAdapter",
    "VLLMAdapter",
]
