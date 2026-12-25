"""Zero-dependency configuration loader with built-in hardware profiles and sovereignty checks."""

from __future__ import annotations

import os
import platform
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.core.errors import ConfigurationError, SovereigntyViolationError
from backend.shared.types import HardwareBackend, ModelRole, SwapPolicy
from backend.shared.utils import is_allowed_local_url

_DEFAULT_PROFILE = "metal-24gb"


@dataclass(slots=True)
class ModelSpec:
    """Declarative specification for a single local model bound to a logical role."""

    role: ModelRole
    provider: str
    model_id: str
    base_url: str
    context_limit: int = 16384
    tool_grammar: str = "gbnf"
    supports_vision: bool = False
    supports_tools: bool = True
    vram_gb: float = 0.0
    is_heavy: bool = True
    dimensions: int | None = None
    quant: str | None = None
    tool_call_parser: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """Serialize this model spec for diagnostic output."""
        return {
            "role": self.role.value,
            "provider": self.provider,
            "model_id": self.model_id,
            "base_url": self.base_url,
            "context_limit": self.context_limit,
            "tool_grammar": self.tool_grammar,
            "supports_vision": self.supports_vision,
            "supports_tools": self.supports_tools,
            "vram_gb": self.vram_gb,
            "is_heavy": self.is_heavy,
            "dimensions": self.dimensions,
            "quant": self.quant,
            "tool_call_parser": self.tool_call_parser,
        }


@dataclass(slots=True)
class HardwareConfig:
    """Hardware profile governing backend selection, residency policy, and concurrency."""

    profile: str
    backend: HardwareBackend
    swap_policy: SwapPolicy
    max_concurrency: int = 1
    prefix_caching: bool = False
    memory_budget_gb: float = 24.0

    def to_dict(self) -> dict[str, Any]:
        """Serialize hardware configuration settings."""
        return {
            "profile": self.profile,
            "backend": self.backend.value,
            "swap_policy": self.swap_policy.value,
            "max_concurrency": self.max_concurrency,
            "prefix_caching": self.prefix_caching,
            "memory_budget_gb": self.memory_budget_gb,
        }


@dataclass(slots=True)
class WorkbenchConfig:
    """Top-level validated configuration object shared across the backend."""

    hardware: HardwareConfig
    models: dict[ModelRole, ModelSpec]
    log_level: str = "INFO"

    def get_model(self, role: ModelRole) -> ModelSpec:
        """Look up the configured ``ModelSpec`` for a role or raise ``ConfigurationError``."""
        if role not in self.models:
            raise ConfigurationError(
                f"No model configured for role '{role.value}' in profile '{self.hardware.profile}'",
                context={"profile": self.hardware.profile, "role": role.value},
            )
        return self.models[role]

    def validate(self) -> None:
        """Validate internal-only sovereignty rules and basic numeric constraints."""
        if self.hardware.max_concurrency < 1:
            raise ConfigurationError(
                "hardware.max_concurrency must be >= 1",
                context={"max_concurrency": self.hardware.max_concurrency},
            )
        for role, spec in self.models.items():
            if not is_allowed_local_url(spec.base_url):
                raise SovereigntyViolationError(
                    f"External model URL rejected for role '{role.value}': {spec.base_url}",
                    context={
                        "profile": self.hardware.profile,
                        "role": role.value,
                        "base_url": spec.base_url,
                    },
                )

    def to_dict(self) -> dict[str, Any]:
        """Serialize the full configuration for diagnostic endpoints and CLI startup."""
        return {
            "log_level": self.log_level,
            "hardware": self.hardware.to_dict(),
            "models": {role.value: spec.to_dict() for role, spec in self.models.items()},
        }


