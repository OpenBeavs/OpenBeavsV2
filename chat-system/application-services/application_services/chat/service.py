"""Chat workflow: stateless for guests, database-backed for signed-in callers.

Guest turns never read or write ``chats`` or ``messages``. When a request carries a
verified session user, turns are stored under that user's ownership and continued chats
load their bounded prior context from the database rather than trusting client history.
"""

import logging
import time
import uuid
from collections.abc import Callable
from contextlib import AbstractContextManager

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from application_services.chat.a2a_client import ChrisUnavailable, send_message
from application_services.chat.guest_attribution import sign_guest_attribution
from application_services.chat.schemas import (
    ChatDetail,
    ChatMessageOut,
    ChatSummary,
    ChatUpdateForm,
    ChrisMessageForm,
    ChrisMessageResponse,
    RoutingInfo,
)
from application_services.config import ConfigError
from application_services.history import bounded_history
from application_services.models import Chat, Message
from application_services.models import User as DBUser

log = logging.getLogger(__name__)

MAX_TITLE_CHARS = 48


def _derive_title(message: str) -> str:
    """Create a readable sidebar title from the opening user prompt."""
    collapsed = " ".join(message.split())
    if not collapsed:
        return "New Conversation"
    if len(collapsed) <= MAX_TITLE_CHARS:
        return collapsed
    return f"{collapsed[: MAX_TITLE_CHARS - 1]}…"


def _clean_source_domain(source_domain: str | None) -> str | None:
    if not source_domain:
        return None
    cleaned = source_domain.strip()
    return cleaned[:255] if cleaned else None


def _get_owned_chat(db: Session, chat_id: str, caller_id: str) -> Chat:
    """Return an authenticated chat owned by ``caller_id``, or raise 404."""
    chat = db.scalar(
        select(Chat).where(
            Chat.id == chat_id,
            Chat.user_id == caller_id,
            Chat.session_type == "authenticated",
        )
    )
    if chat is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Chat not found.",
        )
    return chat


def _load_chat_messages(db: Session, chat_id: str) -> list[Message]:
    """Return all stored turns for ``chat_id`` in chronological order."""
    return list(
        db.scalars(
            select(Message)
            .where(Message.chat_id == chat_id)
            .order_by(Message.created_at.asc(), Message.id.asc())
        )
    )


def _history_from_messages(messages: list[Message]) -> list[dict[str, str]]:
    """Convert stored Message rows into the role/content history format Chris expects."""
    history: list[dict[str, str]] = []
    for msg in messages:
        if msg.sender_type == "user":
            history.append({"role": "user", "content": msg.content})
        elif msg.sender_type in ("agent", "assistant"):
            history.append({"role": "assistant", "content": msg.content})
    return history


def _extract_routing(meta: object) -> RoutingInfo | None:
    """Safely parse persisted routing metadata without failing on legacy shapes."""
    if not isinstance(meta, dict):
        return None
    raw = meta.get("routing")
    if raw is None:
        return None
    try:
        return RoutingInfo.model_validate(raw)
    except ValidationError:
        return None


def _to_chat_summary(chat: Chat) -> ChatSummary:
    return ChatSummary(
        id=chat.id,
        title=chat.title or "New Conversation",
        agent_id=chat.agent_id,
        source_domain=chat.source_domain,
        is_pinned=bool(chat.is_pinned),
        created_at=chat.created_at,
        updated_at=chat.updated_at,
    )


def _to_message_out(message: Message) -> ChatMessageOut:
    role = "user" if message.sender_type == "user" else "assistant"
    routing = _extract_routing(message.meta) if role == "assistant" else None
    selected = routing is not None and routing.status == "selected" and routing.agent
    return ChatMessageOut(
        id=message.id,
        role=role,
        content=message.content,
        routed_to=routing.agent.id if selected else None,
        agent_name=routing.agent.name if selected else None,
        routing=routing,
        created_at=message.created_at,
        imported_from_guest=isinstance(message.meta, dict) and message.meta.get("imported_from_guest") is True,
    )


