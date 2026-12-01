"""Stateless attestations for expert attribution on imported guest turns."""

import hashlib
import hmac
import json

import jwt
from jwt import PyJWTError
from pydantic import ValidationError

from application_services.auth.config import AuthConfig
from application_services.chat.schemas import RoutedAgent, RoutingInfo

MAX_ATTRIBUTION_LENGTH = 2048
_ISSUER = "openbeavs-guest-attribution"


def _signing_key() -> bytes:
    # Keep these display-only receipts separate from authentication and OAuth state tokens.
    return hmac.digest(
        AuthConfig.session_secret_key().encode(), b"guest-attribution-v1", "sha256"
    )


def _turn_digest(question: str, answer: str) -> str:
    return hashlib.sha256(
        json.dumps([question, answer], ensure_ascii=True).encode()
    ).hexdigest()


def sign_guest_attribution(
    question: str, answer: str, expert: RoutedAgent
) -> str | None:
    """Bind the expert's display identity to both messages without storing the turn."""
    receipt = jwt.encode(
        {
            "iss": _ISSUER,
            "turn": _turn_digest(question, answer),
            "agent": {"id": expert.id, "name": expert.name},
        },
        _signing_key(),
        algorithm="HS256",
    )
    return receipt if len(receipt) <= MAX_ATTRIBUTION_LENGTH else None


def verify_guest_attribution(
    receipt: str, question: str, answer: str
) -> RoutingInfo | None:
    """Keep a badge only when Application Services issued it for this exact turn."""
    try:
        claims = jwt.decode(
            receipt,
            _signing_key(),
            algorithms=["HS256"],
            issuer=_ISSUER,
            options={"require": ["iss", "turn", "agent"]},
        )
        if claims["turn"] != _turn_digest(question, answer):
            return None
        expert = RoutedAgent.model_validate(claims["agent"])
    except (PyJWTError, ValidationError):
        return None
    return RoutingInfo(status="selected", agent=expert)
