"""End-to-end verification of Google ID-token auth between Chris and the Registry."""

import base64
import json
import time
from collections.abc import Iterator

import httpx
import pytest
from agent_registry.a2a import MOUNT_PATH
from agent_registry.a2a_app import create_registry_a2a_app
from agent_registry.a2a_auth import GoogleTokenVerifier
from agent_registry.llm import ModelLimiter
from agent_registry.models import Agent
from application_services.chat import a2a_client
from application_services.database.session import get_db
from application_services.main import app as backend_app
from conversation_agent import expert_client, gemini, registry_client
from conversation_agent.run import create_app as create_chris_app
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session, sessionmaker

from tests.databases import chat_system_engine, registry_engine

from .conftest import CHRIS_ORIGIN, reply

ALLOWED_CALLER = "chris-runtime@osu-genesis-hub.iam.gserviceaccount.com"
HTTPS_REGISTRY_ORIGIN = "https://registry.test"


def _make_fake_google_token(email: str, audience: str) -> str:
    header = base64.urlsafe_b64encode(b'{"alg":"RS256"}').rstrip(b"=").decode()
    payload = (
        base64.urlsafe_b64encode(
            json.dumps(
                {
                    "email": email,
                    "email_verified": True,
                    "aud": audience,
                    "exp": time.time() + 3600,
                }
            ).encode()
        )
        .rstrip(b"=")
        .decode()
    )
    return f"{header}.{payload}.sig"


def _verify_fake_google_token(token: str, expected_audience: str) -> dict:
    parts = token.split(".")
    if len(parts) != 3:
        raise ValueError("Invalid token format")
    padded = parts[1] + "=" * (-len(parts[1]) % 4)
    claims = json.loads(base64.urlsafe_b64decode(padded))
    if claims.get("aud") != expected_audience:
        raise ValueError("Wrong audience")
    return claims


@pytest.fixture
def google_auth_stack(tmp_path, monkeypatch: pytest.MonkeyPatch):
    """Chat -> Chris -> Registry with GoogleTokenVerifier enforcing Bearer ID tokens."""
    for name in (
        "REGISTRY_A2A_AUTH",
        "REGISTRY_A2A_AUDIENCE",
        "K_SERVICE",
        "K_REVISION",
        "K_CONFIGURATION",
    ):
        monkeypatch.delenv(name, raising=False)
    registry_client.clear_token_cache()

    monkeypatch.setenv("CHRIS_PUBLIC_URL", CHRIS_ORIGIN)
    monkeypatch.setenv("CHRIS_A2A_URL", f"{CHRIS_ORIGIN}/chris/a2a/")
    monkeypatch.setenv("REGISTRY_A2A_URL", f"{HTTPS_REGISTRY_ORIGIN}{MOUNT_PATH}")
    monkeypatch.setenv("REGISTRY_A2A_AUTH", "google")

    async def expert_answer(endpoint, message, history):
        return "Expert answer."

    async def unavailable_fallback(message, history):
        raise gemini.GeminiUnavailable("No fallback configured for this test.")

    monkeypatch.setattr(expert_client, "send_message", expert_answer)
    monkeypatch.setattr(gemini, "answer", unavailable_fallback)

    chat_engine = chat_system_engine(tmp_path / "chat-system.db")
    agents_engine = registry_engine(tmp_path / "registry.db")
    chat_factory = sessionmaker(bind=chat_engine, expire_on_commit=False)
    reg_factory = sessionmaker(bind=agents_engine, expire_on_commit=False)

    with reg_factory() as db:
        db.add(
            Agent(
                id="math-expert",
                name="Math Expert",
                description="Arithmetic and percentages.",
                endpoint_url="https://math-expert.example.test/rpc",
                card_url="https://math-expert.example.test/card.json",
                trust_tier="public",
                skills=[{"name": "math", "tags": ["math"]}],
                is_active=True,
                status="approved",
            )
        )
        db.commit()

    async def fake_model(system: str, user: str, schema: dict) -> str:
        return reply("math-expert", 0.95, "Matches math.")

    verifier = GoogleTokenVerifier(
        audience=HTTPS_REGISTRY_ORIGIN,
        allowed_callers={ALLOWED_CALLER},
        verify_token=_verify_fake_google_token,
    )
    registry_root = FastAPI()
    registry_root.mount(
        MOUNT_PATH,
        create_registry_a2a_app(
            base_url=HTTPS_REGISTRY_ORIGIN,
            verifier=verifier,
            session_factory=reg_factory,
            call_llm=fake_model,
            limiter=ModelLimiter(4, 1),
        ),
    )

    chris_app = create_chris_app()

    def override_get_db() -> Iterator[Session]:
        db = chat_factory()
        try:
            yield db
        finally:
            db.close()

    backend_app.dependency_overrides[get_db] = override_get_db
    monkeypatch.setattr(
        registry_client,
        "_http_client",
        lambda timeout: httpx.AsyncClient(
            transport=httpx.ASGITransport(app=registry_root),
            timeout=timeout,
        ),
    )
    monkeypatch.setattr(
        a2a_client,
        "_http_client",
        lambda: httpx.AsyncClient(transport=httpx.ASGITransport(app=chris_app)),
    )

    with TestClient(backend_app) as client:
        yield client

    backend_app.dependency_overrides.clear()
    registry_client.clear_token_cache()
    chat_engine.dispose()
    agents_engine.dispose()


