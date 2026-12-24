"""User management and directory adapter module for LocalCodex.

Manages local workbench accounts (`admin`, `engineer`, `reviewer`) in
PostgreSQL and exposes an AD/LDAP-ready adapter boundary per ARCHITECTURE.md
Section 15 and PRD FR-03.
"""

from backend.users.service import UserService

__all__ = ["UserService"]
