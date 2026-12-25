"""Business logic for zero-egress container runs and Shadow Git rollback."""

from __future__ import annotations

import ast
import logging
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from backend.sandbox.repository import SandboxRepository
from backend.sandbox.schemas import (
    SandboxExecRequest,
    SandboxExecResult,
    ShadowCheckpoint,
)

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


def build_docker_sandbox_cmd(
    script_path: str,
    image: str = "localcodex-sandbox:local",
    memory_mb: int = 2048,
    cpus: float = 2.0,
    pids_limit: int = 128,
) -> list[str]:
    """Build a hardened, zero-egress Docker run command for executing a Python script.

    Enforces ``--network none``, ``--cap-drop ALL``, ``no-new-privileges``,
    ``--read-only``, and resource limits for memory, CPUs, and PIDs.
    """
    return [
        "docker",
        "run",
        "--rm",
        "--network",
        "none",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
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
            elif dotted == "__import__" and node.args:
                arg0 = node.args[0]
                if isinstance(arg0, ast.Constant) and isinstance(arg0.value, str):
                    root = arg0.value.split(".", 1)[0]
                    if root in FORBIDDEN_IMPORTS or arg0.value == "http.client":
                        _add(f"forbidden import: {arg0.value}")

    return (len(violations) == 0, violations)


def run_python_calc(code: str, timeout_s: float = 10.0) -> dict[str, Any]:
    """Execute a pure-Python calculation script in an isolated temp directory.

    Rejects scripts flagged by :func:`check_script_safety` without executing them.
    Runs with ``sys.executable -I`` and a scrubbed offline environment.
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
        }

    with tempfile.TemporaryDirectory(prefix="localcodex_calc_") as tmpdir:
        script_path = Path(tmpdir) / "calc.py"
        script_path.write_text(code, encoding="utf-8")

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
                [sys.executable, "-I", str(script_path)],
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
        }


def dispatch_sandbox_action(action: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch a sandbox worker action by name."""
    if action == "check_safety":
        safe, violations = check_script_safety(str(args.get("code", "")))
        return {"safe": safe, "violations": violations}
    if action == "docker_cmd":
        cmd = build_docker_sandbox_cmd(
            script_path=str(args["script_path"]),
            image=str(args.get("image", "localcodex-sandbox:local")),
            memory_mb=int(args.get("memory_mb", 2048)),
            cpus=float(args.get("cpus", 2.0)),
            pids_limit=int(args.get("pids_limit", 128)),
        )
        return {"command": cmd}
    if action == "run_calc":
        return run_python_calc(
            code=str(args.get("code", "")),
            timeout_s=float(args.get("timeout_s", 10.0)),
        )
    raise ValueError(f"Unsupported sandbox action: {action!r}")


class SandboxService:
    """Enforces ``--network none`` execution and manages ``.shadow_git/`` undo points."""

    def __init__(
        self,
        repository: SandboxRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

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
        # TODO(M1): Initialize/commit hidden .shadow_git repo without touching user .git.
        raise NotImplementedError("TODO(M1): implement Shadow Git checkpoint creation")

    def rollback_checkpoint(
        self,
        task_id: str,
        checkpoint_id: str,
        trace_id: str | None = None,
    ) -> ShadowCheckpoint:
        """Restore task workspace files to a prior Shadow Git commit."""
        self._logger.debug("sandbox.rollback_checkpoint requested", extra={"trace_id": trace_id})
        # TODO(M1): Rewind workspace safely and append audit event.
        raise NotImplementedError("TODO(M1): implement Shadow Git rollback")