def test_allowed_service_account_token_routes_to_expert(
    google_auth_stack: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        registry_client,
        "_fetch_google_id_token",
        lambda audience: _make_fake_google_token(ALLOWED_CALLER, audience),
    )
    resp = google_auth_stack.post("/chat/message", json={"message": "What is 2+2?"})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["response"] == "Expert answer."
    assert body["routing"]["status"] == "selected"
    assert body["routing"]["agent"]["id"] == "math-expert"


def test_disallowed_service_account_is_rejected_by_registry(
    google_auth_stack: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        registry_client,
        "_fetch_google_id_token",
        lambda audience: _make_fake_google_token(
            "unauthorized@osu-genesis-hub.iam.gserviceaccount.com", audience
        ),
    )
    resp = google_auth_stack.post("/chat/message", json={"message": "What is 2+2?"})
    assert resp.status_code == 503


def test_wrong_audience_token_is_rejected_by_registry(
    google_auth_stack: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("REGISTRY_A2A_AUDIENCE", "https://wrong-audience.example.test")
    monkeypatch.setattr(
        registry_client,
        "_fetch_google_id_token",
        lambda audience: _make_fake_google_token(ALLOWED_CALLER, audience),
    )
    resp = google_auth_stack.post("/chat/message", json={"message": "What is 2+2?"})
    assert resp.status_code == 503


def test_http_registry_url_in_google_auth_mode_does_not_fetch_or_send_token(
    google_auth_stack: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("REGISTRY_A2A_URL", f"http://registry.test{MOUNT_PATH}")
    token_fetches = 0
    http_calls = 0

    def fail_if_fetched(audience: str) -> str:
        nonlocal token_fetches
        token_fetches += 1
        return _make_fake_google_token(ALLOWED_CALLER, audience)

    def fail_if_http(timeout: float) -> httpx.AsyncClient:
        nonlocal http_calls
        http_calls += 1
        raise AssertionError("HTTP client should not be created for an HTTP URL.")

    monkeypatch.setattr(registry_client, "_fetch_google_id_token", fail_if_fetched)
    monkeypatch.setattr(registry_client, "_http_client", fail_if_http)
    resp = google_auth_stack.post("/chat/message", json={"message": "What is 2+2?"})
    assert resp.status_code == 503
    assert token_fetches == 0
    assert http_calls == 0
