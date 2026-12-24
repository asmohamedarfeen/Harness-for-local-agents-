"""Tamper-evident hash-chained audit and JSONL rollout module.

Maintains SHA-256 hash-chained ``audit_events`` in PostgreSQL alongside
append-only ``audit/rollouts/<task_id>.jsonl`` files per ARCHITECTURE.md
Sections 9 and 14.
"""

from backend.audit.service import AuditService

__all__ = ["AuditService"]
