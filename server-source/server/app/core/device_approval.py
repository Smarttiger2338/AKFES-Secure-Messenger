import base64
import hashlib
import hmac
import time
from datetime import datetime, timezone

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import record_security_event
from app.core.config import settings
from app.models import schemas
from app.models.device import Device
from app.models.user import User


CODE_WINDOW_SECONDS = 300


async def lock_account(db: AsyncSession, user: User) -> None:
    # Serialize membership, policy and physical factor changes for this account.
    # Transactions using SQLite need a write lock; SELECT FOR UPDATE is a no-op there.
    conditions = (User.id == user.id, User.disabled_at.is_(None), User.password_hash == user.password_hash)
    if db.get_bind().dialect.name == 'sqlite':
        statement = update(User).where(*conditions).values(password_hash=User.password_hash).returning(User.id)
    else:
        statement = select(User.id).where(*conditions).with_for_update()
    if await db.scalar(statement) is None:
        raise HTTPException(403, 'Account credentials changed; sign in again')
    await db.refresh(user, attribute_names=['arduino_device_approval'])


def verify_device_key_binding(identity_public_key: str, device_public_key: str, signature_b64: str) -> None:
    try:
        public_key = base64.b64decode(identity_public_key, validate=True)
        signature = base64.b64decode(signature_b64, validate=True)
        encryption_key = base64.b64decode(device_public_key, validate=True)
        if (len(encryption_key) != 32 or base64.b64encode(public_key).decode() != identity_public_key
                or base64.b64encode(encryption_key).decode() != device_public_key):
            raise ValueError("Invalid device public key")
        message = f"AKFES-DEVICE-KEY-v1|{device_public_key}".encode()
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, message)
    except (ValueError, InvalidSignature) as exc:
        raise HTTPException(400, "Device public key is not signed by the submitted identity") from exc


def _confirmation_code(device: Device, password_hash: str, window: int) -> str:
    fields = ('AKFES-DEVICE-CONFIRM-v2', device.user_id, device.device_id, password_hash,
              str(device.session_version), device.identity_public_key, device.device_public_key or '', str(window))
    return hmac.new(settings.SECRET_KEY.encode(), '\0'.join(fields).encode(), hashlib.sha256).hexdigest()[:8].upper()


def approval_code(device: Device, password_hash: str) -> str:
    return _confirmation_code(device, password_hash, int(time.time()) // CODE_WINDOW_SECONDS)


def matches_approval_code(device: Device, code: str, password_hash: str) -> bool:
    window = int(time.time()) // CODE_WINDOW_SECONDS
    return any(hmac.compare_digest(code.upper(), _confirmation_code(device, password_hash, n))
               for n in (window, window - 1))


async def activate_login_device(db: AsyncSession, device: Device, *, expected_version: int,
                                actor_id: str | None) -> schemas.DeviceActionResponse:
    """Called by a hardware-authenticated approval while holding the account lock."""
    if (not device.device_public_key or not device.device_key_signature or
            device.pending_identity_public_key not in (None, device.identity_public_key) or
            device.pending_device_public_key not in (None, device.device_public_key)):
        raise HTTPException(409, 'Device identity changed; sign in again')
    verify_device_key_binding(device.identity_public_key, device.device_public_key, device.device_key_signature)
    policy = select(User.id).where(User.id == device.user_id, User.disabled_at.is_(None),
                                   User.arduino_device_approval.is_(True)).exists()
    changed = await db.execute(update(Device).where(
        Device.device_id == device.device_id, Device.user_id == device.user_id, Device.status == 'pending',
        Device.revoked_at.is_(None), Device.session_version == expected_version, policy,
        Device.identity_public_key == device.identity_public_key, Device.device_public_key == device.device_public_key,
    ).values(status='approved', approved_at=datetime.now(timezone.utc), session_version=Device.session_version + 1,
             pending_identity_public_key=None, pending_device_public_key=None, pending_device_key_signature=None)
      .returning(Device.device_id))
    if changed.scalar_one_or_none() is None:
        raise HTTPException(409, 'Device approval request changed')
    await record_security_event(db, 'device.approve', 'allowed', user_id=device.user_id, device_id=actor_id or device.device_id,
                                target_device_id=device.device_id, details='trusted_device_and_board' if actor_id else 'direct_board')
    return schemas.DeviceActionResponse(status='approved', device_id=device.device_id, message='Device approved; sign in again')
