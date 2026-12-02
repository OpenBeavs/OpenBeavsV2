"""Regression tests verifying OAuth credentials do not enter Uvicorn access logs or referrers."""

import io
import logging
import threading
import time
from unittest.mock import AsyncMock, patch

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient
from sqlalchemy.orm import sessionmaker
from uvicorn.logging import AccessFormatter

from application_services.auth.config import STATE_COOKIE_NAME
from application_services.auth.verifier import create_state_token
from application_services.database.base import ChatSystemBase
from application_services.database.session import get_db
from application_services.main import _StripAccessLogQueryFilter, app
from tests.databases import chat_system_engine


@pytest.fixture
def isolated_db(monkeypatch: pytest.MonkeyPatch):
    """Provide an isolated SQLite database and clean Microsoft config for callback tests."""
    monkeypatch.setenv("AUTH_BYPASS_DEV", "true")
    monkeypatch.setenv("MICROSOFT_CLIENT_ID", "mock-client-id")
    monkeypatch.setenv(
        "MICROSOFT_CLIENT_TENANT_ID", "298c9332-f28e-4898-a72e-fa3fa78319e4"
    )
    engine = chat_system_engine()
    session_local = sessionmaker(
        autocommit=False, autoflush=False, bind=engine, expire_on_commit=False
    )
    session = session_local()

    def override_get_db():
        try:
            yield session
        finally:
            pass

    app.dependency_overrides[get_db] = override_get_db
    try:
        yield session
    finally:
        app.dependency_overrides.clear()
        session.close()
        ChatSystemBase.metadata.drop_all(bind=engine)
        engine.dispose()


def test_strip_access_log_query_filter_handles_uvicorn_and_string_records() -> None:
    """Filter strips query strings from both Uvicorn 5-tuple args and plain messages."""
    log_filter = _StripAccessLogQueryFilter()

    tuple_record = logging.LogRecord(
        name="uvicorn.access",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg='%s - "%s %s HTTP/%s" %d',
        args=(
            "127.0.0.1:5000",
            "GET",
            "/oauth/microsoft/callback?code=SECRET_CODE&state=SECRET_STATE",
            "1.1",
            200,
        ),
        exc_info=None,
    )
    assert log_filter.filter(tuple_record) is True
    formatted = AccessFormatter(
        fmt='%(levelprefix)s %(client_addr)s - "%(request_line)s" %(status_code)s',
        use_colors=False,
    ).format(tuple_record)
    assert "/oauth/microsoft/callback HTTP/1.1" in formatted
    assert "SECRET_CODE" not in formatted
    assert "SECRET_STATE" not in formatted
    assert "?" not in formatted

    plain_record = logging.LogRecord(
        name="uvicorn.access",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg='127.0.0.1 - "GET /auth/callback?code=RAW_SECRET&state=RAW_STATE HTTP/1.1" 400',
        args=(),
        exc_info=None,
    )
    assert log_filter.filter(plain_record) is True
    assert "RAW_SECRET" not in plain_record.getMessage()
    assert "RAW_STATE" not in plain_record.getMessage()
    assert "/auth/callback HTTP/1.1" in plain_record.getMessage()


def test_uvicorn_access_log_omits_oauth_callback_query_strings(isolated_db) -> None:
    """Real Uvicorn access logging never logs OAuth callback code or state query params."""
    access_logger = logging.getLogger("uvicorn.access")
    previous_handlers = list(access_logger.handlers)
    previous_level = access_logger.level
    previous_propagate = access_logger.propagate

    buffer = io.StringIO()
    capture_handler = logging.StreamHandler(buffer)
    capture_handler.setFormatter(
        AccessFormatter(
            fmt='%(levelprefix)s %(client_addr)s - "%(request_line)s" %(status_code)s',
            use_colors=False,
        )
    )

    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host="127.0.0.1",
            port=0,
            log_level="info",
            access_log=True,
        )
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 15
        while not server.started and thread.is_alive() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert server.started, "uvicorn server did not start"

        access_logger.addHandler(capture_handler)
        port = server.servers[0].sockets[0].getsockname()[1]

        with httpx.Client(trust_env=False, timeout=5) as http:
            for path in (
                "/oauth/microsoft/callback",
                "/auth/callback",
                "/auth/step-up/callback",
            ):
                resp = http.get(
                    f"http://127.0.0.1:{port}{path}",
                    params={
                        "code": "SECRET_OAUTH_CODE",
                        "state": "SECRET_OAUTH_STATE",
                    },
                )
                assert resp.status_code == 400
                assert resp.headers.get("referrer-policy") == "no-referrer"
    finally:
        server.should_exit = True
        thread.join(timeout=10)
        access_logger.handlers = previous_handlers
        access_logger.setLevel(previous_level)
        access_logger.propagate = previous_propagate

    output = buffer.getvalue()
    assert "GET /oauth/microsoft/callback HTTP/1.1" in output
    assert "GET /auth/callback HTTP/1.1" in output
    assert "GET /auth/step-up/callback HTTP/1.1" in output
    assert "SECRET_OAUTH_CODE" not in output
    assert "SECRET_OAUTH_STATE" not in output
    assert "?" not in output


def test_callback_success_and_guest_transfer_redirect_suppress_referrer(
    isolated_db,
) -> None:
    """Successful callback HTML and guest-transfer redirect set Referrer-Policy: no-referrer."""
    claims = {
        "tid": "298c9332-f28e-4898-a72e-fa3fa78319e4",
        "oid": "e9625aec-b194-47db-a597-ac66b1aad397",
        "email": "beaver@oregonstate.edu",
        "name": "Benny Beaver",
    }
    with (
        patch(
            "application_services.auth.router.exchange_microsoft_code",
            new_callable=AsyncMock,
            return_value={"id_token": "fake-id-token"},
        ),
        patch(
            "application_services.auth.router.verify_microsoft_id_token",
            return_value=claims,
        ),
    ):
        client = TestClient(app)

        # Standard popup callback
        state = create_state_token(purpose="login")
        client.cookies.set(STATE_COOKIE_NAME, state)
        resp = client.get(
            "/oauth/microsoft/callback",
            params={"code": "secret-code", "state": state},
        )
        assert resp.status_code == 200
        assert resp.headers.get("referrer-policy") == "no-referrer"

        # Same-tab guest transfer redirect callback
        transfer_state = create_state_token(
            purpose="login", guest_transfer_challenge="a" * 64
        )
        client.cookies.set(STATE_COOKIE_NAME, transfer_state)
        redirect_resp = client.get(
            "/oauth/microsoft/callback",
            params={"code": "secret-code", "state": transfer_state},
            follow_redirects=False,
        )
        assert redirect_resp.status_code == 303
        assert redirect_resp.headers.get("referrer-policy") == "no-referrer"
