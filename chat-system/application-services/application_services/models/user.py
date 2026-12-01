"""User database model.

Represents an authenticated OSU identity verified via Microsoft SSO (OIDC).
"""

import time
from typing import TYPE_CHECKING

from sqlalchemy import BigInteger, Index, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from application_services.database.base import ChatSystemBase

if TYPE_CHECKING:
    from application_services.models.chat import Chat
    from application_services.models.ticket import Ticket


class User(ChatSystemBase):
    """Authenticated user record originating from OSU SSO claims."""

    __tablename__ = "users"
    __table_args__ = (Index("ux_users_entra_identity", "entra_tenant_id", "entra_object_id", unique=True),)

    id: Mapped[str] = mapped_column(
        String(64),
        primary_key=True,
        doc="Opaque local owner ID; existing owners retain their original IDs",
    )
    email: Mapped[str] = mapped_column(
        String(255),
        nullable=False,
        index=True,
        doc="Official @oregonstate.edu email address",
    )
    entra_tenant_id: Mapped[str | None] = mapped_column(String(36))
    entra_object_id: Mapped[str | None] = mapped_column(String(36))
    dev_login_key: Mapped[str | None] = mapped_column(String(255), unique=True, index=True)
    display_name: Mapped[str | None] = mapped_column(
        String(255),
        nullable=True,
        doc="User full name from SSO profile claims",
    )
    role: Mapped[str] = mapped_column(
        String(64),
        nullable=False,
        default="student",
        doc="OSU role: 'student', 'staff', 'faculty', or 'admin'",
    )
    kms_key_ref: Mapped[str | None] = mapped_column(
        Text,
        nullable=True,
        doc="KMS resource path for envelope encryption key",
    )
    created_at: Mapped[int] = mapped_column(
        BigInteger,
        nullable=False,
        default=lambda: int(time.time()),
        doc="Account provisioning timestamp in epoch seconds",
    )
    last_login_at: Mapped[int] = mapped_column(
        BigInteger,
        nullable=False,
        default=lambda: int(time.time()),
        doc="Last active login timestamp in epoch seconds",
    )

    # Relationships
    chats: Mapped[list["Chat"]] = relationship(
        "Chat",
        back_populates="user",
    )
    tickets: Mapped[list["Ticket"]] = relationship(
        "Ticket",
        back_populates="user",
    )
