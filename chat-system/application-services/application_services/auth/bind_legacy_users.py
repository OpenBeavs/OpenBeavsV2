"""Bind reviewed historical owner IDs to Entra objects during maintenance."""

import argparse
import json
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from application_services.auth.config import AuthConfig
from application_services.auth.verifier import canonical_guid
from application_services.database.session import SessionLocal
from application_services.models.user import User


class LegacyBinding(BaseModel):
    """An operator-reviewed association with an existing local owner."""

    model_config = ConfigDict(extra="forbid", strict=True)
    user_id: str = Field(min_length=1, max_length=64)
    tid: str
    oid: str


def bind_legacy_users(db: Session, entries: list[LegacyBinding], tenant: str) -> int:
    """Validate the whole mapping before binding any row; the caller commits."""
    tenant = canonical_guid(tenant)
    seen_users: set[str] = set()
    seen_objects: set[str] = set()
    pending: list[tuple[User, str]] = []
    for row, entry in enumerate(entries, start=1):
        try:
            tid, oid = canonical_guid(entry.tid), canonical_guid(entry.oid)
        except ValueError:
            raise ValueError(f"Invalid GUID in mapping entry {row}.") from None
        if tid != tenant or entry.user_id in seen_users or oid in seen_objects:
            raise ValueError(
                f"Wrong tenant or duplicate identity in mapping entry {row}."
            )
        seen_users.add(entry.user_id)
        seen_objects.add(oid)
        user = db.get(User, entry.user_id)
        if user is None or user.dev_login_key:
            raise ValueError(
                f"Mapping entry {row} does not name an eligible historical owner."
            )
        bound = (user.entra_tenant_id, user.entra_object_id)
        if bound == (tid, oid):
            continue
        existing = db.scalar(
            select(User.id).filter_by(entra_tenant_id=tid, entra_object_id=oid)
        )
        if bound != (None, None) or existing is not None:
            raise ValueError(f"Mapping entry {row} conflicts with an existing binding.")
        pending.append((user, oid))

    for user, oid in pending:
        user.entra_tenant_id = tenant
        user.entra_object_id = oid
    return len(pending)


def main() -> None:
    """Run a dry run by default and apply only with an explicit flag."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mapping", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        entries = TypeAdapter(list[LegacyBinding]).validate_python(
            json.loads(args.mapping.read_bytes())
        )
    except (OSError, ValidationError, ValueError):
        parser.exit(1, "Could not read a valid binding mapping.\n")
    with SessionLocal() as db:
        try:
            count = bind_legacy_users(db, entries, AuthConfig.tenant_id())
            if args.apply:
                db.commit()
        except ValueError as error:
            parser.exit(1, f"{error}\n")
        except SQLAlchemyError:
            parser.exit(
                1,
                "Database rejected the binding operation. No mappings were committed.\n",
            )
    print(f"{count} binding(s) {'applied' if args.apply else 'ready to apply'}.")


if __name__ == "__main__":
    main()
