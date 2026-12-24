"""NVIDIA CUDA vLLM V1 adapter stub with XGrammar and prefix-caching metadata."""

from __future__ import annotations

import asyncio
import json
import time
import urllib.error
import urllib.request

from backend.models.adapters.base import AdapterRequest, AdapterResponse, ModelAdapter
from backend.shared.utils import truncate_text


class VLLMAdapter(ModelAdapter):
    """Zero-egress adapter targeting an internal vLLM V1 OpenAI-compatible server."""

    provider_name: str = "vllm"

    def __init__(
        self,
        base_url: str = "http://vllm-text:8000/v1",
        *,
        dry_run: bool = True,
        timeout_s: float = 120.0,
        tool_grammar: str = "xgrammar",
        prefix_caching: bool = True,
    ) -> None:
        super().__init__(base_url, dry_run=dry_run, timeout_s=timeout_s)
        self.tool_grammar = tool_grammar
        self.prefix_caching = prefix_caching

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

    def _http_get_ok(self, url: str) -> bool:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=min(self.timeout_s, 5.0)) as resp:  # noqa: S310
            return 200 <= getattr(resp, "status", 200) < 300

    async def generate(self, request: AdapterRequest) -> AdapterResponse:
        """Send a ``/chat/completions`` request or return a deterministic dry-run stub."""
        start = time.perf_counter()
        self.loaded_models.add(request.model_id)

        if self.dry_run:
            latency_ms = (time.perf_counter() - start) * 1000.0
            summary = truncate_text(request.prompt.strip(), 120)
            return AdapterResponse(
                provider=self.provider_name,
                model_id=request.model_id,
                text=f"[vllm:dry-run model={request.model_id} effort={request.effort.value}] {summary}",
                confidence=0.90,
                tokens_in=max(1, len(request.prompt) // 4),
                tokens_out=36,
                latency_ms=latency_ms,
                dry_run=True,
                raw={
                    "base_url": self.base_url,
                    "tool_grammar": self.tool_grammar,
                    "prefix_caching": self.prefix_caching,
                },
            )

        payload: dict[str, object] = {
            "model": request.model_id,
            "messages": [{"role": "user", "content": request.prompt}],
            "temperature": request.temperature,
            "max_tokens": request.max_tokens,
        }
        try:
            data = await asyncio.to_thread(self._http_post_json, "/chat/completions", payload)
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            raise ConnectionError(
                f"Local vLLM service unavailable at {self.base_url} for model '{request.model_id}': {exc}"
            ) from exc

        latency_ms = (time.perf_counter() - start) * 1000.0
        choices = data.get("choices")
        text = ""
        if isinstance(choices, list) and choices:
            first = choices[0]
            if isinstance(first, dict):
                msg = first.get("message")
                if isinstance(msg, dict):
                    text = str(msg.get("content", ""))

        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        return AdapterResponse(
            provider=self.provider_name,
            model_id=request.model_id,
            text=text,
            confidence=0.88,
            tokens_in=int(usage.get("prompt_tokens", 0) or 0),  # type: ignore[union-attr]
            tokens_out=int(usage.get("completion_tokens", 0) or 0),  # type: ignore[union-attr]
            latency_ms=latency_ms,
            dry_run=False,
            raw={
                "tool_grammar": self.tool_grammar,
                "prefix_caching": self.prefix_caching,
                "response": data,
            },
        )

    async def health_check(self) -> bool:
        """Probe the vLLM server ``/health`` endpoint (or return ``True`` in dry-run mode)."""
        if self.dry_run:
            return True
        root_url = self.base_url[:-3] if self.base_url.endswith("/v1") else self.base_url
        try:
            return await asyncio.to_thread(self._http_get_ok, f"{root_url}/health")
        except (urllib.error.URLError, TimeoutError, OSError):
            return False

    async def unload(self, model_id: str) -> bool:
        """Mark a vLLM model as unloaded in the router's residency tracker."""
        was_loaded = model_id in self.loaded_models
        self.loaded_models.discard(model_id)
        return was_loaded or True
