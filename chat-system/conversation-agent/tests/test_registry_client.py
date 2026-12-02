"""Chris's registry client: the request it sends and how it reads the reply.

Uses the real A2A SDK against an in-memory fake registry. How Chat reads Chris's reply,
and the whole pipeline (Chat -> Chris -> a real registry), are tested where all three
systems are installed together.

The registry's reply is one text part holding compact JSON (``{"agent": {"id",
"endpoint_url", "name", "description"}}`` or ``{"agent": "none"}``); a failed selection
is an A2A error whose message is a short code.
"""

import asyncio
import base64
import json
import time

import httpx
import pytest
from google.auth.exceptions import GoogleAuthError

from conversation_agent import registry_client, routing

RPC_URL = "http://registry.example.test/a2a/registry/"


@pytest.fixture(autouse=True)
def reset_registry_auth_env(monkeypatch: pytest.MonkeyPatch):
    """Ensure tests start in clean local-dev mode with an empty token cache."""
    for name in (
        "REGISTRY_A2A_AUTH",
        "REGISTRY_A2A_AUDIENCE",
        "K_SERVICE",
        "K_REVISION",
        "K_CONFIGURATION",
    ):
        monkeypatch.delenv(name, raising=False)
    registry_client.clear_token_cache()
    yield
    registry_client.clear_token_cache()


def _fake_jwt(exp: float) -> str:
    header = base64.urlsafe_b64encode(b'{"alg":"RS256"}').rstrip(b"=").decode()
    payload = (
        base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode())
        .rstrip(b"=")
        .decode()
    )
    return f"{header}.{payload}.sig"
SELECTED = {
    "agent": {
        "id": "library-agent",
        "endpoint_url": "https://example.com/a2a/",
        "name": "Library Agent",
        "description": "Finds research resources.",
    }
}
CARD = {
    "name": "registry",
    "supportedInterfaces": [
        {"url": RPC_URL, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}
    ],
}


def fake_registry(
    monkeypatch,
    *,
    text=None,
    error=None,
    seen: list | None = None,
    base_url: str = "http://registry.example.test/a2a/registry",
):
    """Point Chris at an in-memory registry that replies with ``text`` or fails with
    the A2A error ``(rpc_code, message)``."""
    monkeypatch.setenv("REGISTRY_A2A_URL", base_url)
    card = {
        "name": "registry",
        "supportedInterfaces": [
            {
                "url": f"{base_url.rstrip('/')}/",
                "protocolBinding": "JSONRPC",
                "protocolVersion": "1.0",
            }
        ],
    }

    def respond(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        if request.method == "GET":
            return httpx.Response(200, json=card)
        body = json.loads(request.content)
        if error is not None:
            rpc_code, message = error
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "error": {"code": rpc_code, "message": message},
                },
            )
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": body["id"],
                "result": {
                    "message": {
                        "messageId": "selection",
                        "role": "ROLE_AGENT",
                        "parts": [{"text": text}],
                    }
                },
            },
        )

    monkeypatch.setattr(
        registry_client,
        "_http_client",
        lambda timeout: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
    )


def select(message="Choose", history=None):
    return asyncio.run(registry_client.select_agent(message, history or []))