def _builtin_profiles() -> dict[str, WorkbenchConfig]:
    """Return built-in profiles aligned with ARCHITECTURE.md hardware tiers."""
    ollama_url = "http://127.0.0.1:11434"
    vllm_text_url = "http://vllm-text:8000/v1"
    vllm_vl_url = "http://vllm-vl:8001/v1"
    ocr_gpu_url = "http://ocr-gpu:8002"

    return {
        "metal-24gb": WorkbenchConfig(
            hardware=HardwareConfig(
                profile="metal-24gb",
                backend=HardwareBackend.METAL,
                swap_policy=SwapPolicy.SINGLE_ACTIVE_HEAVY,
                max_concurrency=1,
                prefix_caching=False,
                memory_budget_gb=24.0,
            ),
            models={
                ModelRole.PLANNER: ModelSpec(
                    role=ModelRole.PLANNER,
                    provider="ollama",
                    model_id="qwen3:14b-q4_K_M",
                    base_url=ollama_url,
                    context_limit=24576,
                    tool_grammar="gbnf",
                    vram_gb=10.5,
                    is_heavy=True,
                ),
                ModelRole.CODER: ModelSpec(
                    role=ModelRole.CODER,
                    provider="ollama",
                    model_id="qwen2.5-coder:14b-q4_K_M",
                    base_url=ollama_url,
                    context_limit=24576,
                    tool_grammar="gbnf",
                    vram_gb=10.0,
                    is_heavy=True,
                ),
                ModelRole.VISION: ModelSpec(
                    role=ModelRole.VISION,
                    provider="ollama",
                    model_id="qwen2.5vl:7b-q4_K_M",
                    base_url=ollama_url,
                    context_limit=16384,
                    tool_grammar="gbnf",
                    supports_vision=True,
                    supports_tools=False,
                    vram_gb=6.5,
                    is_heavy=True,
                ),
                ModelRole.FAST: ModelSpec(
                    role=ModelRole.FAST,
                    provider="ollama",
                    model_id="qwen2.5:3b-instruct-q4_K_M",
                    base_url=ollama_url,
                    context_limit=16384,
                    tool_grammar="gbnf",
                    vram_gb=2.5,
                    is_heavy=False,
                ),
                ModelRole.EMBEDDER: ModelSpec(
                    role=ModelRole.EMBEDDER,
                    provider="ollama",
                    model_id="nomic-embed-text",
                    base_url=ollama_url,
                    context_limit=8192,
                    supports_tools=False,
                    vram_gb=0.4,
                    is_heavy=False,
                    dimensions=768,
                ),
            },
        ),
        "win-cuda-ollama": WorkbenchConfig(
            hardware=HardwareConfig(
                profile="win-cuda-ollama",
                backend=HardwareBackend.CUDA,
                swap_policy=SwapPolicy.SINGLE_ACTIVE_HEAVY,
                max_concurrency=1,
                prefix_caching=True,
                memory_budget_gb=16.0,
            ),
            models={
                ModelRole.PLANNER: ModelSpec(
                    role=ModelRole.PLANNER,
                    provider="ollama",
                    model_id="qwen3:14b-q4_K_M",
                    base_url=ollama_url,
                    context_limit=24576,
                    tool_grammar="gbnf",
                    vram_gb=10.5,
                    is_heavy=True,
                ),
                ModelRole.CODER: ModelSpec(
                    role=ModelRole.CODER,
                    provider="ollama",
                    model_id="qwen2.5-coder:14b-q4_K_M",
                    base_url=ollama_url,
                    context_limit=24576,
                    tool_grammar="gbnf",
                    vram_gb=10.0,
                    is_heavy=True,
                ),
                ModelRole.VISION: ModelSpec(
                    role=ModelRole.VISION,
                    provider="ollama",
                    model_id="qwen2.5vl:7b-q4_K_M",
                    base_url=ollama_url,
                    context_limit=16384,
                    tool_grammar="gbnf",
                    supports_vision=True,
                    supports_tools=False,
                    vram_gb=6.5,
                    is_heavy=True,
                ),
                ModelRole.FAST: ModelSpec(
                    role=ModelRole.FAST,
                    provider="ollama",
                    model_id="qwen2.5:3b-instruct-q4_K_M",
                    base_url=ollama_url,
                    context_limit=16384,
                    tool_grammar="gbnf",
                    vram_gb=2.5,
                    is_heavy=False,
                ),
                ModelRole.EMBEDDER: ModelSpec(
                    role=ModelRole.EMBEDDER,
                    provider="ollama",
                    model_id="nomic-embed-text",
                    base_url=ollama_url,
                    context_limit=8192,
                    supports_tools=False,
                    vram_gb=0.4,
                    is_heavy=False,
                    dimensions=768,
                ),
            },
        ),
        "win-cpu-ollama": WorkbenchConfig(
            hardware=HardwareConfig(
                profile="win-cpu-ollama",
                backend=HardwareBackend.CPU,
                swap_policy=SwapPolicy.SINGLE_ACTIVE_HEAVY,
                max_concurrency=1,
                prefix_caching=False,
                memory_budget_gb=16.0,
            ),
            models={
                ModelRole.PLANNER: ModelSpec(
                    role=ModelRole.PLANNER,
                    provider="ollama",
                    model_id="qwen2.5:7b-instruct-q4_K_M",
                    base_url=ollama_url,
                    context_limit=16384,
                    tool_grammar="gbnf",
                    vram_gb=5.0,
                    is_heavy=True,
                ),
                ModelRole.CODER: ModelSpec(
                    role=ModelRole.CODER,
                    provider="ollama",
                    model_id="qwen2.5-coder:7b-instruct-q4_K_M",
                    base_url=ollama_url,
                    context_limit=16384,
                    tool_grammar="gbnf",
                    vram_gb=5.0,
                    is_heavy=True,
                ),
                ModelRole.VISION: ModelSpec(
                    role=ModelRole.VISION,
                    provider="ollama",
                    model_id="qwen2.5vl:3b-q4_K_M",
                    base_url=ollama_url,
                    context_limit=8192,
                    tool_grammar="gbnf",
                    supports_vision=True,
                    supports_tools=False,
                    vram_gb=3.2,
                    is_heavy=True,
                ),
                ModelRole.FAST: ModelSpec(
                    role=ModelRole.FAST,
                    provider="ollama",
                    model_id="qwen2.5:3b-instruct-q4_K_M",
                    base_url=ollama_url,
                    context_limit=16384,
                    tool_grammar="gbnf",
                    vram_gb=2.5,
                    is_heavy=False,
                ),
                ModelRole.EMBEDDER: ModelSpec(
                    role=ModelRole.EMBEDDER,
                    provider="ollama",
                    model_id="nomic-embed-text",
                    base_url=ollama_url,
                    context_limit=8192,
                    supports_tools=False,
                    vram_gb=0.4,
                    is_heavy=False,
                    dimensions=768,
                ),
            },
        ),
        "cuda-24gb": WorkbenchConfig(
            hardware=HardwareConfig(
                profile="cuda-24gb",
                backend=HardwareBackend.CUDA,
                swap_policy=SwapPolicy.SINGLE_ACTIVE_HEAVY,
                max_concurrency=3,
                prefix_caching=True,
                memory_budget_gb=24.0,
            ),
            models={
                ModelRole.PLANNER: ModelSpec(
                    role=ModelRole.PLANNER,
                    provider="vllm",
                    model_id="Qwen/Qwen3-14B-AWQ",
                    base_url=vllm_text_url,
                    context_limit=32768,
                    tool_grammar="xgrammar",
                    vram_gb=9.5,
                    is_heavy=True,
                    quant="awq",
                    tool_call_parser="hermes",
                ),
                ModelRole.CODER: ModelSpec(
                    role=ModelRole.CODER,
                    provider="vllm",
                    model_id="Qwen/Qwen2.5-Coder-14B-AWQ",
                    base_url=vllm_text_url,
                    context_limit=32768,
                    tool_grammar="xgrammar",
                    vram_gb=9.5,
                    is_heavy=True,
                    quant="awq",
                    tool_call_parser="hermes",
                ),
                ModelRole.VISION: ModelSpec(
                    role=ModelRole.VISION,
                    provider="vllm",
                    model_id="Qwen/Qwen2.5-VL-7B-Instruct-AWQ",
                    base_url=vllm_vl_url,
                    context_limit=16384,
                    tool_grammar="xgrammar",
                    supports_vision=True,
                    supports_tools=False,
                    vram_gb=6.0,
                    is_heavy=True,
                    quant="awq",
                ),
                ModelRole.FAST: ModelSpec(
                    role=ModelRole.FAST,
                    provider="vllm",
                    model_id="Qwen/Qwen2.5-3B-Instruct-AWQ",
                    base_url=vllm_text_url,
                    context_limit=16384,
                    tool_grammar="xgrammar",
                    vram_gb=2.5,
                    is_heavy=False,
                    quant="awq",
                ),
                ModelRole.EMBEDDER: ModelSpec(
                    role=ModelRole.EMBEDDER,
                    provider="onnx-cuda",
                    model_id="BAAI/bge-m3",
                    base_url=ocr_gpu_url,
                    context_limit=8192,
                    supports_tools=False,
                    vram_gb=0.6,
                    is_heavy=False,
                    dimensions=1024,
                ),
            },
        ),
        "cuda-48gb": WorkbenchConfig(
            hardware=HardwareConfig(
                profile="cuda-48gb",
                backend=HardwareBackend.CUDA,
                swap_policy=SwapPolicy.CONCURRENT_RESIDENT,
                max_concurrency=12,
                prefix_caching=True,
                memory_budget_gb=48.0,
            ),
            models={
                ModelRole.PLANNER: ModelSpec(
                    role=ModelRole.PLANNER,
                    provider="vllm",
                    model_id="Qwen/Qwen3-32B-AWQ",
                    base_url=vllm_text_url,
                    context_limit=65536,
                    tool_grammar="xgrammar",
                    vram_gb=19.0,
                    is_heavy=True,
                    quant="awq",
                    tool_call_parser="hermes",
                ),
                ModelRole.CODER: ModelSpec(
                    role=ModelRole.CODER,
                    provider="vllm",
                    model_id="Qwen/Qwen3-32B-AWQ",
                    base_url=vllm_text_url,
                    context_limit=65536,
                    tool_grammar="xgrammar",
                    vram_gb=19.0,
                    is_heavy=True,
                    quant="awq",
                    tool_call_parser="hermes",
                ),
                ModelRole.VISION: ModelSpec(
                    role=ModelRole.VISION,
                    provider="vllm",
                    model_id="Qwen/Qwen2.5-VL-7B-Instruct-AWQ",
                    base_url=vllm_vl_url,
                    context_limit=32768,
                    tool_grammar="xgrammar",
                    supports_vision=True,
                    supports_tools=False,
                    vram_gb=6.0,
                    is_heavy=True,
                    quant="awq",
                ),
                ModelRole.FAST: ModelSpec(
                    role=ModelRole.FAST,
                    provider="vllm",
                    model_id="Qwen/Qwen2.5-7B-Instruct-AWQ",
                    base_url=vllm_text_url,
                    context_limit=32768,
                    tool_grammar="xgrammar",
                    vram_gb=5.0,
                    is_heavy=False,
                    quant="awq",
                ),
                ModelRole.EMBEDDER: ModelSpec(
                    role=ModelRole.EMBEDDER,
                    provider="onnx-cuda",
                    model_id="BAAI/bge-m3",
                    base_url=ocr_gpu_url,
                    context_limit=8192,
                    supports_tools=False,
                    vram_gb=1.2,
                    is_heavy=False,
                    dimensions=1024,
                ),
            },
        ),
        "cuda-80gb": WorkbenchConfig(
            hardware=HardwareConfig(
                profile="cuda-80gb",
                backend=HardwareBackend.CUDA,
                swap_policy=SwapPolicy.CONCURRENT_RESIDENT,
                max_concurrency=24,
                prefix_caching=True,
                memory_budget_gb=80.0,
            ),
            models={
                ModelRole.PLANNER: ModelSpec(
                    role=ModelRole.PLANNER,
                    provider="vllm",
                    model_id="Qwen/Qwen3-32B-FP8",
                    base_url=vllm_text_url,
                    context_limit=65536,
                    tool_grammar="xgrammar",
                    vram_gb=34.0,
                    is_heavy=True,
                    quant="fp8",
                    tool_call_parser="hermes",
                ),
                ModelRole.CODER: ModelSpec(
                    role=ModelRole.CODER,
                    provider="vllm",
                    model_id="Qwen/Qwen3-32B-FP8",
                    base_url=vllm_text_url,
                    context_limit=65536,
                    tool_grammar="xgrammar",
                    vram_gb=34.0,
                    is_heavy=True,
                    quant="fp8",
                    tool_call_parser="hermes",
                ),
                ModelRole.VISION: ModelSpec(
                    role=ModelRole.VISION,
                    provider="vllm",
                    model_id="Qwen/Qwen2.5-VL-7B-Instruct-FP8",
                    base_url=vllm_vl_url,
                    context_limit=32768,
                    tool_grammar="xgrammar",
                    supports_vision=True,
                    supports_tools=False,
                    vram_gb=9.0,
                    is_heavy=True,
                    quant="fp8",
                ),
                ModelRole.FAST: ModelSpec(
                    role=ModelRole.FAST,
                    provider="vllm",
                    model_id="Qwen/Qwen2.5-7B-Instruct-AWQ",
                    base_url=vllm_text_url,
                    context_limit=32768,
                    tool_grammar="xgrammar",
                    vram_gb=5.0,
                    is_heavy=False,
                    quant="awq",
                ),
                ModelRole.EMBEDDER: ModelSpec(
                    role=ModelRole.EMBEDDER,
                    provider="onnx-cuda",
                    model_id="BAAI/bge-m3",
                    base_url=ocr_gpu_url,
                    context_limit=8192,
                    supports_tools=False,
                    vram_gb=1.5,
                    is_heavy=False,
                    dimensions=1024,
                ),
            },
        ),
    }


