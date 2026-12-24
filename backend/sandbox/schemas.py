"""Data transfer objects for sandbox execution and Shadow Git checkpoints."""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(slots=True)
class SandboxExecRequest:
    """Isolated execution specification for ``sandbox-worker`` (``--network none``)."""

    task_id: str
    workspace_path: str
    command: list[str]
    timeout_seconds: int = 30
    memory_limit_mb: int = 1024
    read_only_rootfs: bool = True


@dataclass(slots=True)
class SandboxExecResult:
    """Captured execution outcome from an isolated worker container."""

    exit_code: int
    stdout: str
    stderr: str
    duration_ms: int
    network_egress_blocked: bool = True
    produced_files: list[str] = field(default_factory=list)


@dataclass(slots=True)
class ShadowCheckpoint:
    """Snapshot record inside a task's hidden ``.shadow_git/`` repository."""

    checkpoint_id: str
    task_id: str
    shadow_git_commit: str
    label: str
    created_at: str = ""
