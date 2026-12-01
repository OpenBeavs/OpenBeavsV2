"""Receipts keep login-bound imports idempotent even after a chat is deleted."""

from sqlalchemy import JSON, BigInteger, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from application_services.database.base import ChatSystemBase


class GuestImport(ChatSystemBase):
    """One completed batch per authenticated owner and transfer grant."""

    __tablename__ = "guest_chat_imports"

    user_id: Mapped[str] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    challenge: Mapped[str] = mapped_column(String(64), primary_key=True)
    payload_digest: Mapped[str] = mapped_column(String(64))
    chat_ids: Mapped[dict[str, str]] = mapped_column(JSON)
    expires_at: Mapped[int] = mapped_column(BigInteger, index=True)
