"""Authentication and RBAC module for LocalCodex.

Implements local JWT issuance, token validation, and role-based access
control (`admin`, `engineer`, `reviewer`) per ARCHITECTURE.md Sections 2 and 16,
with an AD/LDAP adapter boundary for future enterprise integration.
"""

from backend.auth.service import AuthService

__all__ = ["AuthService"]
