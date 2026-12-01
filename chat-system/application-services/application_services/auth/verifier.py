"""Cryptographic token creation, verification, and JWKS validation."""

import logging
import re
import threading
import time
import uuid
from typing import Any, TypeGuard

import jwt
from jwt import PyJWKClient, PyJWTError

from application_services.auth.config import AuthConfig

log = logging.getLogger(__name__)

_jwk_client: PyJWKClient | None = None
GUEST_TRANSFER_SECONDS = 15 * 60


def is_transfer_challenge(value: object) -> TypeGuard[str]:
    """A transfer challenge is the lowercase hex digest of a browser proof."""
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def canonical_guid(value: object) -> str:
    """Parse an Entra GUID without accepting aliases or non-string claims."""
    if not isinstance(value, str) or len(value) != 36:
        raise ValueError("Invalid Microsoft identity claim.")
    canonical = str(uuid.UUID(value))
    if canonical != value.lower() or canonical == str(uuid.UUID(int=0)):
        raise ValueError("Invalid Microsoft identity claim.")
    return canonical


def entra_identity(claims: dict[str, Any]) -> tuple[str, str]:
    """Extract the object identity in the configured tenant from verified claims."""
    try:
        tenant = canonical_guid(claims.get("tid"))
        subject = canonical_guid(claims.get("oid"))
        if tenant != canonical_guid(AuthConfig.tenant_id()):
            raise ValueError
    except ValueError:
        raise ValueError("Invalid Microsoft identity claims.") from None
    return tenant, subject


def get_jwk_client() -> PyJWKClient:
    """Retrieve or initialize cached PyJWKClient for Microsoft Entra ID."""
    global _jwk_client
    if _jwk_client is None:
        jwks_url = AuthConfig.get_ms_jwks_url()
        _jwk_client = PyJWKClient(jwks_url, cache_jwk_set=True, lifespan=3600)
    return _jwk_client


def create_session_token(
    user_id: str,
    email: str,
    role: str = "student",
    display_name: str | None = None,
    elevated_until: int | None = None,
    expires_in_seconds: int | None = None,
    guest_transfer_challenge: str | None = None,
) -> str:
    """Create a signed HS256 internal session token for OpenBeavs."""
    now = int(time.time())
    ttl = expires_in_seconds or AuthConfig.session_token_ttl_seconds()
    payload = {
        "sub": user_id,
        "email": email.lower(),
        "role": role,
        "name": display_name,
        "elevated_until": elevated_until,
        "iat": now,
        "exp": now + ttl,
        "iss": "openbeavs",
        "v": 2,
    }
    if is_transfer_challenge(guest_transfer_challenge):
        payload["guest_transfer"] = guest_transfer_challenge
        payload["guest_transfer_expires"] = now + GUEST_TRANSFER_SECONDS
    return jwt.encode(
        payload,
        AuthConfig.session_secret_key(),
        algorithm="HS256",
    )


def decode_session_token(token: str) -> dict[str, Any] | None:
    """Validate and decode an internal session token signed by OpenBeavs.

    Returns the payload dictionary if valid, or None if expired or invalid.
    """
    try:
        payload = jwt.decode(
            token,
            AuthConfig.session_secret_key(),
            algorithms=["HS256"],
            issuer="openbeavs",
            options={"require": ["sub", "email", "exp"]},
        )
    except PyJWTError:
        return None
    # Version 1 sessions may have been issued through an unsafe email match.
    return payload if payload.get("v") == 2 else None


def active_transfer_grant(payload: dict[str, Any]) -> tuple[str, int] | None:
    """Return the transfer challenge and expiry from a verified session."""
    challenge = payload.get("guest_transfer")
    expires = payload.get("guest_transfer_expires")
    if is_transfer_challenge(challenge) and type(expires) is int and expires > time.time():
        return challenge, expires
    return None


def verify_microsoft_id_token(id_token: str) -> dict[str, Any]:
    """Cryptographically verify a Microsoft Entra ID token using public JWKS keys.

    Raises:
        ValueError: If token signature, claims, or domain check fails.
    """
    if not AuthConfig.is_ms_configured():
        raise ValueError("Microsoft Entra ID is not configured on this server.")

    try:
        client = get_jwk_client()
        signing_key = client.get_signing_key_from_jwt(id_token)
        tenant = canonical_guid(AuthConfig.tenant_id())
        expected_issuer = f"https://login.microsoftonline.com/{tenant}/v2.0"

        payload = jwt.decode(
            id_token,
            signing_key.key,
            algorithms=["RS256"],
            audience=AuthConfig.client_id(),
            issuer=expected_issuer,
            options={"require": ["exp", "tid", "oid"]},
        )
        entra_identity(payload)
    except (PyJWTError, ValueError):
        log.warning("Microsoft ID token verification failed.")
        raise ValueError("Invalid Microsoft token.") from None

    # Extract verified identity
    email = payload.get("email") or payload.get("preferred_username") or ""
    if not isinstance(email, str) or not email.strip() or len(email.strip()) > 255 or "\x00" in email:
        raise ValueError("Token missing email claim.")
    email = email.strip().lower()

    # Enforce institutional boundary
    if not email.endswith(("@oregonstate.edu", ".oregonstate.edu")):
        raise ValueError("Only @oregonstate.edu institutional accounts are permitted.")

    return payload


_consumed_states: dict[str, int] = {}
_consumed_states_lock = threading.Lock()


def clear_consumed_states() -> None:
    """Clear consumed states cache (primarily for test isolation)."""
    with _consumed_states_lock:
        _consumed_states.clear()


def create_state_token(
    user_id: str | None = None,
    purpose: str = "login",
    guest_transfer_challenge: str | None = None,
) -> str:
    """Create a short-lived (5 min) anti-CSRF state token for the OAuth dance."""
    now = int(time.time())
    payload = {
        "jti": str(uuid.uuid4()),
        "purpose": purpose,
        "user_id": user_id,
        "iat": now,
        "exp": now + 300,
    }
    if purpose == "login" and is_transfer_challenge(guest_transfer_challenge):
        payload["guest_transfer"] = guest_transfer_challenge
    return jwt.encode(
        payload,
        AuthConfig.session_secret_key(),
        algorithm="HS256",
    )


def verify_state_token(
    state: str,
    expected_purpose: str = "login",
    single_use: bool = False,
) -> dict[str, Any] | None:
    """Verify an anti-CSRF state token.

    If single_use is True, verifies that the state token has not been previously
    consumed and records it as consumed.
    """
    now = int(time.time())
    try:
        payload = jwt.decode(
            state,
            AuthConfig.session_secret_key(),
            algorithms=["HS256"],
            options={"verify_exp": True},
        )
        if payload.get("purpose") != expected_purpose:
            return None

        if single_use:
            token_id = payload.get("jti") or state
            exp = payload.get("exp", now + 300)
            with _consumed_states_lock:
                expired_keys = [k for k, v in _consumed_states.items() if v < now]
                for k in expired_keys:
                    del _consumed_states[k]

                if token_id in _consumed_states:
                    log.warning("State token reuse detected (already consumed): %s", token_id)
                    return None

                _consumed_states[token_id] = exp

        return payload
    except PyJWTError:
        return None

