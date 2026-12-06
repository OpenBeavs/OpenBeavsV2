"""Guest imports require the originating login and write each batch exactly once."""

import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from importlib import import_module
from types import SimpleNamespace
from unittest.mock import AsyncMock

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from application_services.auth.bind_legacy_users import LegacyBinding, bind_legacy_users
from application_services.auth.config import AuthConfig
from application_services.chat.a2a_client import ChrisReply
from application_services.chat.schemas import RoutedAgent, RoutingInfo
from application_services.database.base import ChatSystemBase
from application_services.database.session import get_db
from application_services.main import app
from application_services.models import Chat, GuestImport, Message, User

ORIGIN = "http://localhost:5173"
TID = "298c9332-f28e-4898-a72e-fa3fa78319e4"
OID = "e9625aec-b194-47db-a597-ac66b1aad397"
OTHER_OID = "1b7e5c5b-b989-4af8-b3a9-f5da3c3819fc"
PROOF = "23" * 32
CHALLENGE = hashlib.sha256(bytes.fromhex(PROOF)).hexdigest()
AUTHORIZE = {"Origin": ORIGIN, "X-Guest-Transfer-Challenge": CHALLENGE}
IMPORT = {"Origin": ORIGIN, "X-Guest-Transfer-Proof": PROOF}
BATCH = {
    "chats": [
        {
            "ref": "guest-1",
            "pinned": True,
            "messages": [
                {"role": "user", "content": "A question"},
                {"role": "assistant", "content": "A reply"},
            ],
        }
    ]
}


@pytest.fixture
def db_factory(monkeypatch, tmp_path):
    """Give concurrent imports independent database connections."""
    monkeypatch.setenv("AUTH_BYPASS_DEV", "true")
    monkeypatch.setenv("FRONTEND_ORIGIN", ORIGIN)
    monkeypatch.setenv("MICROSOFT_CLIENT_TENANT_ID", TID)
    monkeypatch.setenv("MICROSOFT_CLIENT_ID", "mock-client-id")
    engine = create_engine(
        os.environ.get("TEST_CHAT_SYSTEM_DATABASE_URL")
        or f"sqlite:///{tmp_path / 'import.db'}"
    )
    ChatSystemBase.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    def get_test_db():
        with factory() as db:
            yield db

    app.dependency_overrides[get_db] = get_test_db
    yield factory
    app.dependency_overrides.clear()
    ChatSystemBase.metadata.drop_all(engine)
    engine.dispose()


def test_import_declines_unauthenticated_wrong_origin_and_wrong_sign_in(db_factory):
    client = TestClient(app)
    assert (
        client.post("/chat/chats/import", headers=IMPORT, json=BATCH).status_code == 401
    )
    assert (
        client.post(
            "/auth/authorize", headers={**AUTHORIZE, "Origin": "https://other.example"}
        ).status_code
        == 403
    )
    login = client.post("/auth/dev/login", headers=AUTHORIZE, json={})
    assert login.status_code == 200
    token = login.json()["access_token"]
    assert client.get("/auth/me").json()["guest_transfer_challenge"] == CHALLENGE
    assert (
        client.get("/auth/me", headers={"Authorization": f"Bearer {token}"}).json()[
            "guest_transfer_challenge"
        ]
        is None
    )
    assert (
        TestClient(app)
        .post(
            "/chat/chats/import",
            headers={**IMPORT, "Authorization": f"Bearer {token}"},
            json=BATCH,
        )
        .status_code
        == 401
    )
    for headers in (
        {**IMPORT, "Origin": "https://other.example"},
        {"Origin": ORIGIN},
        {**IMPORT, "X-Guest-Transfer-Proof": "29" * 32},
    ):
        assert (
            client.post("/chat/chats/import", headers=headers, json=BATCH).status_code
            == 403
        )
    assert (
        client.post(
            "/auth/dev/login", json={"email": "other@oregonstate.edu"}
        ).status_code
        == 200
    )
    assert (
        client.post("/chat/chats/import", headers=IMPORT, json=BATCH).status_code == 403
    )
    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(Chat)) == 0


def test_import_validation_redacts_body_and_expiry_prevents_writes(
    db_factory, monkeypatch
):
    client = TestClient(app)
    assert client.post("/auth/dev/login", headers=AUTHORIZE, json={}).status_code == 200
    assert (
        client.post("/chat/chats/import", headers=IMPORT, content=b"{}").status_code
        == 415
    )
    large = client.post(
        "/chat/chats/import",
        headers={**IMPORT, "Content-Type": "application/json"},
        content=b"x" * (1024 * 1024 + 1),
    )
    assert large.status_code == 413
    malformed = client.post(
        "/chat/chats/import", headers=IMPORT, json={**BATCH, "user_id": "private-value"}
    )
    assert malformed.status_code == 422
    assert "private-value" not in malformed.text
    later = time.time() + 901
    monkeypatch.setattr("application_services.auth.verifier.time.time", lambda: later)
    assert (
        client.post("/chat/chats/import", headers=IMPORT, json=BATCH).status_code == 403
    )
    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(GuestImport)) == 0


