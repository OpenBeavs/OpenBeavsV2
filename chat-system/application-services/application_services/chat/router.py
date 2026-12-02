"""Frontend chat HTTP routes, separate from Chris's A2A protocol endpoint."""

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Annotated

from fastapi import APIRouter, Depends, Header, Request, Response, status
from sqlalchemy.orm import Session

from application_services.auth.dependencies import (
    get_current_user,
    has_auth_credentials,
    resolve_optional_user,
)
from application_services.chat import service
from application_services.chat.guest_import import ImportResult, import_guest_request
from application_services.chat.schemas import (
    ChatDetail,
    ChatSummary,
    ChatUpdateForm,
    ChrisMessageForm,
    ChrisMessageResponse,
)
from application_services.database.session import get_db
from application_services.models import User as DBUser

router = APIRouter()


@contextmanager
def _db_scope(request: Request) -> Iterator[Session]:
    """Yield a short-lived session honoring FastAPI ``get_db`` overrides."""
    provider = request.app.dependency_overrides.get(get_db, get_db)
    gen = provider()
    db = next(gen)
    try:
        yield db
    finally:
        gen.close()


@router.post("/message", response_model=ChrisMessageResponse)
async def chris_message(
    form: ChrisMessageForm,
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
    x_dev_user_email: Annotated[str | None, Header()] = None,
) -> ChrisMessageResponse:
    """Handle a chat turn; release DB connections before awaiting Chris."""

    def resolve_caller_id(db: Session) -> str | None:
        caller = resolve_optional_user(
            request,
            db,
            authorization=authorization,
            x_dev_user_email=x_dev_user_email,
        )
        return caller.id if caller is not None else None

    return await service.handle_message(
        form,
        session_scope=lambda: _db_scope(request),
        resolve_caller_id=resolve_caller_id,
        has_credentials=has_auth_credentials(
            request,
            authorization=authorization,
            x_dev_user_email=x_dev_user_email,
        ),
    )


@router.get("/chats", response_model=list[ChatSummary])
def list_chats(
    caller: Annotated[DBUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> list[ChatSummary]:
    """List saved chats belonging to the signed-in user."""
    return service.list_chats(db, caller)


@router.post("/chats/import", response_model=ImportResult)
async def import_guest_chats(request: Request, db: Annotated[Session, Depends(get_db)]) -> ImportResult:
    """Save guest history from the tab that initiated this sign-in."""
    return await import_guest_request(request, db)


@router.get("/chats/{chat_id}", response_model=ChatDetail)
def get_chat(
    chat_id: str,
    caller: Annotated[DBUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> ChatDetail:
    """Return one saved chat and its turns for the signed-in owner."""
    return service.get_chat(db, chat_id, caller)


@router.patch("/chats/{chat_id}", response_model=ChatSummary)
def update_chat(
    chat_id: str,
    form: ChatUpdateForm,
    caller: Annotated[DBUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> ChatSummary:
    """Rename or pin/unpin a saved chat owned by the signed-in user."""
    return service.update_chat(db, chat_id, form, caller)


@router.delete("/chats/{chat_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_chat(
    chat_id: str,
    caller: Annotated[DBUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> Response:
    """Delete a saved chat owned by the signed-in user."""
    service.delete_chat(db, chat_id, caller)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