def detect_default_profile(
    *,
    platform_name: str | None = None,
    machine: str | None = None,
    has_cuda: bool | None = None,
) -> str:
    """Detect the default built-in hardware profile for the current OS and GPU."""
    plat = (sys.platform if platform_name is None else platform_name).lower()
    mach = (platform.machine() if machine is None else machine).lower()

    if has_cuda is None:
        env_cuda = os.getenv("LOCALCODEX_HAS_CUDA")
        if env_cuda is not None:
            normalized = env_cuda.strip().lower()
            if normalized in {"1", "true"}:
                cuda = True
            elif normalized in {"0", "false"}:
                cuda = False
            else:
                cuda = shutil.which("nvidia-smi") is not None
        else:
            cuda = shutil.which("nvidia-smi") is not None
    else:
        cuda = has_cuda

    if plat == "darwin" and mach in {"arm64", "aarch64"}:
        return "metal-24gb"
    if plat.startswith("win"):
        return "win-cuda-ollama" if cuda else "win-cpu-ollama"
    if cuda:
        return "cuda-24gb"
    return _DEFAULT_PROFILE


def available_profiles() -> tuple[str, ...]:
    """Return the names of all built-in hardware profiles."""
    return tuple(_builtin_profiles().keys())


def _parse_scalar(raw: str) -> Any:
    value = raw.strip()
    if value in {"", "null", "Null", "NULL", "~"}:
        return None
    if value in {"true", "True", "TRUE"}:
        return True
    if value in {"false", "False", "FALSE"}:
        return False
    if (value.startswith('"') and value.endswith('"')) or (
        value.startswith("'") and value.endswith("'")
    ):
        return value[1:-1]
    try:
        return int(value)
    except ValueError:
        pass
    try:
        return float(value)
    except ValueError:
        return value


