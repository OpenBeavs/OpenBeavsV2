"""add revision to chats

Revision ID: 9d1a2c3e4f50
Revises: 8c4e1b9a2f10
Create Date: 2026-11-30 12:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "9d1a2c3e4f50"
down_revision: str | None = "8c4e1b9a2f10"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Add ``revision`` to ``chats`` with 1 as the server default for existing rows."""
    op.add_column(
        "chats",
        sa.Column(
            "revision",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("1"),
        ),
    )


def downgrade() -> None:
    """Remove ``revision`` from ``chats``."""
    with op.batch_alter_table("chats") as batch_op:
        batch_op.drop_column("revision")
