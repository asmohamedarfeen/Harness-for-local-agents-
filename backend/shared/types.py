"""Shared enums and typed dataclasses used across backend modules."""

from __future__ import annotations

from enum import Enum


class ModelRole(str, Enum):
    """Logical model role decoupled from specific open-weight model identifiers."""

    PLANNER = "planner"
    CODER = "coder"
    VISION = "vision"
    OCR = "ocr"
    FAST = "fast"
    EMBEDDER = "embedder"
    HEAVY = "heavy"


class HardwareBackend(str, Enum):
    """Supported local inference hardware targets."""

    METAL = "metal"
    CUDA = "cuda"
    CPU = "cpu"


class SwapPolicy(str, Enum):
    """VRAM residency strategy for heavy local models."""

    SINGLE_ACTIVE_HEAVY = "single_active_heavy"
    CONCURRENT_RESIDENT = "concurrent_resident"


class AccessMode(str, Enum):
    """Workspace access mode used by the Harness scheduler (parallel reads, serial writes)."""

    READ_SAFE = "read_safe"
    MUTATING = "mutating"


class TaskStatus(str, Enum):
    """Execution lifecycle status for a workbench task."""

    PENDING = "pending"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    TIMED_OUT = "timed_out"