def _strip_inline_comment(line: str) -> str:
    in_single = False
    in_double = False
    for idx, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx].rstrip()
    return line.rstrip()


def _parse_minimal_yaml(text: str) -> dict[str, Any]:
    """Parse a deterministic indentation-based YAML mapping subset without ``eval``."""
    root: dict[str, Any] = {}
    stack: list[tuple[int, dict[str, Any]]] = [(-1, root)]

    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        cleaned = _strip_inline_comment(raw_line)
        if not cleaned.strip():
            continue
        if "\t" in cleaned[: len(cleaned) - len(cleaned.lstrip())]:
            raise ConfigurationError(
                f"Tab indentation is not supported in minimal YAML at line {line_no}"
            )
        indent = len(cleaned) - len(cleaned.lstrip(" "))
        content = cleaned.strip()
        if ":" not in content:
            raise ConfigurationError(
                f"Expected 'key: value' mapping entry at line {line_no}: {content}"
            )
        key, raw_val = content.split(":", 1)
        key = key.strip()
        if not key:
            raise ConfigurationError(f"Empty key at line {line_no}")

        while len(stack) > 1 and indent <= stack[-1][0]:
            stack.pop()
        parent = stack[-1][1]

        val_str = raw_val.strip()
        if not val_str:
            nested: dict[str, Any] = {}
            parent[key] = nested
            stack.append((indent, nested))
        else:
            parent[key] = _parse_scalar(val_str)

    return root


