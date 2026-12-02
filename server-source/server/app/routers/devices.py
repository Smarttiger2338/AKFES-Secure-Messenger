from datetime import datetime, timezone
import hashlib

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.security import get_current_user
from app.models import schemas
from app.models.device import Device

router = APIRouter()


def fingerprint(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:32]


def device_info(device: Device, current_device_id: str, hardware_approval: bool = False) -> schemas.DeviceInfo:
    displayed_identity = device.identity_public_key
    return schemas.DeviceInfo(
        device_id=device.device_id,
        device_name=device.device_name,
        identity_public_key=displayed_identity,
        device_public_key=device.device_public_key,
        device_key_signature=device.device_key_signature,
        status=device.status,
        key_fingerprint=fingerprint(displayed_identity),
        created_at=device.created_at.isoformat() if device.created_at else None,
        approved_at=device.approved_at.isoformat() if device.approved_at else None,
        last_seen=device.last_seen.isoformat() if device.last_seen else None,
        key_changed_at=device.key_changed_at.isoformat() if device.key_changed_at else None,
        is_current=device.device_id == current_device_id,
        arduino_configured=bool(device.arduino_pin_key_wrapped),
        trusted_approval_available=hardware_approval and device.status == 'pending' and device.revoked_at is None,
    )


@router.get("", response_model=schemas.DeviceListResponse)
async def list_devices(current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    user, current_device = current
    current_device.last_seen = datetime.now(timezone.utc)
    result = await db.execute(
        select(Device).where(Device.user_id == user.id).order_by(Device.created_at.desc())
    )
    devices = result.scalars().all()
    return schemas.DeviceListResponse(devices=[device_info(d, current_device.device_id, user.arduino_device_approval) for d in devices])
