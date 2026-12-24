"""Pure standard-library utility helpers for IDs, hashing, text handling, and URL guards."""

from __future__ import annotations

import hashlib
import ipaddress
import re
import uuid
from datetime import datetime, timezone
from urllib.parse import urlparse

_ALLOWED_LOCAL_HOSTS: frozenset[str] = frozenset({"localhost", "host.docker.internal"})
_SINGLE_LABEL_HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def utc_now_iso() -> str:
    """Return the current UTC timestamp formatted as an ISO-8601 string."""
    return datetime.now(timezone.utc).isoformat()


def new_id(prefix: str = "id") -> str:
    """Generate a compact, URL-safe unique identifier with a semantic prefix."""
    clean_prefix = prefix.strip().rstrip("_") or "id"
    return f"{clean_prefix}_{uuid.uuid4().hex[:12]}"


def sha256_text(text: str) -> str:
    """Compute the lowercase hex SHA-256 digest of a UTF-8 string."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def is_allowed_local_url(url: str) -> bool:
    """Verify that a URL targets only loopback or internal Docker service hosts.

    Allowed hosts:
    - ``localhost``
    - ``host.docker.internal``
    - Loopback IPv4/IPv6 addresses (``127.0.0.0/8``, ``::1``)
    - Single-label internal Docker service hostnames (e.g. ``vllm-text``, ``postgres``, ``ocr-gpu``)

    Rejected:
    - Non-HTTP(S) schemes
    - Public or multi-label external domains
    - Non-loopback IP literals and decimal-encoded IP tricks
    """
    if not isinstance(url, str):
        return False

    candidate = url.strip()
    if not candidate:
        return False

    try:
        parsed = urlparse(candidate)
    except ValueError:
        return False

    if parsed.scheme.lower() not in {"http", "https"}:
        return False

    raw_host = parsed.hostname
    if not raw_host:
        return False

    host = raw_host.lower().rstrip(".")
    if not host:
        return False

    if host in _ALLOWED_LOCAL_HOSTS:
        return True

    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        # Reject multi-label external domains and all-digit decimal IP representations.
        if "." in host or ":" in host or host.isdigit():
            return False
        return bool(_SINGLE_LABEL_HOST_RE.match(host))

    return ip.is_loopback


def truncate_text(text: str, max_chars: int = 240) -> str:
    """Truncate text cleanly to at most ``max_chars`` characters with an ellipsis marker."""
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    if max_chars <= 3:
        return text[:max_chars]
    return f"{text[: max_chars - 3]}..."
