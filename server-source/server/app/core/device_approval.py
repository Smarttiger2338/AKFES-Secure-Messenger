import base64
import hashlib
import hmac
import time
from datetime import datetime, timezone

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import HTTPException
from sqlalchemy import or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.core.audit import record_security_event
from app.core.config import settings
from app.models import schemas
from app.models.device import Device
from app.models.user import User


CODE_WINDOW_SECONDS = 300


async def account_previously_approved(db: AsyncSession, user_id: str) -> bool:
    previous = select(Device.device_id).where(
        Device.user_id == user_id, or_(Device.approved_at.is_not(None), Device.status == "approved")
    ).exists()
    return bool(await db.scalar(select(previous)))


async def is_bootstrap_device(db: AsyncSession, device: Device) -> bool:
    if device.status != "pending" or device.approved_at or device.pending_identity_public_key or device.revoked_at:
        return False
    return not await account_previously_approved(db, device.user_id)


def verify_device_key_binding(identity_public_key: str, device_public_key: str, signature_b64: str) -> None:
    try:
        public_key = base64.b64decode(identity_public_key, validate=True)
        signature = base64.b64decode(signature_b64, validate=True)
        if len(base64.b64decode(device_public_key, validate=True)) != 32:
            raise ValueError("Invalid device public key length")
        message = f"AKFES-DEVICE-KEY-v1|{device_public_key}".encode()
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, message)
    except (ValueError, InvalidSignature) as exc:
        raise HTTPException(400, "Device public key is not signed by the submitted identity") from exc


def trusted_approval_available(device: Device) -> bool:
    return (
        not settings.REQUIRE_FIRST_DEVICE_ARDUINO
        and device.status == "pending"
        and device.revoked_at is None
    )


def _code_for_window(device: Device, password_hash: str, window: int) -> str:
    fields = (
        "AKFES-DEVICE-CONFIRM-v1", device.user_id, device.device_id, password_hash,
        str(device.session_version), device.pending_identity_public_key or device.identity_public_key,
        device.pending_device_public_key or device.device_public_key or "", str(window),
    )
    return hmac.new(settings.SECRET_KEY.encode(), "\0".join(fields).encode(), hashlib.sha256).hexdigest()[:8].upper()


def approval_code(device: Device, password_hash: str | None = None) -> str | None:
    if device.status != "pending":
        return None
    if trusted_approval_available(device):
        if password_hash is None:
            return None
        return _code_for_window(device, password_hash, int(time.time()) // CODE_WINDOW_SECONDS)
    # Older hardware clients compare this public fingerprint on both screens.
    identity = device.pending_identity_public_key or device.identity_public_key
    return hashlib.sha256(identity.encode()).hexdigest()[:8].upper()


def matches_approval_code(device: Device, code: str, password_hash: str) -> bool:
    window = int(time.time()) // CODE_WINDOW_SECONDS
    return any(hmac.compare_digest(code.upper(), _code_for_window(device, password_hash, candidate))
               for candidate in (window, window - 1))


async def activate_pending_device(db: AsyncSession, device: Device, actor: Device, method: str,
                                  password_hash: str | None = None) -> schemas.DeviceActionResponse:
    pending_identity = device.pending_identity_public_key or (device.identity_public_key if device.approved_at is None else None)
    pending_device = device.pending_device_public_key or (device.device_public_key if device.approved_at is None else None)
    pending_signature = device.pending_device_key_signature or (device.device_key_signature if device.approved_at is None else None)
    if not pending_identity or not pending_device or not pending_signature:
        raise HTTPException(status_code=400, detail="No pending device key material")

    verify_device_key_binding(pending_identity, pending_device, pending_signature)
    # Recheck at the write as well: the local SQLite backend has no row locks.
    trusted = aliased(Device)
    actor_is_active = select(trusted.device_id).where(
        trusted.device_id == actor.device_id, trusted.user_id == actor.user_id,
        trusted.status == "approved", trusted.revoked_at.is_(None), trusted.session_version == actor.session_version,
    ).exists()
    account = select(User.id).where(User.id == actor.user_id, User.disabled_at.is_(None))
    if password_hash is not None:
        account = account.where(User.password_hash == password_hash)
    activated = await db.execute(
        update(Device).where(
            Device.device_id == device.device_id, Device.user_id == actor.user_id,
            Device.status == "pending", Device.revoked_at.is_(None),
            Device.session_version == device.session_version, actor_is_active, account.exists(),
        ).values(
            identity_public_key=pending_identity, device_public_key=pending_device,
            device_key_signature=pending_signature, pending_identity_public_key=None,
            pending_device_public_key=None, pending_device_key_signature=None,
            status="approved", approved_at=datetime.now(timezone.utc),
            session_version=Device.session_version + 1,
        ).returning(Device.device_id)
    )
    if activated.scalar_one_or_none() is None:
        raise HTTPException(409, "Device approval request changed")
    await record_security_event(db, "device.approve", "allowed", user_id=actor.user_id,
                                device_id=actor.device_id, target_device_id=device.device_id, details=method)
    await db.flush()
    return schemas.DeviceActionResponse(status="approved", device_id=device.device_id, message="Device approved; sign in again on that device")
