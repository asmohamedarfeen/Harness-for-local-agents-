"""Business logic for zero-egress container runs and Shadow Git rollback."""

from __future__ import annotations

import ast
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from backend.sandbox.repository import SandboxRepository
from backend.sandbox.schemas import (
    SandboxExecRequest,
    SandboxExecResult,
    ShadowCheckpoint,
)

DEFAULT_SANDBOX_IMAGE = "localcodex-sandbox:local"
_DOCKER_RUNTIME_CACHE: dict[str, Any] | None = None

FORBIDDEN_IMPORTS: frozenset[str] = frozenset(
    {
        "socket",
        "urllib",
        "requests",
        "http",
        "httpx",
        "aiohttp",
        "ftplib",
        "smtplib",
        "telnetlib",
        "subprocess",
        "multiprocessing",
        "ctypes",
        "paramiko",
    }
)

FORBIDDEN_CALLS: frozenset[str] = frozenset(
    {
        "eval",
        "exec",
        "compile",
        "getattr",
        "setattr",
        "delattr",
        "globals",
        "locals",
        "vars",
        "__import__",
        "open",
        "shutil.rmtree",
        "os.system",
        "os.popen",
        "os.fork",
        "os.kill",
        "os.remove",
        "os.unlink",
        "os.execl",
        "os.execle",
        "os.execlp",
        "os.execlpe",
        "os.execv",
        "os.execve",
        "os.execvp",
        "os.execvpe",
        "os.spawnl",
        "os.spawnle",
        "os.spawnlp",
        "os.spawnlpe",
        "os.spawnv",
        "os.spawnve",
        "os.spawnvp",
        "os.spawnvpe",
    }
)

_FALLBACK_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("forbidden import: socket", re.compile(r"\b(?:import|from)\s+socket\b")),
    ("forbidden import: urllib", re.compile(r"\b(?:import|from)\s+urllib\b")),
    ("forbidden import: requests", re.compile(r"\b(?:import|from)\s+requests\b")),
    ("forbidden import: http.client", re.compile(r"\b(?:import|from)\s+http\.client\b")),
    ("forbidden import: httpx", re.compile(r"\b(?:import|from)\s+httpx\b")),
    ("forbidden import: subprocess", re.compile(r"\b(?:import|from)\s+subprocess\b")),
    ("forbidden call: eval", re.compile(r"\beval\s*\(")),
    ("forbidden call: exec", re.compile(r"\bexec\s*\(")),
    ("forbidden call: compile", re.compile(r"\bcompile\s*\(")),
    ("forbidden call: getattr", re.compile(r"\bgetattr\s*\(")),
    ("forbidden call: setattr", re.compile(r"\bsetattr\s*\(")),
    ("forbidden call: delattr", re.compile(r"\bdelattr\s*\(")),
    ("forbidden call: globals", re.compile(r"\bglobals\s*\(")),
    ("forbidden call: locals", re.compile(r"\blocals\s*\(")),
    ("forbidden call: vars", re.compile(r"\bvars\s*\(")),
    ("forbidden call: __import__", re.compile(r"\b__import__\s*\(")),
    ("forbidden call: open", re.compile(r"\bopen\s*\(")),
    ("forbidden call: shutil.rmtree", re.compile(r"\bshutil\.rmtree\s*\(")),
    ("forbidden call: os.system", re.compile(r"\bos\.system\s*\(")),
)


def _attr_dotted_name(node: ast.AST) -> str | None:
    """Resolve an AST attribute chain like ``os.system`` into a dotted string."""
    parts: list[str] = []
    current: ast.AST | None = node
    while isinstance(current, ast.Attribute):
        parts.append(current.attr)
        current = current.value
    if isinstance(current, ast.Name):
        parts.append(current.id)
        return ".".join(reversed(parts))
    return None


