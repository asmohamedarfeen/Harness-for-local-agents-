"""Local Ollama adapter for Apple Silicon Metal, Windows/Linux CUDA, and CPU deployments."""

from __future__ import annotations

import asyncio
import json
import time
import urllib.error
import urllib.request

from backend.models.adapters.base import AdapterRequest, AdapterResponse, ModelAdapter
from backend.shared.utils import truncate_text


class OllamaAdapter(ModelAdapter):
    """Zero-telemetry adapter targeting a local Ollama daemon (``127.0.0.1:11434``)."""

    provider_name: str = "ollama"

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:11434",
        *,
        dry_run: bool = True,
        timeout_s: float = 120.0,
        tool_grammar: str = "gbnf",
    ) -> None:
        super().__init__(base_url, dry_run=dry_run, timeout_s=timeout_s)
        self.tool_grammar = tool_grammar

    def _http_post_json(self, path: str, payload: dict[str, object]) -> dict[str, object]:
        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:  # noqa: S310
            return json.loads(resp.read().decode("utf-8"))

    def _http_get_ok(self, path: str) -> bool:
        req = urllib.request.Request(f"{self.base_url}{path}", method="GET")
        with urllib.request.urlopen(req, timeout=min(self.timeout_s, 5.0)) as resp:  # noqa: S310
            return 200 <= getattr(resp, "status", 200) < 300

    def _build_generate_payload(self, request: AdapterRequest) -> dict[str, object]:
        """Build an Ollama ``/api/generate`` payload with vision, thinking, and context options."""
        options: dict[str, object] = {
            "temperature": request.temperature,
            "num_predict": request.max_tokens,
        }
        num_ctx = request.metadata.get("num_ctx") or request.metadata.get("context_limit")
        if num_ctx is not None:
            options["num_ctx"] = int(num_ctx)

        payload: dict[str, object] = {
            "model": request.model_id,
            "prompt": request.prompt,
            "stream": False,
            "options": options,
        }
        if request.attachments:
            payload["images"] = list(request.attachments)
        if "think" in request.metadata and request.metadata["think"] is not None:
            payload["think"] = bool(request.metadata["think"])
        return payload

    async def generate(self, request: AdapterRequest) -> AdapterResponse:
        """Execute a generation request or return a deterministic dry-run stub response."""
        start = time.perf_counter()
        self.loaded_models.add(request.model_id)

        if self.dry_run:
            latency_ms = (time.perf_counter() - start) * 1000.0
            summary = truncate_text(request.prompt.strip(), 120)
            effort = request.metadata.get("effort", "medium")
            effort_label = getattr(effort, "value", str(effort))
            return AdapterResponse(
                provider=self.provider_name,
                model_id=request.model_id,
                text=f"[ollama:dry-run model={request.model_id} effort={effort_label}] {summary}",
                confidence=0.88,
                tokens_in=max(1, len(request.prompt) // 4),
                tokens_out=32,
                latency_ms=latency_ms,
                dry_run=True,
                raw={"base_url": self.base_url, "tool_grammar": self.tool_grammar},
            )

        payload = self._build_generate_payload(request)
        try:
            data = await asyncio.to_thread(self._http_post_json, "/api/generate", payload)
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            raise ConnectionError(
                f"Local Ollama service unavailable at {self.base_url} "
                f"for model '{request.model_id}': {exc}"
            ) from exc

        latency_ms = (time.perf_counter() - start) * 1000.0
        text = str(data.get("response", ""))
        return AdapterResponse(
            provider=self.provider_name,
            model_id=request.model_id,
            text=text,
            confidence=0.85,
            tokens_in=int(data.get("prompt_eval_count", 0) or 0),
            tokens_out=int(data.get("eval_count", 0) or 0),
            latency_ms=latency_ms,
            dry_run=False,
            raw=data,
        )

    async def embed(self, model_id: str, prompt: str) -> list[float]:
        """Generate an embedding vector via Ollama ``/api/embeddings``."""
        if self.dry_run:
            return [0.0] * 768
        try:
            data = await asyncio.to_thread(
                self._http_post_json,
                "/api/embeddings",
                {"model": model_id, "prompt": prompt},
            )
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            raise ConnectionError(
                f"Local Ollama embeddings unavailable at {self.base_url} "
                f"for model '{model_id}': {exc}"
            ) from exc
        raw_vec = data.get("embedding", [])
        return [float(x) for x in raw_vec] if isinstance(raw_vec, list) else []

    async def health_check(self) -> bool:
        """Check whether the local Ollama daemon responds on ``/api/tags``."""
        if self.dry_run:
            return True
        try:
            return await asyncio.to_thread(self._http_get_ok, "/api/tags")
        except (urllib.error.URLError, TimeoutError, OSError):
            return False

    async def unload(self, model_id: str) -> bool:
        """Unload a model from Metal/RAM by sending ``keep_alive=0`` in live mode."""
        was_loaded = model_id in self.loaded_models
        self.loaded_models.discard(model_id)
        if self.dry_run:
            return was_loaded or True

        try:
            await asyncio.to_thread(
                self._http_post_json,
                "/api/generate",
                {"model": model_id, "prompt": "", "keep_alive": 0, "stream": False},
            )
            return True
        except (urllib.error.URLError, TimeoutError, OSError):
            return False
