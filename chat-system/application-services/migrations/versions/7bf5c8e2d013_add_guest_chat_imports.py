"""Store guest import receipts in the chat owner's schema."""

import sqlalchemy as sa
from alembic import op

revision = "7bf5c8e2d013"
down_revision = "a862a0f5172c"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Create the receipt table alongside chats and messages."""
    op.create_table(
        "guest_chat_imports",
        sa.Column(
            "user_id",
            sa.String(64),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("challenge", sa.String(64), primary_key=True),
        sa.Column("payload_digest", sa.String(64), nullable=False),
        sa.Column("chat_ids", sa.JSON(), nullable=False),
        sa.Column("expires_at", sa.BigInteger(), nullable=False),
    )
    op.create_index(
        "ix_guest_chat_imports_expires_at", "guest_chat_imports", ["expires_at"]
    )


def downgrade() -> None:
    """Remove import receipts before downgrading the identity schema."""
    op.drop_table("guest_chat_imports")
