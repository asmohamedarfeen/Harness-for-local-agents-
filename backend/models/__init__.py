"""VRAM-aware local model router and local inference adapters."""

from __future__ import annotations

from backend.models.adapters import (
    AdapterRequest,
    AdapterResponse,
    ModelAdapter,
    OllamaAdapter,
    VLLMAdapter,
)
from backend.models.router import ModelRouter

__all__ = [
    "AdapterRequest",
    "AdapterResponse",
    "ModelAdapter",
    "ModelRouter",
    "OllamaAdapter",
    "VLLMAdapter",
]
