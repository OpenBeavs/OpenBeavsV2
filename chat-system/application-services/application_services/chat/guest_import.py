"""Validate and atomically import an authenticated tab's guest transcript."""

import hashlib
import hmac
import logging
import time
import uuid
from typing import Literal

from fastapi import HTTPException, Request
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)
from sqlalchemy import delete
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from application_services.auth.dependencies import require_frontend_origin, session_user
from application_services.auth.verifier import (
    active_transfer_grant,
    decode_session_token,
    is_transfer_challenge,
)
from application_services.chat.guest_attribution import (
    MAX_ATTRIBUTION_LENGTH,
    verify_guest_attribution,
)
from application_services.chat.schemas import ChatTitle
from application_services.chat.service import _derive_title
from application_services.models import Chat, GuestImport, Message

MAX_IMPORT_BYTES = 1024 * 1024
log = logging.getLogger(__name__)


class ImportMessage(BaseModel):
    """Text and role, plus an optional server-issued attribution on expert replies."""

    model_config = ConfigDict(extra="forbid", strict=True)
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1)
    guest_attribution: str | None = Field(
        default=None,
        max_length=MAX_ATTRIBUTION_LENGTH,
        exclude_if=lambda value: value is None,
    )

    @field_validator("content")
    @classmethod
    def valid_text(cls, value: str) -> str:
        if not value.strip() or "\x00" in value:
            raise ValueError("Invalid guest message text.")
        value.encode("utf-8")
        return value


class ImportChat(BaseModel):
    """One completed guest conversation, with a request-local reference."""

    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    pinned: bool
    messages: list[ImportMessage] = Field(min_length=2, max_length=200)
    # Keep the receipt digest identical for batches staged before custom titles.
    title: ChatTitle | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def completed_turns(self) -> "ImportChat":
        if len(self.messages) % 2 or any(
            message.role != ("assistant" if index % 2 else "user")
            for index, message in enumerate(self.messages)
        ):
            raise ValueError("Guest chat requires completed turns in order.")
        return self


class ImportBatch(BaseModel):
    """A bounded batch imported together and never partially committed."""

    model_config = ConfigDict(extra="forbid", strict=True)
    chats: list[ImportChat] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def distinct_references(self) -> "ImportBatch":
        if len({chat.ref for chat in self.chats}) != len(self.chats):
            raise ValueError("Guest chat references must be distinct.")
        return self


class ImportResult(BaseModel):
    """Maps browser references to the assigned saved chat IDs."""

    chat_ids: dict[str, str]


async def import_guest_request(request: Request, db: Session) -> ImportResult:
    """Authorize the same-origin login handoff before reading a bounded body."""
    require_frontend_origin(request)
    claims = decode_session_token(request.cookies.get("openbeavs_token", ""))
    user = session_user(db, claims) if claims else None
    if user is None:
        raise HTTPException(status_code=401, detail="Sign in to save guest chats.")
    grant = active_transfer_grant(claims)
    proof = request.headers.get("x-guest-transfer-proof")
    if (
        grant is None
        or not is_transfer_challenge(proof)
        or not hmac.compare_digest(
            hashlib.sha256(bytes.fromhex(proof)).hexdigest(), grant[0]
        )
    ):
        raise HTTPException(
            status_code=403, detail="This sign-in cannot save these guest chats."
        )
    if (
        request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        != "application/json"
    ):
        raise HTTPException(status_code=415, detail="Expected a JSON import.")
    owner_id = user.id
    db.rollback()  # Release the read connection while the client sends the body.
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_IMPORT_BYTES:
            raise HTTPException(
                status_code=413, detail="Guest chats exceed the import size limit."
            )
        body.extend(chunk)
    try:
        batch = ImportBatch.model_validate_json(body)
    except (ValidationError, UnicodeError):
        raise HTTPException(
            status_code=422, detail="Invalid guest chat batch."
        ) from None
    if grant[1] <= time.time():
        raise HTTPException(
            status_code=403, detail="This sign-in cannot save these guest chats."
        )
    return _persist_batch(db, owner_id, grant, batch)


def _persist_batch(
    db: Session, owner_id: str, grant: tuple[str, int], batch: ImportBatch
) -> ImportResult:
    """Commit the receipt and transcripts together and converge on concurrent retry."""
    challenge, expires_at = grant
    key = (owner_id, challenge)
    digest = hashlib.sha256(batch.model_dump_json().encode()).hexdigest()
    receipt = db.get(GuestImport, key)
    if receipt is not None:
        return _replay_result(receipt, digest)

    chat_ids = {chat.ref: str(uuid.uuid4()) for chat in batch.chats}
    now = int(time.time())
    try:
        db.execute(delete(GuestImport).where(GuestImport.expires_at <= now))
        db.add(
            GuestImport(
                user_id=owner_id,
                challenge=challenge,
                payload_digest=digest,
                chat_ids=chat_ids,
                expires_at=expires_at,
            )
        )
        db.flush()
        for position, chat in enumerate(batch.chats):
            chat_id = chat_ids[chat.ref]
            item = Chat(
                id=chat_id,
                user_id=owner_id,
                title=chat.title or _derive_title(chat.messages[0].content),
                is_pinned=chat.pinned,
                session_type="authenticated",
                created_at=now - position,
                updated_at=now - position,
            )
            for index, message in enumerate(chat.messages):
                meta = {"imported_from_guest": True}
                if message.role == "assistant" and message.guest_attribution:
                    routing = verify_guest_attribution(
                        message.guest_attribution,
                        chat.messages[index - 1].content,
                        message.content,
                    )
                    if routing is not None:
                        meta["routing"] = routing.model_dump()
                item.messages.append(
                    Message(
                        sender_type="user" if message.role == "user" else "agent",
                        content=message.content,
                        created_at=now * 1000 + index,
                        meta=meta,
                    )
                )
            db.add(item)
        db.commit()
    except IntegrityError:
        db.rollback()
        receipt = db.get(GuestImport, key)
        if receipt is not None:
            return _replay_result(receipt, digest)
        raise HTTPException(
            status_code=503, detail="Could not save guest chats. Please retry."
        ) from None
    except SQLAlchemyError as error:
        db.rollback()
        log.warning("Guest chat import failed (%s).", type(error).__name__)
        raise HTTPException(
            status_code=503, detail="Could not save guest chats. Please retry."
        ) from None
    return ImportResult(chat_ids=chat_ids)


def _replay_result(receipt: GuestImport, digest: str) -> ImportResult:
    if receipt.payload_digest != digest:
        raise HTTPException(
            status_code=409,
            detail="This sign-in already saved a different guest chat batch.",
        )
    return ImportResult(chat_ids=receipt.chat_ids)
