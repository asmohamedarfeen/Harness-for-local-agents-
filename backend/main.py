"""Backend entrypoint wiring core config, logging, debug tracer, and model router."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.core.config import WorkbenchConfig, load_config
from backend.core.debug import DebugTracer
from backend.core.logging import get_logger
from backend.models.router import ModelRouter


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
    dry_run: bool = True,
) -> AppContext:
    """Build a ready-to-use ``AppContext`` for the active hardware profile."""
    config = load_config(profile, config_path=config_path)
    logger = get_logger("localcodex", level=config.log_level)
    tracer = DebugTracer()
    model_router = ModelRouter(
        config,
        logger=get_logger("localcodex.router", level=config.log_level),
        dry_run=dry_run,
    )
    return AppContext(
        config=config,
        logger=logger,
        tracer=tracer,
        model_router=model_router,
    )


def main() -> int:
    """Print startup diagnostics for the selected hardware profile."""
    ctx = create_app_context()
    print(json.dumps(ctx.diagnostic_summary(), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
