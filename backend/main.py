"""Backend entrypoint wiring core config, logging, debug tracer, and model router."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.core.config import WorkbenchConfig, load_config
from backend.core.debug import DebugTracer
from backend.core.logging import get_logger
from backend.models.router import ModelRouter
from backend.shared.types import ModelRole


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


@dataclass(slots=True)
class AppContext:
    """Dependency container holding initialized core and model-routing components."""

    config: WorkbenchConfig
    logger: logging.Logger
    tracer: DebugTracer
    model_router: ModelRouter

    def diagnostic_summary(self) -> dict[str, Any]:
        """Return a JSON-serializable startup diagnostic summary."""
        return {
            "service": "localcodex-backend",
            "profile": self.config.hardware.profile,
            "backend": self.config.hardware.backend.value,
            "swap_policy": self.config.hardware.swap_policy.value,
            "max_concurrency": self.config.hardware.max_concurrency,
            "prefix_caching": self.config.hardware.prefix_caching,
            "log_level": self.config.log_level,
            "models": {role.value: spec.model_id for role, spec in self.config.models.items()},
            "router_status": self.model_router.status(),
            "fastapi_available": _is_fastapi_installed(),
        }

    async def check_llm_health(self, role: ModelRole = ModelRole.FAST) -> bool:
        """Check live or dry-run health of the adapter serving ``role``."""
        adapter = self.model_router.get_adapter(role)
        return await adapter.health_check()


def _is_fastapi_installed() -> bool:
    try:
        import fastapi  # type: ignore[import-not-found]  # noqa: F401
    except ImportError:
        return False
    return True


def create_app_context(
    profile: str | None = None,
    *,
    config_path: str | Path | None = None,
    dry_run: bool | None = None,
) -> AppContext:
    """Build a ready-to-use ``AppContext`` for the active hardware profile.

    Set ``LC_DRY_RUN=0`` (or pass ``dry_run=False``) to connect to the live local Ollama daemon.
    """
    resolved_dry_run = _parse_bool_env("LC_DRY_RUN", True) if dry_run is None else dry_run
    config = load_config(profile, config_path=config_path)
    logger = get_logger("localcodex", level=config.log_level)
    tracer = DebugTracer()
    model_router = ModelRouter(
        config,
        logger=get_logger("localcodex.router", level=config.log_level),
        dry_run=resolved_dry_run,
    )
    return AppContext(
        config=config,
        logger=logger,
        tracer=tracer,
        model_router=model_router,
    )


def main() -> int:
    """Print startup diagnostics and LLM health for the selected hardware profile."""
    ctx = create_app_context()
    summary = ctx.diagnostic_summary()
    summary["llm_healthy"] = asyncio.run(ctx.check_llm_health())
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