def test_concurrent_import_retry_and_cross_user_access(db_factory):
    client = TestClient(app)
    assert client.post("/auth/dev/login", headers=AUTHORIZE, json={}).status_code == 200
    cookies = dict(client.cookies)

    def submit():
        return TestClient(app, cookies=cookies).post(
            "/chat/chats/import", headers=IMPORT, json=BATCH
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        one, two = pool.submit(submit), pool.submit(submit)
        first, second = one.result(), two.result()
    assert first.status_code == second.status_code == 200
    assert first.json() == second.json()
    chat_id = first.json()["chat_ids"]["guest-1"]
    detail = client.get(f"/chat/chats/{chat_id}").json()
    assert detail["title"] == "A question"
    assert detail["is_pinned"] is True
    assert [message["content"] for message in detail["messages"]] == [
        "A question",
        "A reply",
    ]
    assert detail["messages"][1]["imported_from_guest"] is True
    assert detail["messages"][1]["routing"] is None
    changed = {"chats": [{**BATCH["chats"][0], "pinned": False}]}
    assert (
        client.post("/chat/chats/import", headers=IMPORT, json=changed).status_code
        == 409
    )
    other = TestClient(app)
    assert (
        other.post(
            "/auth/dev/login", json={"email": "other@oregonstate.edu"}
        ).status_code
        == 200
    )
    assert other.get("/chat/chats").json() == []
    assert other.get(f"/chat/chats/{chat_id}").status_code == 404
    assert (
        other.post(
            "/chat/message", json={"chat_id": chat_id, "message": "Follow-up"}
        ).status_code
        == 404
    )
    with db_factory() as db:
        receipt = db.scalars(select(GuestImport)).one()
        legacy_payload = json.dumps(BATCH, separators=(",", ":")).encode()
        assert receipt.payload_digest == hashlib.sha256(legacy_payload).hexdigest()
        assert db.scalar(select(func.count()).select_from(Message)) == 2
    assert client.delete(f"/chat/chats/{chat_id}").status_code == 204
    assert (
        client.post("/chat/chats/import", headers=IMPORT, json=BATCH).json()
        == first.json()
    )
    assert client.get("/chat/chats").json() == []


def test_import_custom_title_is_validated_and_part_of_the_receipt(db_factory):
    client = TestClient(app)
    assert client.post("/auth/dev/login", headers=AUTHORIZE, json={}).status_code == 200
    automatic = BATCH["chats"][0]
    renamed = {**automatic, "ref": "guest-2"}
    for title in (" \t ", "private\x00title", "🍊" * 256, {"title": "Private title"}):
        batch = {"chats": [automatic, {**renamed, "title": title}]}
        response = client.post("/chat/chats/import", headers=IMPORT, json=batch)
        assert response.status_code == 422
        assert response.json() == {"detail": "Invalid guest chat batch."}

    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(Chat)) == 0
        assert db.scalar(select(func.count()).select_from(GuestImport)) == 0

    renamed["title"] = "  My   saved\tchat  "
    batch = {"chats": [automatic, renamed]}
    imported = client.post("/chat/chats/import", headers=IMPORT, json=batch)
    assert imported.status_code == 200
    ids = imported.json()["chat_ids"]
    assert client.get(f"/chat/chats/{ids['guest-1']}").json()["title"] == "A question"
    assert client.get(f"/chat/chats/{ids['guest-2']}").json()["title"] == "My saved chat"
    assert client.post("/chat/chats/import", headers=IMPORT, json=batch).json() == imported.json()
    renamed["title"] = "A different title"
    assert client.post("/chat/chats/import", headers=IMPORT, json=batch).status_code == 409