class TestRequest:
    def test_it_discovers_the_card_then_sends_question_and_history(
        self, monkeypatch
    ) -> None:
        seen: list[httpx.Request] = []
        fake_registry(monkeypatch, text='{"agent":"none"}', seen=seen)
        history = [{"role": "user", "content": "Earlier question"}]
        select("Choose an agent", history)

        assert [r.method for r in seen] == ["GET", "POST"]
        assert str(seen[0].url) == (
            "http://registry.example.test/a2a/registry/.well-known/agent-card.json"
        )
        body = json.loads(seen[1].content)
        assert body["method"] == "SendMessage"
        parts = body["params"]["message"]["parts"]
        assert parts[0] == {"text": "Choose an agent"}
        assert parts[1]["data"] == {"history": history}  # the documented contract
        assert "history" not in body["params"].get("metadata", {})

    def test_no_credential_is_sent_in_dev_mode(self, monkeypatch) -> None:
        """Local-development mode sends no Authorization header."""
        seen: list[httpx.Request] = []
        fake_registry(monkeypatch, text='{"agent":"none"}', seen=seen)
        select()
        assert all("authorization" not in r.headers for r in seen)

    def test_google_mode_attaches_id_token_with_default_origin_audience(
        self, monkeypatch
    ) -> None:
        seen: list[httpx.Request] = []
        fake_registry(
            monkeypatch,
            text='{"agent":"none"}',
            seen=seen,
            base_url="https://registry.example.test/a2a/registry",
        )
        monkeypatch.setenv("REGISTRY_A2A_AUTH", "google")
        audiences: list[str] = []
        token = _fake_jwt(time.time() + 3600)

        def fetch(audience: str) -> str:
            audiences.append(audience)
            return token

        monkeypatch.setattr(registry_client, "_fetch_google_id_token", fetch)
        result = select()

        assert result.status == routing.NO_MATCH
        assert audiences == ["https://registry.example.test"]
        assert len(seen) == 2
        assert all(r.headers.get("authorization") == f"Bearer {token}" for r in seen)

    def test_cloud_run_defaults_to_google_auth_and_uses_explicit_audience(
        self, monkeypatch
    ) -> None:
        seen: list[httpx.Request] = []
        fake_registry(
            monkeypatch,
            text='{"agent":"none"}',
            seen=seen,
            base_url="https://registry.example.test/a2a/registry",
        )
        monkeypatch.setenv("K_SERVICE", "conversation-agent")
        monkeypatch.setenv("REGISTRY_A2A_AUDIENCE", "https://custom.audience.test")
        audiences: list[str] = []
        token = _fake_jwt(time.time() + 3600)

        def fetch(audience: str) -> str:
            audiences.append(audience)
            return token

        monkeypatch.setattr(registry_client, "_fetch_google_id_token", fetch)
        assert select().status == routing.NO_MATCH
        assert audiences == ["https://custom.audience.test"]
        assert seen[1].headers.get("authorization") == f"Bearer {token}"

    def test_google_token_is_cached_and_refreshed_near_expiry(
        self, monkeypatch
    ) -> None:
        fake_registry(
            monkeypatch,
            text='{"agent":"none"}',
            base_url="https://registry.example.test/a2a/registry",
        )
        monkeypatch.setenv("REGISTRY_A2A_AUTH", "google")
        calls = 0

        def fetch_fresh(audience: str) -> str:
            nonlocal calls
            calls += 1
            return _fake_jwt(time.time() + 3600)

        monkeypatch.setattr(registry_client, "_fetch_google_id_token", fetch_fresh)
        assert select().status == routing.NO_MATCH
        assert select().status == routing.NO_MATCH
        assert calls == 1

        # Token within the 60s expiry skew forces a fresh fetch on the next call.
        monkeypatch.setattr(
            registry_client,
            "_fetch_google_id_token",
            lambda audience: _fake_jwt(time.time() + 30),
        )
        registry_client.clear_token_cache()
        assert select().status == routing.NO_MATCH
        monkeypatch.setattr(registry_client, "_fetch_google_id_token", fetch_fresh)
        assert select().status == routing.NO_MATCH
        assert calls == 2

    def test_google_token_is_not_sent_to_a_different_origin(
        self, monkeypatch
    ) -> None:
        seen: list[httpx.Request] = []
        monkeypatch.setenv(
            "REGISTRY_A2A_URL", "https://registry.example.test/a2a/registry"
        )
        monkeypatch.setenv("REGISTRY_A2A_AUTH", "google")
        monkeypatch.setattr(
            registry_client,
            "_fetch_google_id_token",
            lambda audience: _fake_jwt(time.time() + 3600),
        )
        other_card = {
            "name": "registry",
            "supportedInterfaces": [
                {
                    "url": "https://other.example.test/a2a/registry/",
                    "protocolBinding": "JSONRPC",
                    "protocolVersion": "1.0",
                }
            ],
        }

        def respond(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            if request.method == "GET":
                return httpx.Response(200, json=other_card)
            body = json.loads(request.content)
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "message": {
                            "messageId": "selection",
                            "role": "ROLE_AGENT",
                            "parts": [{"text": '{"agent":"none"}'}],
                        }
                    },
                },
            )

        monkeypatch.setattr(
            registry_client,
            "_http_client",
            lambda timeout: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
        )
        assert select().status == routing.NO_MATCH
        assert "authorization" in seen[0].headers
        assert "authorization" not in seen[1].headers

    @pytest.mark.parametrize(
        ("env_name", "env_value", "registry_url"),
        [
            ("REGISTRY_A2A_AUTH", "google", "http://registry.example.test/a2a/registry"),
            ("K_SERVICE", "conversation-agent", "http://registry.example.test/a2a/registry"),
            ("K_REVISION", "conversation-agent-00001", "http://registry.example.test/a2a/registry"),
            ("K_CONFIGURATION", "conversation-agent", "http://registry.example.test/a2a/registry"),
            ("K_SERVICE", "conversation-agent", None),
        ],
    )
    def test_google_auth_rejects_http_registry_url_before_fetching_or_sending_token(
        self, monkeypatch, env_name: str, env_value: str, registry_url: str | None
    ) -> None:
        monkeypatch.setenv(env_name, env_value)
        if registry_url is None:
            monkeypatch.delenv("REGISTRY_A2A_URL", raising=False)
        else:
            monkeypatch.setenv("REGISTRY_A2A_URL", registry_url)

        token_fetches = 0
        http_calls = 0

        def fail_if_called(audience: str) -> str:
            nonlocal token_fetches
            token_fetches += 1
            return _fake_jwt(time.time() + 3600)

        def fail_http(timeout: float) -> httpx.AsyncClient:
            nonlocal http_calls
            http_calls += 1
            raise AssertionError("HTTP client should not be created for an HTTP URL.")

        monkeypatch.setattr(registry_client, "_fetch_google_id_token", fail_if_called)
        monkeypatch.setattr(registry_client, "_http_client", fail_http)

        result = select()
        assert result.error_code == "registry_not_configured"
        assert result.retryable is False
        assert token_fetches == 0
        assert http_calls == 0

    def test_google_mode_blocks_http_rpc_url_from_card_before_sending(
        self, monkeypatch
    ) -> None:
        seen: list[httpx.Request] = []
        monkeypatch.setenv(
            "REGISTRY_A2A_URL", "https://registry.example.test/a2a/registry"
        )
        monkeypatch.setenv("REGISTRY_A2A_AUTH", "google")
        monkeypatch.setattr(
            registry_client,
            "_fetch_google_id_token",
            lambda audience: _fake_jwt(time.time() + 3600),
        )
        downgraded_card = {
            "name": "registry",
            "supportedInterfaces": [
                {
                    "url": "http://registry.example.test/a2a/registry/",
                    "protocolBinding": "JSONRPC",
                    "protocolVersion": "1.0",
                }
            ],
        }

        def respond(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            return httpx.Response(200, json=downgraded_card)

        monkeypatch.setattr(
            registry_client,
            "_http_client",
            lambda timeout: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
        )
        result = select()
        assert result.error_code == "registry_unreachable"
        assert len(seen) == 1
        assert seen[0].method == "GET"
        assert seen[0].url.scheme == "https"
        assert "authorization" in seen[0].headers

    def test_dev_auth_is_rejected_on_cloud_run(self, monkeypatch) -> None:
        monkeypatch.setenv("K_SERVICE", "conversation-agent")
        monkeypatch.setenv("REGISTRY_A2A_AUTH", "dev")
        result = select()
        assert result.error_code == "registry_not_configured"
        assert result.retryable is False

    def test_unknown_auth_mode_fails_closed(self, monkeypatch) -> None:
        monkeypatch.setenv("REGISTRY_A2A_AUTH", "unknown")
        result = select()
        assert result.error_code == "registry_not_configured"
        assert result.retryable is False

    def test_token_fetch_failure_returns_auth_rejected_without_leaking_details(
        self, monkeypatch, caplog
    ) -> None:
        monkeypatch.setenv(
            "REGISTRY_A2A_URL", "https://registry.example.test/a2a/registry"
        )
        monkeypatch.setenv("REGISTRY_A2A_AUTH", "google")

        def fail(audience: str) -> str:
            raise GoogleAuthError("SECRET metadata failure")

        monkeypatch.setattr(registry_client, "_fetch_google_id_token", fail)
        result = select()
        assert result.error_code == "registry_auth_rejected"
        assert result.retryable is False
        assert "SECRET" not in caplog.text
        assert "SECRET" not in repr(result)


class TestReadingTheReply:
    def test_selected(self, monkeypatch) -> None:
        fake_registry(monkeypatch, text=json.dumps(SELECTED))
        result = select()
        assert result.status == routing.SELECTED
        assert result.agent.id == "library-agent"
        assert result.agent.endpoint_url == "https://example.com/a2a/"
        assert result.agent.name == "Library Agent"
        assert result.agent.description == "Finds research resources."

    def test_no_match(self, monkeypatch) -> None:
        fake_registry(monkeypatch, text='{"agent":"none"}')
        result = select()
        assert result.status == routing.NO_MATCH and result.agent is None

    def test_the_task_form_of_a_reply_is_read_too(self, monkeypatch) -> None:
        """A completed Task with the JSON in an artifact is accepted (as before)."""
        monkeypatch.setenv(
            "REGISTRY_A2A_URL", "http://registry.example.test/a2a/registry"
        )

        def respond(request):
            if request.method == "GET":
                return httpx.Response(200, json=CARD)
            body = json.loads(request.content)
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "task": {
                            "id": "t",
                            "status": {"state": "TASK_STATE_COMPLETED"},
                            "artifacts": [
                                {
                                    "artifactId": "a",
                                    "parts": [{"text": '{"agent":"none"}'}],
                                }
                            ],
                        }
                    },
                },
            )

        monkeypatch.setattr(
            registry_client,
            "_http_client",
            lambda timeout: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
        )
        assert select().status == routing.NO_MATCH

    @pytest.mark.parametrize(
        "bad",
        [
            "prose",
            "{nope",
            "[]",
            "{}",
            '{"agent": null}',
            '{"agent": "unknown"}',
            '{"agent": {"id": "x"}}',
            '{"agent": {"id": "x", "endpoint_url": "https://e.test"}}',
            '{"agent": {"id": "x", "endpoint_url": "https://e.test", "name": "X"}}',
            '{"agent": {"id": "x", "endpoint_url": "https://e.test", "name": "X", "description": null, "card_url": "https://e.test/card"}}',
            '{"agent": "none", "confidence": 0.9}',
            '{"status": "selected", "agent": {"id": "x", "endpoint_url": "https://e.test"}}',
        ],
    )
    def test_anything_else_is_an_invalid_reply(self, bad, monkeypatch) -> None:
        fake_registry(monkeypatch, text=bad)
        result = select()
        assert result.error_code == "registry_invalid_reply"
        assert result.source == "chris" and result.retryable is False