def _allow_subprocess_fallback() -> bool:
    """Return whether restricted subprocess execution is allowed when Docker is unavailable."""
    raw = os.environ.get("LC_ALLOW_SUBPROCESS_SANDBOX", "1").strip().lower()
    return raw not in {"0", "false", "no"}


def detect_docker_runtime(refresh: bool = False) -> dict[str, Any]:
    """Detect whether a local Docker runtime is available for isolated sandbox runs.

    Caches the result unless ``refresh=True``. Respects optional ``LC_DOCKER_RUNTIME``
    (for example ``runsc`` for gVisor) and ``LC_DOCKER_SANDBOX_IMAGE``.
    """
    global _DOCKER_RUNTIME_CACHE
    if _DOCKER_RUNTIME_CACHE is not None and not refresh:
        return dict(_DOCKER_RUNTIME_CACHE)

    image = os.environ.get("LC_DOCKER_SANDBOX_IMAGE", DEFAULT_SANDBOX_IMAGE).strip() or DEFAULT_SANDBOX_IMAGE
    configured_runtime = os.environ.get("LC_DOCKER_RUNTIME", "").strip() or None
    available = False

    if shutil.which("docker") is not None:
        try:
            proc = subprocess.run(
                ["docker", "info"],
                capture_output=True,
                text=True,
                timeout=3.0,
                check=False,
            )
            available = proc.returncode == 0
        except (OSError, subprocess.SubprocessError):
            available = False

    result: dict[str, Any] = {
        "available": available,
        "runtime": configured_runtime,
        "image": image,
    }
    _DOCKER_RUNTIME_CACHE = result
    return dict(result)


def _docker_image_exists(image: str) -> bool:
    """Return True if the specified Docker image exists locally."""
    if shutil.which("docker") is None:
        return False
    try:
        proc = subprocess.run(
            ["docker", "image", "inspect", image],
            capture_output=True,
            text=True,
            timeout=3.0,
            check=False,
        )
        return proc.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def build_docker_sandbox_cmd(
    script_path: str,
    image: str = DEFAULT_SANDBOX_IMAGE,
    memory_mb: int = 2048,
    cpus: float = 2.0,
    pids_limit: int = 128,
    runtime: str | None = None,
) -> list[str]:
    """Build a hardened, zero-egress Docker run command for executing a Python script.

    Enforces ``--network none``, ``--cap-drop ALL``, ``no-new-privileges``,
    ``--read-only``, non-root ``--user 65534:65534``, optional ``--runtime``,
    and resource limits for memory, CPUs, and PIDs.
    """
    cmd = ["docker", "run", "--rm"]
    if runtime:
        cmd.extend(["--runtime", runtime])
    cmd.extend(
        [
            "--network",
            "none",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--read-only",
            "--user",
            "65534:65534",
            "--memory",
            f"{memory_mb}m",
            "--cpus",
            f"{cpus}",
            "--pids-limit",
            str(pids_limit),
            "--tmpfs",
            "/tmp:rw,noexec,nosuid,size=64m",
            "-v",
            f"{script_path}:/sandbox/script.py:ro",
            image,
            "python3",
            "-I",
            "/sandbox/script.py",
        ]
    )
    return cmd


def check_script_safety(code: str) -> tuple[bool, list[str]]:
    """Statically inspect Python code for forbidden network, process, or destructive calls.

    Returns:
        A ``(is_safe, violations)`` tuple where ``violations`` lists each detected issue.
    """
    violations: list[str] = []
    seen: set[str] = set()

    def _add(reason: str) -> None:
        if reason not in seen:
            seen.add(reason)
            violations.append(reason)

    try:
        tree = ast.parse(code)
    except SyntaxError:
        for label, pattern in _FALLBACK_PATTERNS:
            if pattern.search(code):
                _add(label)
        return (len(violations) == 0, violations)

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".", 1)[0]
                if root in FORBIDDEN_IMPORTS or alias.name == "http.client":
                    _add(f"forbidden import: {alias.name}")
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            root = module.split(".", 1)[0]
            if root in FORBIDDEN_IMPORTS or module == "http.client":
                _add(f"forbidden import: {module}")
        elif isinstance(node, ast.Call):
            dotted = _attr_dotted_name(node.func)
            if dotted in FORBIDDEN_CALLS:
                _add(f"forbidden call: {dotted}")
            if dotted == "__import__" and node.args:
                arg0 = node.args[0]
                if isinstance(arg0, ast.Constant) and isinstance(arg0.value, str):
                    root = arg0.value.split(".", 1)[0]
                    if root in FORBIDDEN_IMPORTS or arg0.value == "http.client":
                        _add(f"forbidden import: {arg0.value}")

    return (len(violations) == 0, violations)


