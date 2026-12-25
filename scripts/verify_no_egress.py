"""Pure Python 3.12 stdlib scanner enforcing zero external network egress URLs.

Scans backend/, frontend/, and config/ for unauthorized external http:// or
https:// URLs while allowing loopback addresses, internal Docker Compose service
names without dots, and clearly harmless XML/SVG namespace declarations.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent.parent

SCAN_ROOTS = ("backend", "frontend", "config")
SKIP_DIRS = {"__pycache__", "node_modules", ".vite", "dist", ".git", ".pytest_cache"}

URL_PATTERN = re.compile(r"https?://[^\s\"'`<>()\[\]{}]+", re.IGNORECASE)
INTERNAL_SERVICE_HOST = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$")

ALLOWED_LOOPBACK_HOSTS = {
    "127.0.0.1",
    "localhost",
    "host.docker.internal",
    "::1",
    "0.0.0.0",
}

ALLOWED_INTERNAL_SERVICES = {
    "vllm-text",
    "vllm-vl",
    "ocr-gpu",
    "postgres",
    "backend",
    "frontend",
    "ollama",
    "sandbox-worker",
    "ocr-doc-worker",
}

HARMLESS_XML_HOSTS = {
    "www.w3.org",
    "schemas.openxmlformats.org",
    "schemas.microsoft.com",
    "purl.org",
}


def _is_harmless_xml_line(line: str, host: str) -> bool:
    if host not in HARMLESS_XML_HOSTS:
        return False
    stripped = line.strip()
    return (
        "xmlns" in stripped
        or "Type=" in stripped
        or "officeDocument" in stripped
        or stripped.startswith("<!--")
    )


def _is_allowed_url(url: str, line: str, top_dir: str) -> tuple[bool, str]:
    cleaned = url.rstrip(".,;:")
    parsed = urlparse(cleaned)
    host = (parsed.hostname or "").lower()
    if not host:
        return False, "missing-host"
    if host in ALLOWED_LOOPBACK_HOSTS:
        return True, host
    if host in ALLOWED_INTERNAL_SERVICES:
        return True, host
    if "." not in host and INTERNAL_SERVICE_HOST.match(host):
        return True, host
    if top_dir in ("frontend", "backend") and _is_harmless_xml_line(line, host):
        return True, host
    return False, host


def scan_no_egress(root: Path = ROOT) -> list[str]:
    """Scan configured directories and return file:line violations."""
    violations: list[str] = []
    for top_dir in SCAN_ROOTS:
        target = root / top_dir
        if not target.exists():
            continue
        for dirpath, dirnames, filenames in os.walk(target):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            for name in sorted(filenames):
                full_path = Path(dirpath) / name
                try:
                    data = full_path.read_bytes()
                except OSError:
                    continue
                if b"\x00" in data[:8192]:
                    continue
                rel_posix = full_path.relative_to(root).as_posix()
                text = data.decode("utf-8", errors="replace")
                for line_no, line in enumerate(text.splitlines(), start=1):
                    for match in URL_PATTERN.finditer(line):
                        allowed, host = _is_allowed_url(match.group(0), line, top_dir)
                        if not allowed:
                            violations.append(
                                f"{rel_posix}:{line_no}: unauthorized external URL host={host}"
                            )
    return violations


def main() -> int:
    violations = scan_no_egress(ROOT)
    if violations:
        for item in violations:
            print(item, file=sys.stderr)
        return 1
    print("OK: zero unauthorized external URLs detected.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
