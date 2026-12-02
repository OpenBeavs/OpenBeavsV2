"""FastAPI route dependencies for authentication and authorization."""

import time
from collections.abc import Callable
from typing import Annotated, Any

import jwt
from fastapi import Depends, Header, HTTPException, Request, status
from jwt import PyJWTError
from sqlalchemy.orm import Session

from application_services.auth.config import AuthConfig
from application_services.auth.service import sync_dev_user, sync_entra_user
from application_services.auth.verifier import (
    decode_session_token,
    verify_microsoft_id_token,
)
from application_services.database.session import get_db
from application_services.models.user import User


def require_frontend_origin(request: Request) -> None:
    """Require the configured browser origin for guest-transfer operations."""
    if request.headers.getlist("origin") != [AuthConfig.frontend_origin()]:
        raise HTTPException(status_code=403, detail="Invalid request origin.")


def session_user(db: Session, claims: dict[str, Any]) -> User | None:
    """Resolve a signed session to a currently eligible account binding."""
    user = db.get(User, claims["sub"])
    if user is None:
        return None
    if user.dev_login_key:
        return user if AuthConfig.is_dev_bypass_enabled() else None
    if user.entra_object_id and user.entra_tenant_id == AuthConfig.tenant_id().lower():
        return user
    return None


def has_auth_credentials(
    request: Request,
    authorization: str | None = None,
    x_dev_user_email: str | None = None,
) -> bool:
    """Return True when the request includes any token or dev-bypass credential."""
    if authorization and authorization.startswith("Bearer ") and authorization[7:].strip():
        return True
    if request.cookies.get("openbeavs_token"):
        return True
    if AuthConfig.is_dev_bypass_enabled():
        dev_email = x_dev_user_email or request.cookies.get("dev_user_email")
        if dev_email and dev_email.strip():
            return True
    return False


def resolve_optional_user(
    request: Request,
    db: Session,
    authorization: str | None = None,
    x_dev_user_email: str | None = None,
) -> User | None:
    """Extract and verify caller identity from Bearer token, cookie, or dev bypass.

    Returns None for unauthenticated (guest) requests.
    """
    token: str | None = None
    if authorization and authorization.startswith("Bearer "):
        token = authorization[7:].strip()
    elif "openbeavs_token" in request.cookies:
        token = request.cookies.get("openbeavs_token")

    # 1. Try decoding as OpenBeavs internal session token (fast symmetric verification)
    if token:
        payload = decode_session_token(token)
        if payload:
            user = session_user(db, payload)
            if user:
                request.state.user = user
                request.state.elevated_until = payload.get("elevated_until")
                if not authorization or not authorization.startswith("Bearer "):
                    request.state.session_cookie_claims = payload
                return user

        # 2. Try validating as raw Microsoft Entra ID token (asymmetric JWKS verification)
        if AuthConfig.is_ms_configured():
            try:
                header = jwt.get_unverified_header(token)
            except PyJWTError:
                header = {}
            if header.get("alg") == "RS256":
                try:
                    ms_claims = verify_microsoft_id_token(token)
                    user = sync_entra_user(db, ms_claims)
                    request.state.user = user
                    request.state.elevated_until = None
                    return user
                except ValueError:
                    # Token provided but invalid
                    pass

    # 3. Local Developer Bypass (only when AUTH_BYPASS_DEV=true)
    if AuthConfig.is_dev_bypass_enabled():
        dev_email = x_dev_user_email or request.cookies.get("dev_user_email")
        if dev_email and dev_email.strip():
            try:
                dev_user = sync_dev_user(db, dev_email, display_name="Dev Beav")
            except ValueError:
                return None
            request.state.user = dev_user
            request.state.elevated_until = int(time.time()) + 3600
            return dev_user

    return None


async def get_optional_user(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    authorization: Annotated[str | None, Header()] = None,
    x_dev_user_email: Annotated[str | None, Header()] = None,
) -> User | None:
    """FastAPI dependency returning the verified caller or None for guests."""
    return resolve_optional_user(
        request,
        db,
        authorization=authorization,
        x_dev_user_email=x_dev_user_email,
    )


async def get_current_user(
    user: Annotated[User | None, Depends(get_optional_user)],
) -> User:
    """Enforce that the caller is authenticated. Fails closed with 401."""
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Please sign in with your OSU ONID.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


def require_role(allowed_roles: list[str]) -> Callable[[User], User]:
    """Factory dependency to enforce user roles (e.g. staff, faculty, admin)."""

    def role_checker(user: Annotated[User, Depends(get_current_user)]) -> User:
        if user.role not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Forbidden: Requires one of roles {allowed_roles}, but caller has role '{user.role}'.",
            )
        return user

    return role_checker


async def require_elevated_user(
    request: Request,
    user: Annotated[User, Depends(get_current_user)],
) -> User:
    """Enforce that user has active Duo MFA elevation for the privileged tier."""
    elevated_until = getattr(request.state, "elevated_until", None)
    now = int(time.time())

    if not elevated_until or elevated_until <= now:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Privileged access requires Duo MFA step-up re-authentication.",
        )
    return user

