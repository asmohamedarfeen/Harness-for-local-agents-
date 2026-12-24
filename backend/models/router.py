"""VRAM-aware local model router coordinating effort routing, adapters, and swaps."""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from collections.abc import Callable
from typing import Any

from backend.core.config import ModelSpec, WorkbenchConfig
from backend.core.errors import ModelRoutingError, ModelSwapError
from backend.core.logging import get_logger, log_event
from backend.models.adapters.base import ModelAdapter
from backend.models.adapters.ollama import OllamaAdapter
from backend.models.adapters.vllm import VLLMAdapter
from backend.models.effort_router import EffortAutoRouter
from backend.shared.types import ModelRole, RoutingDecision, SubtaskSpec, SwapPolicy

ModelSwitchCallback = Callable[[dict[str, Any]], Any]


class ModelRouter:
    """Routes subtasks to local open-weight models while respecting VRAM swap policies."""

    def __init__(
        self,
        config: WorkbenchConfig,
        *,
        effort_router: EffortAutoRouter | None = None,
        adapters: dict[str, ModelAdapter] | None = None,
        logger: logging.Logger | None = None,
        dry_run: bool | None = None,
        on_model_switch: ModelSwitchCallback | None = None,
    ) -> None:
        self.config = config
        self.effort_router = effort_router or EffortAutoRouter(config)
        self.logger = logger or get_logger("localcodex.router", level=config.log_level)
        self.dry_run = config.swarm.dry_run if dry_run is None else dry_run
        self._on_model_switch = on_model_switch

        self._swap_lock = asyncio.Lock()
        self.loaded_heavy_models: list[str] = []
        self.active_model_ids: set[str] = set()
        self.swap_count: int = 0
        self._decision_history: deque[dict[str, Any]] = deque(
            maxlen=max(1, config.swarm.decision_history_size)
        )
        self._adapters: dict[str, ModelAdapter] = (
            dict(adapters) if adapters is not None else self._build_default_adapters()
        )

    def _build_default_adapters(self) -> dict[str, ModelAdapter]:
        """Instantiate local adapters for providers referenced in ``config.models``."""
        registry: dict[str, ModelAdapter] = {}
        for spec in self.config.models.values():
            key = self._adapter_key(spec)
            if key in registry:
                continue
            if spec.provider == "ollama":
                registry[key] = OllamaAdapter(
                    base_url=spec.base_url,
                    dry_run=self.dry_run,
                    timeout_s=self.config.effort.medium_timeout_s,
                    tool_grammar=spec.tool_grammar,
                )
            elif spec.provider in {"vllm", "onnx-cuda"}:
                registry[key] = VLLMAdapter(
                    base_url=spec.base_url,
                    dry_run=self.dry_run,
                    timeout_s=self.config.effort.medium_timeout_s,
                    tool_grammar=spec.tool_grammar,
                    prefix_caching=self.config.hardware.prefix_caching,
                )
            else:
                raise ModelRoutingError(
                    f"Unsupported model provider '{spec.provider}' for role '{spec.role.value}'",
                    context={"provider": spec.provider, "role": spec.role.value},
                )
        return registry

    @staticmethod
    def _adapter_key(spec: ModelSpec) -> str:
        return f"{spec.provider}@{spec.base_url.rstrip('/')}"

    def _find_spec_by_model_id(self, model_id: str) -> ModelSpec | None:
        for spec in self.config.models.values():
            if spec.model_id == model_id:
                return spec
        return None

    def get_adapter(self, role: ModelRole) -> ModelAdapter:
        """Return the adapter instance serving ``role``."""
        spec = self.config.get_model(role)
        key = self._adapter_key(spec)
        if key in self._adapters:
            return self._adapters[key]
        if spec.provider in self._adapters:
            return self._adapters[spec.provider]
        raise ModelRoutingError(
            f"No adapter registered for role '{role.value}' ({key})",
            context={"role": role.value, "provider": spec.provider, "base_url": spec.base_url},
        )

    def route(self, subtask: SubtaskSpec) -> RoutingDecision:
        """Compute and record an autonomous routing decision without swapping models."""
        decision = self.effort_router.decide(subtask)
        self._decision_history.append(
            {"subtask_id": subtask.id, **decision.to_dict()}
        )
        log_event(
            self.logger,
            "effort_routed",
            subtask_id=subtask.id,
            effort=decision.effort.value,
            role=decision.model_role.value,
            model_id=decision.model_id,
            confidence=decision.confidence,
            reason=decision.reason,
        )
        return decision

    async def ensure_loaded(
        self,
        role: ModelRole,
        *,
        reason: str = "dispatch",
    ) -> tuple[ModelSpec, ModelAdapter, list[str]]:
        """Ensure the target model for ``role`` is active, enforcing swap policy atomically.

        Returns ``(spec, adapter, evicted_model_ids)``.
        """
        spec = self.config.get_model(role)
        adapter = self.get_adapter(role)
        evicted: list[str] = []

        async with self._swap_lock:
            already_active = spec.model_id in self.active_model_ids
            if already_active:
                return spec, adapter, evicted

            policy = self.config.hardware.swap_policy
            if policy == SwapPolicy.SINGLE_ACTIVE_HEAVY and spec.is_heavy:
                # Unload any previously resident heavy model before loading the new one.
                for current_id in list(self.loaded_heavy_models):
                    if current_id == spec.model_id:
                        continue
                    current_spec = self._find_spec_by_model_id(current_id)
                    if current_spec is not None:
                        current_adapter = self.get_adapter(current_spec.role)
                        ok = await current_adapter.unload(current_id)
                        if not ok:
                            raise ModelSwapError(
                                f"Failed to unload heavy model '{current_id}' before loading '{spec.model_id}'",
                                context={
                                    "evict_model_id": current_id,
                                    "target_model_id": spec.model_id,
                                },
                            )
                    self.loaded_heavy_models.remove(current_id)
                    self.active_model_ids.discard(current_id)
                    evicted.append(current_id)
                    self.swap_count += 1

            self.active_model_ids.add(spec.model_id)
            if spec.is_heavy and spec.model_id not in self.loaded_heavy_models:
                self.loaded_heavy_models.append(spec.model_id)

            if evicted:
                switch_payload: dict[str, Any] = {
                    "role": role.value,
                    "model_id": spec.model_id,
                    "evicted_model_ids": list(evicted),
                    "swap_count": self.swap_count,
                    "swap_policy": policy.value,
                    "reason": reason,
                }
                log_event(self.logger, "model_switched", **switch_payload)
                if self._on_model_switch is not None:
                    result = self._on_model_switch(switch_payload)
                    if asyncio.iscoroutine(result):
                        await result

        return spec, adapter, evicted

    @property
    def decision_history(self) -> list[dict[str, Any]]:
        """Return a snapshot list of recent routing decisions."""
        return list(self._decision_history)

    def status(self) -> dict[str, Any]:
        """Return a structured diagnostic snapshot of router state."""
        return {
            "profile": self.config.hardware.profile,
            "backend": self.config.hardware.backend.value,
            "swap_policy": self.config.hardware.swap_policy.value,
            "dry_run": self.dry_run,
            "swap_count": self.swap_count,
            "loaded_heavy_models": list(self.loaded_heavy_models),
            "active_model_ids": sorted(self.active_model_ids),
            "registered_adapters": sorted(self._adapters.keys()),
            "decisions_recorded": len(self._decision_history),
        }