def _apply_yaml_overrides(config: WorkbenchConfig, data: dict[str, Any]) -> None:
    hw_data = data.get("hardware")
    if isinstance(hw_data, dict):
        if "profile" in hw_data and hw_data["profile"] is not None:
            config.hardware.profile = str(hw_data["profile"])
        if "backend" in hw_data and hw_data["backend"] is not None:
            config.hardware.backend = HardwareBackend(str(hw_data["backend"]))
        if "swap_policy" in hw_data and hw_data["swap_policy"] is not None:
            config.hardware.swap_policy = SwapPolicy(str(hw_data["swap_policy"]))
        if "max_concurrency" in hw_data and hw_data["max_concurrency"] is not None:
            config.hardware.max_concurrency = int(hw_data["max_concurrency"])
        if "prefix_caching" in hw_data and hw_data["prefix_caching"] is not None:
            config.hardware.prefix_caching = bool(hw_data["prefix_caching"])
        if "memory_budget_gb" in hw_data and hw_data["memory_budget_gb"] is not None:
            config.hardware.memory_budget_gb = float(hw_data["memory_budget_gb"])

    models_data = data.get("models")
    if isinstance(models_data, dict):
        for role_name, raw_spec in models_data.items():
            if not isinstance(raw_spec, dict):
                continue
            try:
                role = ModelRole(str(role_name))
            except ValueError as exc:
                raise ConfigurationError(
                    f"Unknown model role in YAML config: {role_name}",
                    cause=exc,
                ) from exc
            existing = config.models.get(role)
            if existing is None:
                config.models[role] = ModelSpec(
                    role=role,
                    provider=str(raw_spec.get("provider", "ollama")),
                    model_id=str(raw_spec["model_id"]),
                    base_url=str(raw_spec.get("base_url", "http://127.0.0.1:11434")),
                    context_limit=int(raw_spec.get("context_limit", 16384)),
                    tool_grammar=str(raw_spec.get("tool_grammar", "gbnf")),
                    supports_vision=bool(raw_spec.get("supports_vision", role == ModelRole.VISION)),
                    supports_tools=bool(raw_spec.get("supports_tools", role != ModelRole.VISION)),
                    vram_gb=float(raw_spec.get("vram_gb", 0.0)),
                    is_heavy=bool(raw_spec.get("is_heavy", role not in {ModelRole.FAST, ModelRole.EMBEDDER})),
                )
            else:
                for key in (
                    "provider",
                    "model_id",
                    "base_url",
                    "context_limit",
                    "tool_grammar",
                    "supports_vision",
                    "supports_tools",
                    "vram_gb",
                    "is_heavy",
                    "dimensions",
                    "quant",
                    "tool_call_parser",
                ):
                    if key in raw_spec and raw_spec[key] is not None:
                        setattr(existing, key, raw_spec[key])

    if "log_level" in data and data["log_level"] is not None:
        config.log_level = str(data["log_level"]).upper()