def run_python_calc(code: str, timeout_s: float = 10.0) -> dict[str, Any]:
    """Execute a pure-Python calculation script in an isolated sandbox.

    Rejects scripts flagged by :func:`check_script_safety` without executing them.
    Uses Docker ``--network none`` when available and configured, or falls back to
    ``sys.executable -I`` in a temp directory with a scrubbed env unless
    ``LC_ALLOW_SUBPROCESS_SANDBOX=0`` is set.
    """
    is_safe, violations = check_script_safety(code)
    if not is_safe:
        return {
            "ok": False,
            "rejected": True,
            "violations": violations,
            "stdout": "",
            "stderr": f"Script rejected by safety policy: {', '.join(violations)}",
            "exit_code": None,
            "duration_ms": 0.0,
            "timed_out": False,
            "isolation_mode": "blocked",
        }

    rt = detect_docker_runtime()
    force_docker = os.environ.get("LC_USE_DOCKER_SANDBOX", "").strip() == "1"
    use_docker = bool(rt["available"]) and (force_docker or _docker_image_exists(str(rt["image"])))

    if not use_docker and not _allow_subprocess_fallback():
        return {
            "ok": False,
            "rejected": True,
            "violations": [],
            "stdout": "",
            "stderr": "Docker sandbox unavailable and subprocess fallback disabled (LC_ALLOW_SUBPROCESS_SANDBOX=0)",
            "exit_code": None,
            "duration_ms": 0.0,
            "timed_out": False,
            "isolation_mode": "blocked",
        }

    with tempfile.TemporaryDirectory(prefix="localcodex_calc_") as tmpdir:
        script_path = Path(tmpdir) / "calc.py"
        script_path.write_text(code, encoding="utf-8")

        if use_docker:
            cmd = build_docker_sandbox_cmd(
                script_path=str(script_path),
                image=str(rt["image"]),
                runtime=rt["runtime"],
            )
            isolation_mode = "docker_isolated"
            env = None
        else:
            cmd = [sys.executable, "-I", str(script_path)]
            isolation_mode = "subprocess_restricted"
            env = {
                "HF_HUB_OFFLINE": "1",
                "TRANSFORMERS_OFFLINE": "1",
                "DO_NOT_TRACK": "1",
                "PYTHONDONTWRITEBYTECODE": "1",
                "PYTHONNOUSERSITE": "1",
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "TMPDIR": tmpdir,
                "HOME": tmpdir,
            }

        start = time.perf_counter()
        try:
            proc = subprocess.run(
                cmd,
                cwd=tmpdir,
                env=env,
                capture_output=True,
                text=True,
                timeout=timeout_s,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            duration_ms = round((time.perf_counter() - start) * 1000.0, 2)
            stdout = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
            stderr = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
            return {
                "ok": False,
                "rejected": False,
                "violations": [],
                "stdout": stdout,
                "stderr": stderr or f"Execution timed out after {timeout_s}s",
                "exit_code": None,
                "duration_ms": duration_ms,
                "timed_out": True,
                "isolation_mode": isolation_mode,
            }

        duration_ms = round((time.perf_counter() - start) * 1000.0, 2)
        return {
            "ok": proc.returncode == 0,
            "rejected": False,
            "violations": [],
            "stdout": proc.stdout,
            "stderr": proc.stderr,
            "exit_code": proc.returncode,
            "duration_ms": duration_ms,
            "timed_out": False,
            "isolation_mode": isolation_mode,
        }


class _InMemorySandboxRepository:
    """Minimal in-memory repository used by stateless dispatch helpers."""

    def __init__(self) -> None:
        self._items: dict[str, list[ShadowCheckpoint]] = {}

    def save_checkpoint(self, checkpoint: ShadowCheckpoint) -> ShadowCheckpoint:
        self._items.setdefault(checkpoint.task_id, []).append(checkpoint)
        return checkpoint

    def list_checkpoints(self, task_id: str) -> list[ShadowCheckpoint]:
        return list(self._items.get(task_id, []))


def _run_shadow_git(
    shadow_dir: Path,
    workspace: Path,
    git_args: list[str],
) -> subprocess.CompletedProcess[str]:
    """Run a git command scoped strictly to ``shadow_dir`` and ``workspace``."""
    env = dict(os.environ)
    env["GIT_DIR"] = str(shadow_dir)
    env["GIT_WORK_TREE"] = str(workspace)
    env["GIT_AUTHOR_NAME"] = "LocalCodex Sandbox"
    env["GIT_AUTHOR_EMAIL"] = "sandbox@localcodex.local"
    env["GIT_COMMITTER_NAME"] = "LocalCodex Sandbox"
    env["GIT_COMMITTER_EMAIL"] = "sandbox@localcodex.local"
    return subprocess.run(
        ["git", *git_args],
        cwd=str(workspace),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )


def _ensure_shadow_git_repo(shadow_dir: Path, workspace: Path) -> None:
    """Initialize an isolated ``.shadow_git/`` repository without touching user ``.git``."""
    if not (shadow_dir / "HEAD").exists():
        shadow_dir.mkdir(parents=True, exist_ok=True)
        _run_shadow_git(shadow_dir, workspace, ["init", "--quiet"])
    exclude_file = shadow_dir / "info" / "exclude"
    exclude_file.parent.mkdir(parents=True, exist_ok=True)
    existing = exclude_file.read_text(encoding="utf-8") if exclude_file.exists() else ""
    lines = {line.strip() for line in existing.splitlines() if line.strip()}
    needed = {".shadow_git/", ".git/"}
    if not needed.issubset(lines):
        updated = existing.rstrip()
        if updated:
            updated += "\n"
        updated += "\n".join(sorted(needed - lines)) + "\n"
        exclude_file.write_text(updated, encoding="utf-8")


class SandboxService:
    """Enforces ``--network none`` execution and manages ``.shadow_git/`` undo points."""

    def __init__(
        self,
        repository: SandboxRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)
        self._workspaces: dict[str, str] = {}

    def execute_isolated(
        self,
        request: SandboxExecRequest,
        trace_id: str | None = None,
    ) -> SandboxExecResult:
        """Run code or commands inside a read-only, ``--network none`` sandbox."""
        self._logger.debug("sandbox.execute_isolated requested", extra={"trace_id": trace_id})
        # TODO(M2): Dispatch to Docker sandbox-worker (--cap-drop ALL, no-new-privileges).
        raise NotImplementedError("TODO(M2): implement zero-egress sandbox execution")

    def create_checkpoint(
        self,
        task_id: str,
        workspace_path: str,
        label: str,
        trace_id: str | None = None,
    ) -> ShadowCheckpoint:
        """Commit workspace state to ``.shadow_git/`` prior to mutating tools."""
        self._logger.debug("sandbox.create_checkpoint requested", extra={"trace_id": trace_id})
        workspace = Path(workspace_path).resolve()
        if not workspace.is_dir():
            raise FileNotFoundError(f"Workspace directory does not exist: {workspace}")

        shadow_dir = workspace / ".shadow_git"
        _ensure_shadow_git_repo(shadow_dir, workspace)

        _run_shadow_git(shadow_dir, workspace, ["add", "-A"])
        _run_shadow_git(
            shadow_dir,
            workspace,
            ["commit", "--allow-empty", "--quiet", "-m", label],
        )
        commit_sha = _run_shadow_git(shadow_dir, workspace, ["rev-parse", "HEAD"]).stdout.strip()

        checkpoint = ShadowCheckpoint(
            checkpoint_id=f"ckpt-{uuid.uuid4().hex[:12]}",
            task_id=task_id,
            shadow_git_commit=commit_sha,
            label=label,
            created_at=datetime.now(timezone.utc).isoformat(),
        )
        self._workspaces[task_id] = str(workspace)
        return self._repository.save_checkpoint(checkpoint)

    def rollback_checkpoint(
        self,
        task_id: str,
        checkpoint_id: str,
        trace_id: str | None = None,
    ) -> ShadowCheckpoint:
        """Restore task workspace files to a prior Shadow Git commit."""
        self._logger.debug("sandbox.rollback_checkpoint requested", extra={"trace_id": trace_id})
        target = next(
            (cp for cp in self._repository.list_checkpoints(task_id) if cp.checkpoint_id == checkpoint_id),
            None,
        )
        if target is None:
            raise ValueError(f"Checkpoint {checkpoint_id!r} not found for task {task_id!r}")

        workspace_str = self._workspaces.get(task_id)
        if not workspace_str:
            raise ValueError(f"Workspace path unknown for task {task_id!r}")
        workspace = Path(workspace_str)
        shadow_dir = workspace / ".shadow_git"
        if not shadow_dir.is_dir():
            raise FileNotFoundError(f"Shadow git repository not found: {shadow_dir}")

        _run_shadow_git(shadow_dir, workspace, ["checkout", "--force", target.shadow_git_commit, "--", "."])
        _run_shadow_git(shadow_dir, workspace, ["clean", "-fd"])
        return target


_DISPATCH_SERVICE = SandboxService(repository=_InMemorySandboxRepository())


def dispatch_sandbox_action(action: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch a sandbox worker action by name."""
    if action == "runtime_status":
        status = detect_docker_runtime(refresh=bool(args.get("refresh", False)))
        status["allow_subprocess_fallback"] = _allow_subprocess_fallback()
        return status
    if action == "check_safety":
        safe, violations = check_script_safety(str(args.get("code", "")))
        return {"safe": safe, "violations": violations}
    if action == "docker_cmd":
        cmd = build_docker_sandbox_cmd(
            script_path=str(args["script_path"]),
            image=str(args.get("image", DEFAULT_SANDBOX_IMAGE)),
            memory_mb=int(args.get("memory_mb", 2048)),
            cpus=float(args.get("cpus", 2.0)),
            pids_limit=int(args.get("pids_limit", 128)),
            runtime=args.get("runtime"),
        )
        return {"command": cmd}
    if action == "run_calc":
        return run_python_calc(
            code=str(args.get("code", "")),
            timeout_s=float(args.get("timeout_s", 10.0)),
        )
    if action == "create_checkpoint":
        ckpt = _DISPATCH_SERVICE.create_checkpoint(
            task_id=str(args["task_id"]),
            workspace_path=str(args["workspace_path"]),
            label=str(args.get("label", "checkpoint")),
            trace_id=args.get("trace_id"),
        )
        return asdict(ckpt)
    if action == "rollback_checkpoint":
        ckpt = _DISPATCH_SERVICE.rollback_checkpoint(
            task_id=str(args["task_id"]),
            checkpoint_id=str(args["checkpoint_id"]),
            trace_id=args.get("trace_id"),
        )
        return asdict(ckpt)
    raise ValueError(f"Unsupported sandbox action: {action!r}")
