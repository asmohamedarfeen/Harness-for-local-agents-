"""Lazy MCP registry, tool scheduler, policy gate, and hook-trust module.

Implements the 6 eager core tools, lazy MCP schema loader, read-parallel /
write-serial batch scheduler, deny-first 6-stage policy gate, and SHA-256
``.hook-trust`` verification per ARCHITECTURE.md Sections 5 and 6.
"""

from backend.tools.service import ToolService

__all__ = ["ToolService"]