def load_config(
    profile: str | None = None,
    *,
    config_path: str | Path | None = None,
    base_url_override: str | None = None,
    log_level: str | None = None,
) -> WorkbenchConfig:
    """Load and validate a ``WorkbenchConfig`` from built-ins, optional YAML, and env vars.

    Environment overrides:
    - ``HARDWARE_PROFILE`` selects one of ``metal-24gb``, ``win-cuda-ollama``, ``win-cpu-ollama``, ``cuda-24gb``, ``cuda-48gb``, ``cuda-80gb``.
    - ``LOCALCODEX_LOG_LEVEL`` overrides logging verbosity.
    """
    profiles = _builtin_profiles()
    selected = (
        profile or os.getenv("HARDWARE_PROFILE") or detect_default_profile()
    ).strip().lower()
    if selected not in profiles:
        raise ConfigurationError(
            f"Unknown hardware profile '{selected}'. Available: {', '.join(profiles.keys())}",
            context={"profile": selected, "available": list(profiles.keys())},
        )

    config = profiles[selected]

    if config_path is not None:
        path = Path(config_path)
        if not path.is_file():
            raise ConfigurationError(
                f"Config file not found: {path}",
                context={"config_path": str(path)},
            )
        parsed = _parse_minimal_yaml(path.read_text(encoding="utf-8"))
        _apply_yaml_overrides(config, parsed)

    if base_url_override is not None:
        for spec in config.models.values():
            spec.base_url = base_url_override

    resolved_log_level = (log_level or os.getenv("LOCALCODEX_LOG_LEVEL") or config.log_level).upper()
    config.log_level = resolved_log_level

    config.validate()
    return config
