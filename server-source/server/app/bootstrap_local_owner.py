"""Initialize the owner of the single-Mac Docker installation from private stdin."""

import asyncio
import sys

from pydantic import UUID4, BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select, text

from app.core.audit import record_security_event
from app.core.config import settings
from app.core.database import AsyncSessionLocal, engine
from app.core.security import hash_password
from app.models.user import User


class Owner(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: UUID4
    username: str = Field(min_length=3, max_length=64, pattern=r"^[a-z0-9_.-]+$")
    password: str = Field(min_length=32, max_length=128, repr=False)


async def provision(owner: Owner) -> None:
    owner_id = str(owner.user_id)
    if not (
        settings.DEBUG
        and settings.ROUTE_PROFILE == "all"
        and engine.dialect.name == "postgresql"
        and settings.ADMIN_USER_IDS == [owner_id]
        and not settings.ADMIN_USERNAMES
    ):
        raise RuntimeError("Local owner settings do not match the Docker installation.")

    async with AsyncSessionLocal.begin() as db:
        # Serialize first-time setup with both another launcher and public signup.
        await db.execute(text("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE"))
        existing = await db.get(User, owner_id)
        if existing is not None:
            if existing.username != owner.username or existing.disabled_at is not None:
                raise RuntimeError("The saved owner does not match an active local account.")
            return

        if await db.scalar(select(User.id).limit(1)) is not None:
            raise RuntimeError("This database already has accounts. Restore its original local owner settings.")
        db.add(User(id=owner_id, username=owner.username, nickname=owner.username, password_hash=hash_password(owner.password)))
        await db.flush()
        await record_security_event(db, "admin.local_owner_created", "allowed", user_id=owner_id)


def main() -> None:
    try:
        owner = Owner.model_validate_json(sys.stdin.buffer.read(4097))
    except ValidationError:
        # ValidationError may include the supplied password, never echo it.
        raise SystemExit("Invalid local owner credentials file.") from None
    try:
        asyncio.run(provision(owner))
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from None


if __name__ == "__main__":
    main()
