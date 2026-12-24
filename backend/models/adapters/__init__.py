"""Local-only inference adapter interfaces and provider stubs."""

from __future__ import annotations

from backend.models.adapters.base import AdapterRequest, AdapterResponse, ModelAdapter
from backend.models.adapters.ollama import OllamaAdapter
from backend.models.adapters.vllm import VLLMAdapter

__all__ = [
    "AdapterRequest",
    "AdapterResponse",
    "ModelAdapter",
    "OllamaAdapter",
    "VLLMAdapter",
]
