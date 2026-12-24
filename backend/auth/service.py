"""Business logic for local JWT authentication and RBAC policy checks."""

from __future__ import annotations

import logging

from backend.auth.repository import AuthRepository
from backend.auth.schemas import LoginRequest, LoginResponse, RoleName, TokenClaims


class AuthService:
    """Coordinates credential verification, local JWT issuance, and RBAC checks."""

    def __init__(
        self,
        repository: AuthRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def login(self, request: LoginRequest, trace_id: str | None = None) -> LoginResponse:
        """Verify local credentials and issue a signed JWT token."""
        self._logger.debug("auth.login requested", extra={"trace_id": trace_id})
        # TODO(M1): Verify argon2/bcrypt hash against repository and sign local HS256/EdDSA JWT.
        raise NotImplementedError("TODO(M1): implement local JWT login")

    def verify_token(self, token: str, trace_id: str | None = None) -> TokenClaims:
        """Validate JWT signature, expiration, and revocation status."""
        self._logger.debug("auth.verify_token requested", extra={"trace_id": trace_id})
        # TODO(M1): Decode local JWT without any external JWKS or network calls.
        raise NotImplementedError("TODO(M1): implement offline JWT verification")

    def authorize_role(self, claims: TokenClaims, allowed_roles: tuple[RoleName, ...]) -> bool:
        """Check whether verified claims satisfy the required RBAC roles."""
        return claims.role in allowed_roles