class TestRegistryReportedFailures:
    """The registry fails with an A2A error whose message is a code."""

    @pytest.mark.parametrize(
        ("code", "retryable"),
        [
            ("selection_unavailable", True),
            ("selection_busy", True),
            ("agent_unavailable", True),
            ("not_configured", False),
            ("registry_capacity_exceeded", False),
        ],
    )
    def test_the_code_and_a_registry_source_are_kept(
        self, code, retryable, monkeypatch
    ) -> None:
        fake_registry(monkeypatch, error=(-32603, code))
        result = select()
        assert result.status == routing.ERROR
        assert (result.error_code, result.retryable, result.source) == (
            code,
            retryable,
            "registry",
        )

    def test_invalid_params_maps_to_invalid_request(self, monkeypatch) -> None:
        fake_registry(monkeypatch, error=(-32602, "invalid_request"))
        result = select()
        assert (result.error_code, result.source) == ("invalid_request", "registry")

    @pytest.mark.parametrize("message", ["surprise", "SECRET internal detail", ""])
    def test_an_unknown_message_is_not_trusted_as_a_code(
        self, message, monkeypatch
    ) -> None:
        fake_registry(monkeypatch, error=(-32603, message))
        result = select()
        assert result.error_code == "registry_protocol_error"
        assert result.source == "chris" and "SECRET" not in repr(result)