def test_import_keeps_only_attribution_signed_for_the_original_turn(
    db_factory, monkeypatch
):
    reply = ChrisReply(
        text="The expert reply",
        routing=RoutingInfo(
            status="selected", agent=RoutedAgent(id="osu-rag", name="OSU RAG Agent")
        ),
    )
    monkeypatch.setattr(
        import_module("application_services.chat.service"),
        "send_message",
        AsyncMock(return_value=reply),
    )
    client = TestClient(app)
    question = "Where can I get OSU help?"
    guest = client.post("/chat/message", json={"message": question}).json()
    receipt = guest["guest_attribution"]
    assert guest["chat_id"] is None
    assert (
        client.get(
            "/auth/me", headers={"Authorization": f"Bearer {receipt}"}
        ).status_code
        == 401
    )
    assert client.post("/auth/dev/login", headers=AUTHORIZE, json={}).status_code == 200

    variants = [
        (question, reply.text, receipt, "OSU RAG Agent"),
        (question, "An altered reply", receipt, None),
        ("A different question", reply.text, receipt, None),
        (question, reply.text, "forged-proof", None),
        (question, reply.text, None, None),
    ]
    batch = {
        "chats": [
            {
                "ref": f"guest-{index}",
                "pinned": False,
                "messages": [
                    {"role": "user", "content": prompt},
                    {
                        "role": "assistant",
                        "content": answer,
                        "guest_attribution": proof,
                    },
                ],
            }
            for index, (prompt, answer, proof, _) in enumerate(variants)
        ]
    }
    imported = client.post("/chat/chats/import", headers=IMPORT, json=batch)
    assert imported.status_code == 200
    for index, (_, _, _, name) in enumerate(variants):
        chat_id = imported.json()["chat_ids"][f"guest-{index}"]
        saved = client.get(f"/chat/chats/{chat_id}").json()["messages"][1]
        assert saved["agent_name"] == name
        assert "guest_attribution" not in saved


def test_entra_redirect_binding_migration_and_email_reassignment(
    db_factory, monkeypatch
):
    """Only an explicit mapping can grant access to the historical local owner."""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwks = SimpleNamespace(
        get_signing_key_from_jwt=lambda _: SimpleNamespace(key=key.public_key())
    )
    monkeypatch.setattr(
        "application_services.auth.verifier.get_jwk_client", lambda: jwks
    )
    exchange = AsyncMock()
    monkeypatch.setattr(
        import_module("application_services.auth.router"),
        "exchange_microsoft_code",
        exchange,
    )
    with db_factory() as db:
        db.add(User(id="former-prefix", email="shared@oregonstate.edu"))
        db.flush()
        db.add(
            Chat(
                id="old-private-chat",
                user_id="former-prefix",
                session_type="authenticated",
            )
        )
        db.commit()

    def login(oid, email, *, transfer=False, tenant=TID):
        claims = {
            "oid": oid,
            "tid": tenant,
            "email": email,
            "aud": "mock-client-id",
            "exp": int(time.time()) + 300,
            "iss": f"https://login.microsoftonline.com/{TID}/v2.0",
        }
        exchange.return_value = {"id_token": jwt.encode(claims, key, algorithm="RS256")}
        client = TestClient(app)
        start = (
            client.post("/auth/authorize", headers=AUTHORIZE)
            if transfer
            else client.get("/auth/authorize")
        )
        callback = client.get(
            "/oauth/microsoft/callback",
            params={"state": start.json()["state"], "code": "mock"},
            follow_redirects=False,
        )
        return client, callback

    other, callback = login(OTHER_OID, "shared@oregonstate.edu")
    assert callback.status_code == 200
    assert other.get("/chat/chats/old-private-chat").status_code == 404
    with db_factory() as db:
        missing = LegacyBinding(user_id="missing", tid=TID, oid=OTHER_OID)
        reviewed = LegacyBinding(user_id="former-prefix", tid=TID, oid=OID)
        with pytest.raises(ValueError):
            bind_legacy_users(db, [reviewed, missing], TID)
        assert db.get(User, "former-prefix").entra_object_id is None
        assert bind_legacy_users(db, [reviewed], TID) == 1
        db.commit()
        assert bind_legacy_users(db, [reviewed], TID) == 0

    owner, callback = login(OID, "renamed@oregonstate.edu", transfer=True)
    assert callback.status_code == 303 and callback.headers["location"] == "/"
    assert owner.get("/auth/me").json()["id"] == "former-prefix"
    assert owner.get("/chat/chats/old-private-chat").status_code == 200
    assert (
        owner.post("/chat/chats/import", headers=IMPORT, json=BATCH).status_code == 200
    )
    assert login(OID, "renamed@oregonstate.edu", tenant=OTHER_OID)[1].status_code == 400
    assert login(None, "renamed@oregonstate.edu")[1].status_code == 400
    old_token = jwt.encode(
        {
            "sub": "former-prefix",
            "email": "shared@oregonstate.edu",
            "iss": "openbeavs",
            "exp": int(time.time()) + 60,
        },
        AuthConfig.session_secret_key(),
        algorithm="HS256",
    )
    assert (
        TestClient(app, cookies={"openbeavs_token": old_token})
        .get("/auth/me")
        .status_code
        == 401
    )