def _persist_authenticated_turn(
    db: Session,
    caller_id: str,
    existing_chat_id: str | None,
    expected_revision: int | None,
    message: str,
    reply_text: str,
    routing: RoutingInfo | None,
    source_domain: str | None,
) -> str:
    """Recheck ownership and revision, then persist both turns in a short transaction."""
    now_sec = int(time.time())
    selected_agent_id = (
        routing.agent.id
        if routing is not None and routing.status == "selected" and routing.agent
        else None
    )

    try:
        if db.get(DBUser, caller_id) is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required. Please sign in with your OSU ONID.",
                headers={"WWW-Authenticate": "Bearer"},
            )

        if existing_chat_id is None:
            chat_id = str(uuid.uuid4())
            chat = Chat(
                id=chat_id,
                user_id=caller_id,
                guest_session_id=None,
                agent_id=selected_agent_id,
                title=_derive_title(message),
                source_domain=_clean_source_domain(source_domain),
                session_type="authenticated",
                is_pinned=False,
                revision=1,
                created_at=now_sec,
                updated_at=now_sec,
                expires_at=None,
            )
            db.add(chat)
            user_ts = int(time.time() * 1000)
        else:
            assert expected_revision is not None
            values: dict[str, object] = {
                "revision": Chat.revision + 1,
                "updated_at": now_sec,
            }
            if selected_agent_id:
                values["agent_id"] = selected_agent_id
            result = db.execute(
                update(Chat)
                .where(
                    Chat.id == existing_chat_id,
                    Chat.user_id == caller_id,
                    Chat.session_type == "authenticated",
                    Chat.revision == expected_revision,
                )
                .values(**values)
            )
            if result.rowcount != 1:
                db.rollback()
                owned = db.scalar(
                    select(Chat.id).where(
                        Chat.id == existing_chat_id,
                        Chat.user_id == caller_id,
                        Chat.session_type == "authenticated",
                    )
                )
                if owned is None:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail="Chat not found.",
                    )
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="This conversation was updated by another turn. Reload and try again.",
                )
            chat_id = existing_chat_id
            last_message_ms = (
                db.scalar(
                    select(func.max(Message.created_at)).where(
                        Message.chat_id == chat_id
                    )
                )
                or 0
            )
            # Keep timestamps strictly increasing even when consecutive turns land in the same ms.
            user_ts = max(int(time.time() * 1000), last_message_ms + 1)

        agent_ts = user_ts + 1
        user_msg = Message(
            chat_id=chat_id,
            sender_type="user",
            content=message,
            created_at=user_ts,
        )
        agent_msg = Message(
            chat_id=chat_id,
            sender_type="agent",
            content=reply_text,
            meta={"routing": routing.model_dump()} if routing is not None else None,
            created_at=agent_ts,
        )
        db.add_all([user_msg, agent_msg])
        db.commit()
    except SQLAlchemyError as exc:
        db.rollback()
        log.error("Failed to persist authenticated chat turn (%s).", type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Could not save conversation. Please try again shortly.",
        ) from None
    return chat_id


