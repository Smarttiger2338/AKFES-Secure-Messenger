"""Single-use account invitations. The authentication service never writes conversations."""
import hashlib
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, settings
from app.core.device_approval import lock_account
from app.core.friend_origin import friend_invite_origins
from app.models import schemas
from app.models.device import Device
from app.models.friend_invite import FriendInvite
from app.models.user import User


LIFETIME = timedelta(hours=24)
ACTIVE_LIMIT = 5
DAILY_LIMIT = 20


def privileged_username(config: Settings, username: str) -> bool:
    return username.lower() in {name.strip().lower() for name in config.ADMIN_USERNAMES}


def eligible_inviter(config: Settings, user: User) -> bool:
    return (
        user.disabled_at is None
        and user.id not in config.ADMIN_USER_IDS
        and user.id not in (config.FRIEND_LOCAL_ONLY_USER_IDS or ())
        and not privileged_username(config, user.username)
    )


def can_issue_friend_invites(config: Settings, user: User) -> bool:
    return (config.FRIEND_INVITES_ENABLED and config.AUTH_ISSUER_ENABLED
            and config.ROUTE_PROFILE in {"all", "auth"} and eligible_inviter(config, user))


def _available(now: datetime):
    return (FriendInvite.claimed_user_id.is_(None), FriendInvite.revoked_at.is_(None),
            FriendInvite.expires_at > now)


def _unavailable() -> HTTPException:
    return HTTPException(403, "Friend invitation is unavailable")


def _token_digest(token: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        raise _unavailable()
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def _summary(invite_id: str, expires_at: datetime) -> schemas.FriendInviteSummary:
    # SQLite returns the UTC timestamp without a timezone.
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    return schemas.FriendInviteSummary(invite_id=invite_id, expires_at=expires_at.isoformat())


async def _lock_active_device(db: AsyncSession, user: User, device: Device) -> None:
    active = await db.scalar(select(Device.device_id).where(
        Device.device_id == device.device_id, Device.user_id == user.id,
        Device.status == "approved", Device.revoked_at.is_(None),
        Device.session_version == device.session_version,
    ).with_for_update())
    if not active:
        raise HTTPException(403, "An active signed-in device is required")


async def _require_issuer(db: AsyncSession, current: tuple[User, Device], *, lock: bool = False) -> User:
    user, device = current
    if not can_issue_friend_invites(settings, user):
        raise HTTPException(403, "Friend invitations are not enabled for this account")
    if lock:
        await lock_account(db, user)
        await _lock_active_device(db, user, device)
    return user


async def issue(db: AsyncSession, current: tuple):
    user = await _require_issuer(db, current, lock=True)
    if settings.ROUTE_PROFILE == "auth" and not friend_invite_origins(settings):
        raise HTTPException(503, "Friend invitation origin is not configured")
    now = datetime.now(timezone.utc)
    owned = FriendInvite.inviter_id == user.id
    # Keep recently cancelled invites in the daily quota. Reap unclaimed rows on the
    # next issuance so idle issuers retain at most one day's quota of unclaimed rows.
    await db.execute(delete(FriendInvite).where(owned, FriendInvite.claimed_user_id.is_(None),
                                                FriendInvite.expires_at <= now))
    recent_count, active_count = (await db.execute(
        select(func.count(), func.count().filter(*_available(now)))
        .select_from(FriendInvite).where(owned, FriendInvite.created_at > now - LIFETIME)
    )).one()
    if recent_count >= DAILY_LIMIT or active_count >= ACTIVE_LIMIT:
        raise HTTPException(429, "Friend invitation limit reached")
    token = secrets.token_urlsafe(32)
    invite_id = str(uuid.uuid4())
    await db.execute(insert(FriendInvite).values(
        invite_id=invite_id,
        inviter_id=user.id,
        token_digest=hashlib.sha256(token.encode("ascii")).hexdigest(),
        created_at=now,
        expires_at=now + LIFETIME,
    ))
    return schemas.FriendInviteCreated(**_summary(invite_id, now + LIFETIME).model_dump(), token=token)


async def list_active(db: AsyncSession, current: tuple):
    user = await _require_issuer(db, current)
    now = datetime.now(timezone.utc)
    rows = await db.execute(
        select(FriendInvite.invite_id, FriendInvite.expires_at).where(
            FriendInvite.inviter_id == user.id,
            FriendInvite.created_at > now - LIFETIME,
            *_available(now),
        ).order_by(FriendInvite.created_at.desc()).limit(ACTIVE_LIMIT)
    )
    return schemas.FriendInviteList(invites=[_summary(row.invite_id, row.expires_at) for row in rows])


async def revoke(db: AsyncSession, current: tuple, invite_id: uuid.UUID):
    user = await _require_issuer(db, current, lock=True)
    now = datetime.now(timezone.utc)
    revoked = await db.scalar(
        update(FriendInvite).where(
            FriendInvite.invite_id == str(invite_id),
            FriendInvite.inviter_id == user.id,
            *_available(now),
        ).values(revoked_at=now).returning(FriendInvite.invite_id)
    )
    if not revoked:
        raise HTTPException(404, "Active invitation not found")


async def authorize_registration(db: AsyncSession, token: str, username: str) -> str:
    if privileged_username(settings, username):
        raise _unavailable()
    digest = _token_digest(token)
    inviter = await db.scalar(
        select(User).join(FriendInvite, FriendInvite.inviter_id == User.id)
        .where(FriendInvite.token_digest == digest, *_available(datetime.now(timezone.utc)))
    )
    if not inviter or not eligible_inviter(settings, inviter):
        raise _unavailable()
    # Serialize redemption with issuer-side revocation and suspension. The final
    # update repeats the token's availability check after signup work.
    try:
        await lock_account(db, inviter)
    except HTTPException as exc:
        raise _unavailable() from exc
    return digest


async def claim(db: AsyncSession, digest: str, user_id: str):
    claimed = await db.scalar(
        update(FriendInvite).where(FriendInvite.token_digest == digest, *_available(datetime.now(timezone.utc)))
        .values(claimed_user_id=user_id).returning(FriendInvite.invite_id)
    )
    if not claimed:
        # Raising rolls back the account and device insertions in this transaction.
        raise _unavailable()
    return claimed


async def redeem_for_member(db: AsyncSession, current: tuple[User, Device], token: str):
    user, device = current
    digest = _token_digest(token)
    if not settings.AUTH_ISSUER_ENABLED or not eligible_inviter(settings, user):
        raise _unavailable()
    inviter = await db.scalar(select(User).join(FriendInvite, FriendInvite.inviter_id == User.id)
                              .where(FriendInvite.token_digest == digest))
    if inviter is None or inviter.id == user.id or not eligible_inviter(settings, inviter):
        raise _unavailable()
    # Lock in the same order when two people accept one another's invitations.
    for account in sorted((user, inviter), key=lambda account: account.id):
        await lock_account(db, account)
    await _lock_active_device(db, user, device)
    # A lost response can be retried by this account from another approved device.
    previous = await db.scalar(select(FriendInvite.invite_id).where(
        FriendInvite.token_digest == digest, FriendInvite.claimed_user_id == user.id,
        FriendInvite.revoked_at.is_(None),
    ))
    return previous or await claim(db, digest, user.id)


async def pending_conversation(db: AsyncSession, user_id: str) -> bool:
    pending = select(FriendInvite.invite_id).where(
        FriendInvite.claimed_user_id == user_id, FriendInvite.conversation_id.is_(None)
    ).exists()
    return bool(await db.scalar(select(pending)))
