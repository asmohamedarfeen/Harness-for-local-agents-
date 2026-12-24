"""Agent loop, harness gate, 3-tier compactor, and state machine module.

Implements the deterministic inner Agent Loop, outer deny-first Harness Loop,
context assembly with byte-identical static prefix, and task lifecycle state
transitions defined in ARCHITECTURE.md Sections 4, 5, 8, and 9.
"""

from backend.agent.service import AgentService

__all__ = ["AgentService"]
