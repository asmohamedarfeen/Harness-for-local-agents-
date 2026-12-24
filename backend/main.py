"""Backend entrypoint wiring core config, logging, routers, and the parallel swarm engine."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.core.config import WorkbenchConfig, load_config
from backend.core.debug import DebugTracer
from backend.core.logging import get_logger
from backend.models.effort_router import EffortAutoRouter
from backend.models.router import ModelRouter
from backend.swarm.events import SwarmEventBus
from backend.swarm.orchestrator import SwarmOrchestrator
from backend.swarm.scheduler import SwarmScheduler


@dataclass(slots=True)
class AppContext:
    """Dependency container holding initialized core, model-routing, and swarm components."""

    config: WorkbenchConfig
    logger: logging.Logger
    tracer: DebugTracer
    event_bus: SwarmEventBus
    effort_router: EffortAutoRouter
    model_router: ModelRouter
    scheduler: SwarmScheduler
    swarm_orchestrator: SwarmOrchestrator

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
            "router_status": self.model_router.status(),
            "fastapi_available": _is_fastapi_installed(),
        }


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
    log_level: str | None = None,
) -> AppContext:
    """Construct and wire all Slice B backend components using pure standard library code."""
    config = load_config(profile=profile, config_path=config_path, log_level=log_level)
    logger = get_logger("localcodex", level=config.log_level)
    tracer = DebugTracer()
    event_bus = SwarmEventBus(max_history=config.swarm.event_history_size)
    effort_router = EffortAutoRouter(config)
    model_router = ModelRouter(
        config,
        effort_router=effort_router,
        logger=logger,
        dry_run=dry_run,
    )
    scheduler = SwarmScheduler(config)
    swarm_orchestrator = SwarmOrchestrator(
        config,
        model_router,
        scheduler=scheduler,
        event_bus=event_bus,
        tracer=tracer,
        logger=logger,
    )
    return AppContext(
        config=config,
        logger=logger,
        tracer=tracer,
        event_bus=event_bus,
        effort_router=effort_router,
        model_router=model_router,
        scheduler=scheduler,
        swarm_orchestrator=swarm_orchestrator,
    )


def main() -> int:
    """Print a clean startup diagnostic summary without requiring FastAPI."""
    ctx = create_app_context()
    summary = ctx.diagnostic_summary()
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
