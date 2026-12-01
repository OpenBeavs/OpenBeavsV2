"""Authentication service operations: user sync and Microsoft token exchange."""

import logging
import time
import uuid
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from application_services.auth.config import AuthConfig
from application_services.auth.verifier import entra_identity
from application_services.models.user import User

log = logging.getLogger(__name__)


def _sync_user(
    db: Session,
    email: str,
    display_name: str | None,
    role: str,
    **binding: str,
) -> User:
    """Provision by a unique binding and converge after simultaneous first logins."""
    lookup = select(User).filter_by(**binding)
    user = db.scalar(lookup)
    if user is None:
        user = User(id=str(uuid.uuid4()), email=email, display_name=display_name, role=role, **binding)
        db.add(user)
        try:
            db.commit()
            return user
        except IntegrityError:
            db.rollback()
            user = db.scalar(lookup)
            if user is None:
                raise
    user.last_login_at = int(time.time())
    user.email = email
    if display_name and not user.display_name:
        user.display_name = display_name
    db.commit()
    return user


def sync_entra_user(db: Session, claims: dict[str, Any]) -> User:
    """Resolve a verified Entra identity. Email is profile data only."""
    tenant, subject = entra_identity(claims)
    email = (claims.get("email") or claims.get("preferred_username") or "").strip().lower()
    name = claims.get("name")
    display_name = name.replace("\x00", "")[:255] if isinstance(name, str) else None
    return _sync_user(db, email, display_name, "student", entra_tenant_id=tenant, entra_object_id=subject)


def sync_dev_user(db: Session, email: str, display_name: str | None, role: str = "student") -> User:
    """Resolve mock identities in a namespace separate from Entra and legacy rows."""
    email = email.strip().lower()
    if not email or len(email) > 255 or "\x00" in email:
        raise ValueError("Invalid development email.")
    return _sync_user(db, email, display_name, role, dev_login_key=email)


async def exchange_microsoft_code(
    code: str, redirect_uri: str | None = None
) -> dict[str, Any]:
    """Exchange an OAuth authorization code with Microsoft for tokens.

    Raises:
        ValueError: If token exchange fails.
    """
    if not AuthConfig.is_ms_configured():
        raise ValueError("Microsoft Entra ID is not configured.")

    token_url = AuthConfig.get_ms_token_url()
    target_redirect = redirect_uri or AuthConfig.redirect_uri()

    data = {
        "client_id": AuthConfig.client_id(),
        "client_secret": AuthConfig.client_secret(),
        "code": code,
        "redirect_uri": target_redirect,
        "grant_type": "authorization_code",
    }

    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post(token_url, data=data)
        if resp.status_code != 200:
            log.error("Microsoft token exchange failed: HTTP %s", resp.status_code)
            raise ValueError(f"Microsoft token exchange failed ({resp.status_code}).")
        return resp.json()

