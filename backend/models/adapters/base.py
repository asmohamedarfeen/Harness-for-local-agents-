"""Abstract base adapter enforcing local-only sovereignty checks for model inference."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any

from backend.core.errors import SovereigntyViolationError
from backend.shared.types import EffortLevel
from backend.shared.utils import is_allowed_local_url


@dataclass(slots=True)
class AdapterRequest:
    """Normalized local inference request passed to any backend adapter."""

    model_id: str
    prompt: str
    effort: EffortLevel = EffortLevel.LOW
    max_tokens: int = 2048
    temperature: float = 0.2
    attachments: tuple[str, ...] = ()
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class AdapterResponse:
    """Normalized response returned from a local inference adapter."""

    provider: str
    model_id: str
    text: str
    confidence: float = 0.85
    tokens_in: int = 0
    tokens_out: int = 0
    latency_ms: float = 0.0
    dry_run: bool = False
    raw: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        """Serialize the adapter response to a JSON-compatible dictionary."""
        return {
            "provider": self.provider,
            "model_id": self.model_id,
            "text": self.text,
            "confidence": round(self.confidence, 4),
            "tokens_in": self.tokens_in,
            "tokens_out": self.tokens_out,
            "latency_ms": round(self.latency_ms, 3),
            "dry_run": self.dry_run,
            "raw": dict(self.raw),
        }


class ModelAdapter(ABC):
    """Abstract base class for sovereign local inference adapters (Ollama, vLLM, etc.)."""

    provider_name: str = "base"

    def __init__(self, base_url: str, *, dry_run: bool = True, timeout_s: float = 60.0) -> None:
        if not is_allowed_local_url(base_url):
            raise SovereigntyViolationError(
                f"Adapter '{self.provider_name}' rejected external base_url: {base_url}",
                context={"provider": self.provider_name, "base_url": base_url},
            )
        self.base_url = base_url.rstrip("/")
        self.dry_run = dry_run
        self.timeout_s = timeout_s
        self.loaded_models: set[str] = set()

    @abstractmethod
    async def generate(self, request: AdapterRequest) -> AdapterResponse:
        """Run a completion request against the local model runtime."""

    @abstractmethod
    async def health_check(self) -> bool:
        """Return ``True`` if the local runtime is reachable or operating in dry-run mode."""

    @abstractmethod
    async def unload(self, model_id: str) -> bool:
        """Request unloading a loaded model to free local unified memory or VRAM."""
