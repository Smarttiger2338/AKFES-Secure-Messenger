from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.database import get_db
from app.core.rate_limit import allow_push_register
from app.core.roles import require_control_plane
from app.core.security import get_current_user
from app.models import schemas
from app.models.push import PushRegistration
from app.push import encrypt_device_token, token_digest

router = APIRouter()


@router.put("/apns", response_model=schemas.APNSRegistrationResponse)
async def register_apns(
    body: schemas.APNSRegistrationRequest,
    current: tuple = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    require_control_plane()
    if not settings.APNS_ENABLED or not settings.APNS_TOKEN_ENCRYPTION_KEY:
        raise HTTPException(status_code=503, detail="Push notifications are not configured")
    _, device = current
    if device.status != "approved" or device.revoked_at is not None:
        raise HTTPException(status_code=403, detail="Only approved devices can register push notifications")
    if not await allow_push_register(device.device_id):
        raise HTTPException(status_code=429, detail="Too many push registration attempts")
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
    await db.flush()
    return schemas.APNSRegistrationResponse(status="registered", device_id=device.device_id)


@router.delete("/apns", status_code=status.HTTP_204_NO_CONTENT)
async def unregister_apns(
    current: tuple = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    require_control_plane()
    _, device = current
    await db.execute(delete(PushRegistration).where(PushRegistration.device_id == device.device_id))
    return None
