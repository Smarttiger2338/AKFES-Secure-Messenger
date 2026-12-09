import hashlib

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.database import get_db
from app.core.rate_limit import allow_push_register
from app.core.roles import require_control_plane
from app.core.security import get_current_user
from app.models import schemas
from app.models.device import Device
from app.models.push import PushRegistration
from app.push import encrypt_device_token, token_digest

router = APIRouter()


@router.put("/apns", response_model=schemas.APNSRegistrationResponse)
async def register_apns(
    body: schemas.APNSRegistrationRequest,
    current: tuple = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    return await _register(body, current, db, removal_digest=None)


@router.put("/apns/registration", response_model=schemas.APNSRegistrationResponse)
async def register_managed_apns(
    body: schemas.APNSManagedRegistrationRequest,
    current: tuple = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    return await _register(body, current, db, removal_digest=body.removal_digest)


async def _register(body: schemas.APNSRegistrationRequest, current: tuple, db: AsyncSession, *, removal_digest: str | None):
    require_control_plane()
    if not settings.APNS_ENABLED or not settings.APNS_TOKEN_ENCRYPTION_KEY:
        raise HTTPException(status_code=503, detail="Push notifications are not configured")
    _, device = current
    if device.status != "approved" or device.revoked_at is not None:
        raise HTTPException(status_code=403, detail="Only approved devices can register push notifications")
    if not await allow_push_register(device.device_id):
        raise HTTPException(status_code=429, detail="Too many push registration attempts")
    # Recheck the credential under the same device lock as logout and revocation.
    conditions = (Device.device_id == device.device_id, Device.session_version == device.session_version,
                  Device.status == "approved", Device.revoked_at.is_(None))
    if db.get_bind().dialect.name == "sqlite":
        lock = update(Device).where(*conditions).values(session_version=Device.session_version).returning(Device.device_id)
    else:
        lock = select(Device.device_id).where(*conditions).with_for_update()
    if await db.scalar(lock) is None:
        raise HTTPException(status_code=401, detail="Session revoked")
    token = body.token.lower()
    digest = token_digest(token)
    collision = (await db.execute(select(PushRegistration).where(
        PushRegistration.token_sha256 == digest,
        PushRegistration.device_id != device.device_id,
    ))).scalar_one_or_none()
    if collision is not None:
        await db.delete(collision)
        await db.flush()
    registration = await db.get(PushRegistration, device.device_id)
    if registration is None:
        registration = PushRegistration(
            device_id=device.device_id,
            token_sha256=digest,
            token_ciphertext=encrypt_device_token(token),
            environment=body.environment,
        )
        db.add(registration)
    else:
        registration.token_sha256 = digest
        registration.token_ciphertext = encrypt_device_token(token)
        registration.environment = body.environment
    registration.removal_digest = removal_digest
    await db.flush()
    return schemas.APNSRegistrationResponse(status="registered", device_id=device.device_id)


@router.post("/apns/remove-registration", status_code=status.HTTP_204_NO_CONTENT)
async def remove_registration(body: schemas.APNSRemovalRequest, request: Request, db: AsyncSession = Depends(get_db)):
    require_control_plane()
    source = request.client.host if request.client else 'unknown'
    if not await allow_push_register(f"remove:{source}"):
        raise HTTPException(status_code=429, detail="Too many push removal attempts")
    digest = hashlib.sha256(body.removal_token.encode("ascii")).hexdigest()
    await db.execute(delete(PushRegistration).where(
        PushRegistration.device_id == body.device_id, PushRegistration.removal_digest == digest))


@router.delete("/apns", status_code=status.HTTP_204_NO_CONTENT)
async def unregister_apns(
    current: tuple = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    require_control_plane()
    _, device = current
    await db.execute(delete(PushRegistration).where(PushRegistration.device_id == device.device_id))
    return None
