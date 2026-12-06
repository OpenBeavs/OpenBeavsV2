"""Frontend chat request and response schemas; existing wire names are preserved."""

from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field

# A Unicode code point takes up to four UTF-8 bytes, so this also caps transport at 4,000 bytes.
MAX_MESSAGE_LENGTH = 1_000


class HistoryMessage(BaseModel):
    """One earlier turn in the conversation."""

    role: Literal["user", "assistant"]
    content: str


class ChrisMessageForm(BaseModel):
    """Request body for POST /chat/message."""

    message: str = Field(max_length=MAX_MESSAGE_LENGTH)
    history: list[HistoryMessage] = []
    chat_id: str | None = Field(default=None, max_length=36)
    source_domain: str | None = None


class RoutedAgent(BaseModel):
    """The expert the registry selected. Endpoints are not exposed to the browser."""

    id: str
    name: str
    description: str | None = None


class RoutingInfo(BaseModel):
    """Chris's routing decision, kept structured for the frontend to display.

    Failures are not routing messages: they use HTTP errors without persistence.
    Chris emits ``selected`` after a successful expert reply. The wire schema
    still accepts ``no_match`` from older Chris instances.
    """

    status: Literal["selected", "no_match"]
    agent: RoutedAgent | None = None
    confidence: float | None = None
    reason: str | None = None


class ChrisMessageResponse(BaseModel):
    """Response body.

    ``response`` is the expert or Gemini answer. ``agent_name`` identifies the expert
    for attribution and is null for a direct Gemini answer. ``chat_id`` is the saved
    session UUID for signed-in callers and null for stateless guest turns.
    The older flat routing fields mirror a *selected* result for frontend compatibility
    and are null otherwise.
    """

    response: str
    chat_id: str | None = None
    routed_to: str | None = None
    agent_name: str | None = None
    routing_confidence: float | None = None
    routing_reason: str | None = None
    routing: RoutingInfo | None = None
    guest_attribution: str | None = Field(default=None, exclude_if=lambda value: value is None)


class ChatSummary(BaseModel):
    """Metadata for one saved conversation owned by the signed-in user."""

    id: str
    title: str
    agent_id: str | None = None
    source_domain: str | None = None
    is_pinned: bool = False
    created_at: int
    updated_at: int


class ChatMessageOut(BaseModel):
    """One persisted turn returned when loading a saved conversation."""

    id: str
    role: Literal["user", "assistant"]
    content: str
    routed_to: str | None = None
    agent_name: str | None = None
    routing: RoutingInfo | None = None
    created_at: int
    imported_from_guest: bool = False


class ChatDetail(ChatSummary):
    """Full saved conversation with chronological message turns."""

    messages: list[ChatMessageOut]


def normalize_chat_title(value: str) -> str:
    """Normalize title whitespace and reject text that cannot be saved."""
    cleaned = " ".join(value.split())
    if not cleaned:
        raise ValueError("Chat title cannot be empty.")
    if "\x00" in cleaned:
        raise ValueError("Chat title cannot contain null characters.")
    cleaned.encode("utf-8")
    return cleaned


ChatTitle = Annotated[str, AfterValidator(normalize_chat_title), Field(max_length=255)]


class ChatUpdateForm(BaseModel):
    """Request body for PATCH /chat/chats/{chat_id}."""

    model_config = ConfigDict(extra="forbid")

    title: ChatTitle | None = None
    is_pinned: bool | None = None