class TestFailuresAreResultsNotExceptions:
    @pytest.mark.parametrize(
        "endpoint", ["file:///registry", "http://host:bad/", "http://u:p@host/"]
    )
    def test_a_bad_registry_url_is_reported_before_any_network(
        self, endpoint, monkeypatch
    ) -> None:
        monkeypatch.setenv("REGISTRY_A2A_URL", endpoint)
        result = select()
        assert result.error_code == "registry_not_configured"
        assert result.retryable is False

    @pytest.mark.parametrize(
        ("failure", "code"),
        [
            ("timeout", "registry_timeout"),
            ("connection", "registry_unreachable"),
            ("malformed", "registry_unreachable"),  # the card is not valid JSON
        ],
    )
    def test_transport_errors_are_coded_and_sanitized(
        self, failure, code, monkeypatch
    ) -> None:
        monkeypatch.setenv("REGISTRY_A2A_URL", "http://registry.example.test/")

        def respond(request):
            if failure == "timeout":
                raise httpx.ReadTimeout("private upstream details")
            if failure == "connection":
                raise httpx.ConnectError("private upstream details")
            return httpx.Response(200, text="private upstream details")

        monkeypatch.setattr(
            registry_client,
            "_http_client",
            lambda timeout: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
        )
        result = select()
        assert result.error_code == code and result.source == "chris"
        assert "private" not in repr(result)

    def test_the_whole_exchange_has_one_deadline(self, monkeypatch) -> None:
        monkeypatch.setenv("REGISTRY_A2A_URL", "http://registry.example.test/")
        monkeypatch.setenv("REGISTRY_A2A_TIMEOUT_SECONDS", "1")

        async def respond(request):
            await asyncio.sleep(5)
            return httpx.Response(200)

        monkeypatch.setattr(
            registry_client,
            "_http_client",
            lambda timeout: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
        )
        assert select().error_code == "registry_timeout"


class TestTimeoutSetting:
    def test_default_covers_the_registry_worst_case(self, monkeypatch) -> None:
        monkeypatch.delenv("REGISTRY_A2A_TIMEOUT_SECONDS", raising=False)
        assert registry_client.timeout_seconds() == 14.0

    def test_setting_is_used(self, monkeypatch) -> None:
        monkeypatch.setenv("REGISTRY_A2A_TIMEOUT_SECONDS", "6")
        assert registry_client.timeout_seconds() == 6

    @pytest.mark.parametrize("bad", ["0", "-1", "abc", "nan", "inf", "61", ""])
    def test_bad_values_use_the_default(self, bad, monkeypatch) -> None:
        monkeypatch.setenv("REGISTRY_A2A_TIMEOUT_SECONDS", bad)
        assert registry_client.timeout_seconds() == 14.0
