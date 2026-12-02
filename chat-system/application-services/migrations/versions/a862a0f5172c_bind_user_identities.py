"""Add explicit user bindings. Existing rows remain unbound until reviewed."""

import sqlalchemy as sa
from alembic import op

revision = "a862a0f5172c"
down_revision = "9d1a2c3e4f50"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Keep local owner IDs and back all runtime lookups with unique indexes."""
    op.add_column("users", sa.Column("entra_tenant_id", sa.String(36)))
    op.add_column("users", sa.Column("entra_object_id", sa.String(36)))
    op.add_column("users", sa.Column("dev_login_key", sa.String(255)))
    op.create_index(
        "ux_users_entra_identity",
        "users",
        ["entra_tenant_id", "entra_object_id"],
        unique=True,
    )
    op.create_index("ix_users_dev_login_key", "users", ["dev_login_key"], unique=True)
    op.drop_index("ix_users_email", table_name="users")
    op.create_index("ix_users_email", "users", ["email"])


def downgrade() -> None:
    """Refuse naturally if duplicate profile emails prevent restoring uniqueness."""
    op.create_index("ux_users_email_downgrade", "users", ["email"], unique=True)
    op.drop_index("ix_users_email", table_name="users")
    op.create_index("ix_users_email", "users", ["email"], unique=True)
    op.drop_index("ux_users_email_downgrade", table_name="users")
    op.drop_index("ix_users_dev_login_key", table_name="users")
    op.drop_index("ux_users_entra_identity", table_name="users")
    for name in ("dev_login_key", "entra_object_id", "entra_tenant_id"):
        op.drop_column("users", name)
