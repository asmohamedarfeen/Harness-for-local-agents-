"""Pure Python 3.12 stdlib scanner for committed or untracked secrets.

Scans tracked and non-ignored candidate text files (skipping .git/, docs/, and
this script itself) for common secret patterns and non-example .env files.
Never prints secret values; prints only file:line and pattern label.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

SKIP_DIRS = {".git", "docs", "__pycache__", ".venv", "venv", "node_modules", ".pytest_cache"}
SELF_REL = Path("scripts/verify_no_secrets.py")

SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("aws_access_key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("anthropic_api_key", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b")),
    ("openai_api_key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b")),
    (
        "github_token",
        re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b"),
    ),
    ("slack_token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("huggingface_token", re.compile(r"\bhf_[A-Za-z0-9]{20,}\b")),
    (
        "private_key_header",
        re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"),
    ),
)


def _list_candidate_files(root: Path) -> list[Path]:
    """Return tracked and non-gitignored untracked files under root."""
    try:
        tracked = subprocess.check_output(
            ["git", "ls-files", "-z"], cwd=root, stderr=subprocess.DEVNULL
        )
        untracked = subprocess.check_output(
            ["git", "ls-files", "--others", "--exclude-standard", "-z"],
            cwd=root,
            stderr=subprocess.DEVNULL,
        )
        raw_paths = tracked.split(b"\x00") + untracked.split(b"\x00")
        seen: set[Path] = set()
        files: list[Path] = []
        for raw in raw_paths:
            if not raw:
                continue
            rel = Path(raw.decode("utf-8", errors="replace"))
            if rel not in seen and (root / rel).is_file():
                seen.add(rel)
                files.append(rel)
        return sorted(files)
    except (OSError, subprocess.CalledProcessError):
        files = []
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            for name in filenames:
                files.append((Path(dirpath) / name).relative_to(root))
        return sorted(files)


def _should_skip(rel: Path) -> bool:
    if rel == SELF_REL:
        return True
    return any(part in SKIP_DIRS for part in rel.parts)


def _is_forbidden_env_file(rel: Path) -> bool:
    name = rel.name
    if name == ".env.example":
        return False
    return name == ".env" or name.startswith(".env.")


def scan_repository(root: Path = ROOT) -> list[str]:
    """Return list of secret-scan findings formatted as file:line: message."""
    findings: list[str] = []
    for rel in _list_candidate_files(root):
        if _should_skip(rel):
            continue
        rel_posix = rel.as_posix()
        if _is_forbidden_env_file(rel):
            findings.append(f"{rel_posix}:1: forbidden .env file staged or unignored")
            continue

        full_path = root / rel
        try:
            data = full_path.read_bytes()
        except OSError:
            continue
        if b"\x00" in data[:8192]:
            continue

        text = data.decode("utf-8", errors="replace")
        for line_no, line in enumerate(text.splitlines(), start=1):
            for label, pattern in SECRET_PATTERNS:
                if pattern.search(line):
                    findings.append(f"{rel_posix}:{line_no}: potential secret ({label})")
    return findings


def main() -> int:
    findings = scan_repository(ROOT)
    if findings:
        for item in findings:
            print(item, file=sys.stderr)
        return 1
    print("OK: zero secrets detected.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
