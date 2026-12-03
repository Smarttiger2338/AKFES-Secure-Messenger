import hashlib
from datetime import datetime, timezone

from fastapi import Depends, Header, HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import safe_security_log
from app.core.database import get_db
from app.core.device_approval import lock_account
from app.core.security import get_current_user
from app.models.device import Device
from app.models.security import ArduinoGrant, SecurityAuditEvent


async def record_audit(
    db: AsyncSession,
    user_id: str | None,
    device_id: str | None,
    action: str,
    result: str,
    target_device_id: str | None = None,
    details: str | None = None,
):
    safe_security_log(action, result, user_id=user_id, device_id=device_id, details={"target_device_id":target_device_id,"details":details} if target_device_id or details else None)
    db.add(SecurityAuditEvent(
        user_id=user_id,
        device_id=device_id,
        action=action,
        result=result,
        target_device_id=target_device_id,
        details=details,
    ))


def arduino_grant_lookup_id(token: str, session_version: int) -> str:
    # The client retains its random UUID. A hex digest fits the existing
    # column and cannot match a legacy grant stored as a hyphenated UUID.
    scope = f"akfes:arduino:grant:v2:{session_version}:{token}"
    return hashlib.sha256(scope.encode()).hexdigest()[:36]


DEVICE_POLICY_GRANTS = {'device.approve', 'device.approval_policy'}


def device_policy_grant_id(token: str, session_version: int, signer_id: str, wrapped_verifier: str) -> str:
    # Public grant tokens stay opaque. Only the exact still-enrolled key can
    # reconstruct this DB lookup ID; replacing or revoking it invalidates the grant.
    material = '\0'.join(('akfes:device-policy-grant:v1', token, str(session_version), signer_id, wrapped_verifier))
    return hashlib.sha256(material.encode()).hexdigest()[:36]


def require_arduino_grant(action: str):
    async def dependency(
        current: tuple = Depends(get_current_user),
        db: AsyncSession = Depends(get_db),
        x_arduino_grant: str | None = Header(default=None, alias="X-Arduino-Grant"),
    ):
        user, device = current
        if not x_arduino_grant:
            await record_audit(db, user.id, device.device_id, action, "denied", details="arduino_grant_required")
            raise HTTPException(status_code=428, detail="Arduino authentication required")
        if action in DEVICE_POLICY_GRANTS:
            # Same order as login, revocation and verifier rotation. Keep signer
            # locks through the account change, including concurrent admin revokes.
            await lock_account(db, user)
            signers = (await db.execute(select(Device.device_id, Device.arduino_pin_key_wrapped).where(
                Device.user_id == user.id, Device.status == 'approved', Device.revoked_at.is_(None),
                Device.arduino_pin_key_wrapped.is_not(None),
            ).order_by(Device.device_id).with_for_update())).all()
            lookup = [device_policy_grant_id(x_arduino_grant, device.session_version, signer_id, verifier)
                      for signer_id, verifier in signers]
        else:
            lookup = [arduino_grant_lookup_id(x_arduino_grant, device.session_version)]
        now = datetime.now(timezone.utc)
        result = await db.execute(
            update(ArduinoGrant)
            .where(
                ArduinoGrant.grant_id.in_(lookup),
                ArduinoGrant.user_id == user.id,
                ArduinoGrant.device_id == device.device_id,
                ArduinoGrant.action == action,
                ArduinoGrant.used_at.is_(None),
                ArduinoGrant.expires_at > now,
            )
            .values(used_at=now)
            .returning(ArduinoGrant.grant_id)
        )
        consumed_grant_id = result.scalar_one_or_none()
        if consumed_grant_id is None:
            await record_audit(db, user.id, device.device_id, action, "denied", details="invalid_expired_or_used_grant")
            raise HTTPException(status_code=403, detail="Invalid, expired, or already used Arduino authentication grant")
        await record_audit(db, user.id, device.device_id, action, "allowed", details="arduino_grant_consumed")
        return current
    return dependency