async def handle_message(
    form: ChrisMessageForm,
    session_scope: Callable[[], AbstractContextManager[Session]],
    resolve_caller_id: Callable[[Session], str | None],
    has_credentials: bool = True,
) -> ChrisMessageResponse:
    """Send a turn to Chris; close the read transaction before awaiting the reply."""
    message = form.message.strip()
    if not message:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Message cannot be empty."
        )

    caller_id: str | None = None
    expected_revision: int | None = None
    history_entries: list[dict[str, str]]

    if has_credentials:
        with session_scope() as db:
            caller_id = resolve_caller_id(db)
            if caller_id is not None and form.chat_id:
                existing_chat = _get_owned_chat(db, form.chat_id, caller_id)
                expected_revision = existing_chat.revision
                stored_messages = _load_chat_messages(db, existing_chat.id)
                history_entries = _history_from_messages(stored_messages)
            else:
                history_entries = [
                    {"role": m.role, "content": m.content} for m in form.history
                ]
    else:
        # Guest turns are strictly stateless: caller-supplied chat/user IDs are ignored.
        history_entries = [
            {"role": m.role, "content": m.content} for m in form.history
        ]

    try:
        reply = await send_message(message, bounded_history(history_entries))
    except ConfigError as exc:
        log.error("Chris configuration error: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Chris is temporarily unavailable. Please try again shortly.",
        ) from None
    except ChrisUnavailable:
        log.warning("Chris A2A call did not produce a completed answer.")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Chris is temporarily unavailable. Please try again shortly.",
        ) from None

    if hasattr(reply, "routing") and hasattr(reply, "text"):
        routing, text = reply.routing, reply.text
    else:
        routing, text = None, str(reply)
    expert = routing.agent if routing is not None and routing.status == "selected" else None
    if expert is not None:
        log.info("Selected expert: id=%s name=%s", expert.id, expert.name)

    chat_id: str | None = None
    if caller_id is not None:
        with session_scope() as db:
            chat_id = _persist_authenticated_turn(
                db=db,
                caller_id=caller_id,
                existing_chat_id=form.chat_id,
                expected_revision=expected_revision,
                message=message,
                reply_text=text,
                routing=routing,
                source_domain=form.source_domain,
            )

    return ChrisMessageResponse(
        response=text,
        chat_id=chat_id,
        routing=routing,
        routed_to=expert.id if expert is not None else None,
        agent_name=expert.name if expert is not None else None,
        guest_attribution=sign_guest_attribution(form.message, text, expert) if caller_id is None and expert is not None else None,
    )


def list_chats(db: Session, caller: DBUser) -> list[ChatSummary]:
    """List saved chats owned by ``caller``, pinned first then most recently updated."""
    chats = list(
        db.scalars(
            select(Chat)
            .where(Chat.user_id == caller.id, Chat.session_type == "authenticated")
            .order_by(
                Chat.is_pinned.desc(),
                Chat.updated_at.desc(),
                Chat.created_at.desc(),
                Chat.id.desc(),
            )
        )
    )
    return [_to_chat_summary(chat) for chat in chats]


def get_chat(db: Session, chat_id: str, caller: DBUser) -> ChatDetail:
    """Return one owned chat and its chronological messages."""
    chat = _get_owned_chat(db, chat_id, caller.id)
    messages = _load_chat_messages(db, chat.id)
    summary = _to_chat_summary(chat)
    return ChatDetail(
        **summary.model_dump(),
        messages=[_to_message_out(m) for m in messages],
    )


def update_chat(
    db: Session, chat_id: str, form: ChatUpdateForm, caller: DBUser
) -> ChatSummary:
    """Rename or pin/unpin an owned chat."""
    if form.title is None and form.is_pinned is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Provide title or is_pinned to update.",
        )
    chat = _get_owned_chat(db, chat_id, caller.id)
    if form.title is not None:
        chat.title = form.title
        chat.updated_at = int(time.time())
    if form.is_pinned is not None:
        chat.is_pinned = form.is_pinned
    try:
        db.commit()
    except SQLAlchemyError as exc:
        db.rollback()
        log.error("Failed to update chat (%s).", type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Could not update conversation. Please try again shortly.",
        ) from None
    return _to_chat_summary(chat)


def delete_chat(db: Session, chat_id: str, caller: DBUser) -> None:
    """Delete an owned chat and cascade-delete its messages."""
    chat = _get_owned_chat(db, chat_id, caller.id)
    db.delete(chat)
    try:
        db.commit()
    except SQLAlchemyError as exc:
        db.rollback()
        log.error("Failed to delete chat (%s).", type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Could not delete conversation. Please try again shortly.",
        ) from None
