import base64
import hashlib
import hmac
import json
import secrets
import time
import uuid
from threading import Lock
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from app.core.audit import record_security_event
from app.core.config import settings
from app.core.database import get_db
from app.core.device_approval import lock_account, activate_login_device, approval_code, matches_approval_code, verify_device_key_binding as _verify_device_key_binding
from app.core.high_risk import require_arduino_grant
from app.core.friend_gateway import local_account_blocked
from app.core.friend_origin import friend_invite_origins
from app.core.rate_limit import allow, allow_device_challenge, allow_login, allow_registration
from app.core.redis_client import make_redis_client
from app.core.security import (
    DUMMY_PASSWORD_HASH, create_access_token, get_current_user, hash_password_async,
    needs_password_rehash, resolve_session_token, security_scheme, verify_password_async,
)
from app.models import schemas
from app.models.device import Device
from app.models.user import User
from app.models.push import PushRegistration
from app.realtime import event_bus
from app.services import friend_invites

router = APIRouter()
DEVICE_CHALLENGE_TTL = 90
_local_device_challenges:dict[str,tuple[float,str]]={}
_local_device_challenges_lock=Lock()

def _device_challenge_key(challenge_id: str) -> str:
    return f"akfes:device-pop:{challenge_id}"

def _device_pop_message(challenge_id: str, username: str, device_id: str, nonce: str) -> bytes:
    return f"AKFES-DEVICE-POP-v1|{challenge_id}|{username}|{device_id}|{nonce}".encode()

def _store_local_device_challenge(key:str,value:str)->bool:
    now=time.time()
    with _local_device_challenges_lock:
        expired=[item for item,(expires,_) in _local_device_challenges.items() if expires<=now]
        for item in expired:_local_device_challenges.pop(item,None)
        if key in _local_device_challenges:return False
        # A local developer process must stay bounded even under malformed use.
        if len(_local_device_challenges)>=1024:
            oldest=min(_local_device_challenges,key=lambda item:_local_device_challenges[item][0])
            _local_device_challenges.pop(oldest,None)
        _local_device_challenges[key]=(now+DEVICE_CHALLENGE_TTL,value)
        return True

def _take_local_device_challenge(key:str)->str|None:
    now=time.time()
    with _local_device_challenges_lock:
        entry=_local_device_challenges.pop(key,None)
    if entry is None or entry[0]<=now:return None
    return entry[1]

def _verify_invite(invite_code: str | None) -> bool:
    if settings.DEBUG and not settings.REGISTRATION_INVITE_SHA256:
        return True
    if not settings.REGISTRATION_INVITE_SHA256 or not invite_code:
        return False
    return hmac.compare_digest(hashlib.sha256(invite_code.encode()).hexdigest(), settings.REGISTRATION_INVITE_SHA256.lower())

async def _account_has_arduino(db:AsyncSession,user_id:str)->bool:
    configured=(await db.execute(select(func.count()).select_from(Device).where(
        Device.user_id==user_id,Device.status=='approved',Device.revoked_at.is_(None),Device.arduino_pin_key_wrapped.is_not(None)
    ))).scalar_one()
    return configured>0

async def _enforce_active_device_limit(db:AsyncSession,user_id:str)->None:
    active=(await db.execute(select(func.count()).select_from(Device).where(
        Device.user_id==user_id,Device.revoked_at.is_(None)
    ))).scalar_one()
    if active>=settings.MAX_ACTIVE_DEVICES_PER_USER:
        raise HTTPException(409,'Active device limit reached; revoke an old device first')

def normalize_username(username: str) -> str:
    return username.strip().lower()

async def _consume_device_challenge(challenge_id: str, username: str, device_id: str) -> str:
    client = make_redis_client(socket_connect_timeout=1, socket_timeout=2)
    try:
        raw = await client.getdel(_device_challenge_key(challenge_id))
    except Exception as exc:
        if not settings.SECURITY_STATE_LOCAL_FALLBACK:
            raise HTTPException(503, "Device proof service unavailable") from exc
        raw=_take_local_device_challenge(_device_challenge_key(challenge_id))
    finally:
        try: await client.aclose()
        except Exception: pass
    if raw is None:
        raise HTTPException(401, "Invalid device proof")
    try: record = json.loads(raw)
    except Exception as exc: raise HTTPException(401, "Invalid device proof") from exc
    if record.get('username') != username or record.get('device_id') != device_id:
        raise HTTPException(401, "Invalid device proof")
    return str(record.get('nonce') or '')

@router.post('/device-challenge', response_model=schemas.DeviceChallengeResponse)
async def device_challenge(body: schemas.DeviceChallengeRequest, request: Request):
    if not settings.AUTH_ISSUER_ENABLED:
        raise HTTPException(503, 'Authentication issuer is not enabled on this node')
    client_ip = request.client.host if request.client else 'unknown'
    if not await allow_device_challenge(client_ip):
        raise HTTPException(429, 'Too many device proof attempts; try again later')
    challenge_id, nonce = str(uuid.uuid4()), secrets.token_urlsafe(32)
    value=json.dumps({'username':normalize_username(body.username),'device_id':body.device_id,'nonce':nonce},separators=(',',':'))
    client=make_redis_client(socket_connect_timeout=1,socket_timeout=2)
    try: ok=await client.set(_device_challenge_key(challenge_id),value,ex=DEVICE_CHALLENGE_TTL,nx=True)
    except Exception as exc:
        if not settings.SECURITY_STATE_LOCAL_FALLBACK:raise HTTPException(503,'Device proof service unavailable') from exc
        ok=_store_local_device_challenge(_device_challenge_key(challenge_id),value)
    finally:
        try: await client.aclose()
        except Exception: pass
    if not ok: raise HTTPException(503,'Could not allocate device proof challenge')
    return schemas.DeviceChallengeResponse(challenge_id=challenge_id,nonce=nonce,expires_at=str(int(time.time()+DEVICE_CHALLENGE_TTL)))

@router.post('/register', response_model=schemas.AuthResponse, status_code=status.HTTP_201_CREATED)
async def register(body: schemas.RegisterRequest, request: Request, db: AsyncSession=Depends(get_db)):
    if not settings.AUTH_ISSUER_ENABLED: raise HTTPException(503,'Authentication issuer is not enabled on this node')
    client_ip=request.client.host if request.client else 'unknown'
    if not await allow_registration(client_ip): raise HTTPException(429,'Too many registration attempts; try again later')
    # Keep public failure text intentionally generic to reduce account/invite enumeration.
    username=normalize_username(body.username)
    invitation = None
    if body.friend_invite_token is not None:
        if body.invite_code is not None:
            raise HTTPException(403, 'Friend invitation is unavailable')
        invitation = await friend_invites.authorize_registration(db, body.friend_invite_token, username)
    elif not _verify_invite(body.invite_code):
        raise HTTPException(403,'Registration is not available')
    existing_id = (await db.execute(select(User.id).where(func.lower(User.username) == username))).scalar_one_or_none()
    if existing_id is not None:
        # Legacy unfinished registrations resume through a fresh password login.
        raise HTTPException(403, 'Registration is not available')
    _verify_device_key_binding(body.identity_public_key,body.device_public_key,body.device_key_signature)
    user=User(id=str(uuid.uuid4()),username=username,nickname=username,password_hash=await hash_password_async(body.password))
    db.add(user)
    try:
        await db.flush()
    except IntegrityError as exc:
        raise HTTPException(403, 'Registration is not available') from exc
    now=datetime.now(timezone.utc)
    device=Device(device_id=str(uuid.uuid4()),user_id=user.id,identity_public_key=body.identity_public_key,
                  device_public_key=body.device_public_key,device_key_signature=body.device_key_signature,device_name=body.device_name.strip(),
                  status='approved',approved_at=now,last_seen=now)
    db.add(device); await db.flush()
    if invitation:
        await friend_invites.claim(db, invitation, user.id)
    await record_security_event(db,'account.register','allowed',user_id=user.id,device_id=device.device_id)
    token=create_access_token(user.id,device.device_id,device.session_version)
    response = schemas.AuthResponse(user_id=user.id,username=user.username,device_id=device.device_id,session_token=token,
        is_new_device=True, arduino_setup_required=True, friend_invite_pending=invitation is not None)
    if invitation:
        # The client's next request opens the direct chat on the API service.
        await db.commit()
    return response


@router.get('/friend-invite-origin', response_model=schemas.FriendInviteOrigin)
async def invitation_origin(current: tuple = Depends(get_current_user)):
    enabled = friend_invites.can_issue_friend_invites(settings, current[0])
    origins = friend_invite_origins(settings) if enabled else []
    return schemas.FriendInviteOrigin(enabled=enabled, origin=origins[0] if origins else None, origins=origins)


@router.post('/friend-invites', response_model=schemas.FriendInviteCreated, status_code=201)
async def issue_friend_invite(current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    created = await friend_invites.issue(db, current)
    await db.commit()
    return created


@router.get('/friend-invites', response_model=schemas.FriendInviteList)
async def list_friend_invites(current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    return await friend_invites.list_active(db, current)


@router.post('/friend-invites/claim', response_model=schemas.FriendInviteClaimed)
async def redeem_friend_invite(body: schemas.FriendInviteClaimRequest, current: tuple = Depends(get_current_user),
                               db: AsyncSession = Depends(get_db)):
    invite_id = await friend_invites.redeem_for_member(db, current, body.token)
    await db.commit()
    return schemas.FriendInviteClaimed(invite_id=invite_id)


@router.delete('/friend-invites/{invite_id}', status_code=204)
async def cancel_friend_invite(invite_id: uuid.UUID, current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    await friend_invites.revoke(db, current, invite_id)
    await db.commit()

async def _check_device_proof(body: schemas.LoginRequest, username: str, device: Device, db: AsyncSession) -> None:
    if not body.device_challenge_id or not body.device_proof_b64:
        raise HTTPException(401, 'Device proof required')
    nonce = await _consume_device_challenge(body.device_challenge_id, username, device.device_id)
    try:
        public = Ed25519PublicKey.from_public_bytes(base64.b64decode(device.identity_public_key, validate=True))
        signature = base64.b64decode(body.device_proof_b64, validate=True)
        public.verify(signature, _device_pop_message(body.device_challenge_id, username, device.device_id, nonce))
    except (ValueError, InvalidSignature) as exc:
        await record_security_event(db, 'auth.device_pop', 'denied', user_id=device.user_id, device_id=device.device_id)
        await db.commit()
        raise HTTPException(401, 'Invalid device proof') from exc


@router.post('/login', response_model=schemas.AuthResponse)
async def login(body: schemas.LoginRequest, request: Request, db: AsyncSession=Depends(get_db)):
    if not settings.AUTH_ISSUER_ENABLED: raise HTTPException(503,'Authentication issuer is not enabled on this node')
    client_ip=request.client.host if request.client else 'unknown'; username=normalize_username(body.username)
    if not await allow_login(f'{client_ip}:{username}'): raise HTTPException(429,'Too many login attempts; try again later')
    user=(await db.execute(select(User).where(func.lower(User.username)==username))).scalar_one_or_none()
    if user is None or local_account_blocked(settings, user.id):
        await verify_password_async(body.password,DUMMY_PASSWORD_HASH)
        raise HTTPException(401,'Invalid credentials')
    if not await verify_password_async(body.password,user.password_hash):
        await record_security_event(db,'auth.login','denied',user_id=user.id,details='invalid_credentials')
        # The dependency rolls back requests that raise an HTTP error.
        await db.commit()
        raise HTTPException(401,'Invalid credentials')
    if user.disabled_at is not None:
        raise HTTPException(403,'Account suspended')

    await lock_account(db, user)
    now = datetime.now(timezone.utc)
    binding = (body.identity_public_key, body.device_public_key, body.device_key_signature)
    if any(binding):
        if not all(binding):
            raise HTTPException(400, 'A complete signed device binding is required')
        _verify_device_key_binding(*binding)
    device = None
    if body.device_id:
        device = await db.scalar(select(Device).where(
            Device.device_id == body.device_id, Device.user_id == user.id).with_for_update())
    is_new = device is None
    if is_new:
        if not all(binding):
            raise HTTPException(400, 'A signed identity and device key are required for a new device')
        # A lost local ID (including a lost signup response) must not create a
        # second identity or allow a revoked device to discard its identifier.
        matches = (await db.scalars(select(Device).where(
            Device.user_id == user.id, or_(Device.identity_public_key == body.identity_public_key,
                                          Device.device_public_key == body.device_public_key)))).all()
        if any(row.revoked_at is not None or row.status == 'revoked' for row in matches):
            raise HTTPException(403, 'Device revoked')
        for row in matches:
            if row.identity_public_key == body.identity_public_key and row.device_public_key == body.device_public_key:
                raise HTTPException(409, {'code': 'device_proof_required', 'device_id': row.device_id})
        if matches:
            raise HTTPException(409, 'Device key binding conflicts with a registered device')
        await _enforce_active_device_limit(db, user.id)
        device = Device(device_id=str(uuid.uuid4()), user_id=user.id, identity_public_key=body.identity_public_key,
                        device_public_key=body.device_public_key, device_key_signature=body.device_key_signature,
                        device_name=(body.device_name or 'Unknown Device').strip(),
                        status='pending' if user.arduino_device_approval else 'approved',
                        approved_at=None if user.arduino_device_approval else now,
                        last_seen=now)
        db.add(device)
        await db.flush()
    else:
        if device.revoked_at is not None or device.status == 'revoked':
            raise HTTPException(403, 'Device revoked')
        if device.status not in ('pending', 'approved'):
            raise HTTPException(403, 'Device unavailable')
        missing_binding = not device.device_public_key or not device.device_key_signature
        if settings.REQUIRE_DEVICE_POP or user.arduino_device_approval or missing_binding or device.status == 'pending':
            await _check_device_proof(body, username, device, db)
        if all(binding):
            if (device.identity_public_key != body.identity_public_key
                    or device.device_public_key and device.device_public_key != body.device_public_key):
                raise HTTPException(409, 'Device keys changed; use a separate device identity')
            if missing_binding:
                device.device_public_key = body.device_public_key
                device.device_key_signature = body.device_key_signature
        elif missing_binding or device.status == 'pending':
            raise HTTPException(400, 'A signed device binding is required')
        if device.status == 'pending':
            # Only the original identity can finish the legacy login. Do not
            # promote replacement keys, or a previously issued pending token.
            device.pending_identity_public_key = None
            device.pending_device_public_key = None
            device.pending_device_key_signature = None
            if not user.arduino_device_approval:
                device.status = 'approved'
                device.approved_at = device.approved_at or now
                device.session_version += 1
        device.last_seen = now
    # Migrate a legacy password hash only after all login checks have passed.
    if needs_password_rehash(user.password_hash):
        user.password_hash=await hash_password_async(body.password)
    await record_security_event(db,'auth.login','allowed',user_id=user.id,device_id=device.device_id)
    token=create_access_token(user.id,device.device_id,device.session_version)
    return schemas.AuthResponse(user_id=user.id, username=user.username, device_id=device.device_id, session_token=token,
        is_new_device=is_new, arduino_device_approval=user.arduino_device_approval,
        friend_invite_pending=device.status == 'approved' and await friend_invites.pending_conversation(db, user.id),
        requires_approval=device.status == 'pending', trusted_approval_available=device.status == 'pending',
        approval_code=approval_code(device, user.password_hash) if device.status == 'pending' else None,
        arduino_setup_required=not await _account_has_arduino(db,user.id))


async def _reauthenticate_device_manager(password: str, current: tuple, db: AsyncSession):
    user, actor = current
    # Keep the issuer-only security Redis bucket available in older deployments.
    if not await allow('device-confirm', user.id, settings.RATE_LIMIT_LOGIN):
        raise HTTPException(429, 'Too many device management attempts; try again later')
    if not await verify_password_async(password, user.password_hash):
        raise HTTPException(403, 'Incorrect account password')
    version = actor.session_version
    await lock_account(db, user)
    actor_active = await db.scalar(select(Device.device_id).where(
        Device.device_id == actor.device_id, Device.user_id == user.id, Device.status == 'approved',
        Device.revoked_at.is_(None), Device.session_version == version).with_for_update())
    if not actor_active:
        raise HTTPException(403, 'An active device session is required')
    return user, actor


@router.post('/device-approval-policy', response_model=schemas.DeviceApprovalPolicyResponse)
async def change_device_approval_policy(body: schemas.DeviceApprovalPolicyRequest,
                                        current: tuple = Depends(require_arduino_grant('device.approval_policy')),
                                        db: AsyncSession = Depends(get_db)):
    user, actor = await _reauthenticate_device_manager(body.password, current, db)
    if not await _account_has_arduino(db, user.id):
        raise HTTPException(409, 'An active enrolled Arduino is required')
    user.arduino_device_approval = body.enabled
    await record_security_event(db, 'device.approval_policy', 'allowed', user_id=user.id, device_id=actor.device_id,
                                details='enabled' if body.enabled else 'disabled')
    return schemas.DeviceApprovalPolicyResponse(enabled=body.enabled)


@router.post('/devices/{device_id}/confirm', response_model=schemas.DeviceActionResponse)
async def confirm_device(device_id: uuid.UUID, body: schemas.ConfirmDeviceRequest,
                         current: tuple = Depends(require_arduino_grant('device.approve')),
                         db: AsyncSession = Depends(get_db)):
    user, actor = await _reauthenticate_device_manager(body.password, current, db)
    if not user.arduino_device_approval:
        raise HTTPException(409, 'New-device hardware approval is disabled')
    if not await _account_has_arduino(db, user.id):
        raise HTTPException(409, 'An active enrolled Arduino is required')
    target = await db.scalar(select(Device).where(Device.device_id == str(device_id),
                             Device.user_id == user.id, Device.revoked_at.is_(None)).with_for_update())
    if target is None:
        raise HTTPException(404, 'Device not found')
    if (target.status != 'pending' or target.identity_public_key != body.identity_public_key
            or target.device_public_key != body.device_public_key
            or not matches_approval_code(target, body.approval_code, user.password_hash)):
        raise HTTPException(409, 'Device request changed or confirmation code expired')
    return await activate_login_device(db, target, expected_version=target.session_version, actor_id=actor.device_id)


async def _revoke_managed_devices(body: schemas.DeviceManagementRequest, current: tuple,
                                  db: AsyncSession, target_id: str | None):
    user, actor = await _reauthenticate_device_manager(body.password, current, db)
    if target_id == actor.device_id:
        raise HTTPException(400, 'Use logout for the current device')
    statement = select(Device).where(Device.user_id == user.id, Device.device_id != actor.device_id)
    if target_id is not None:
        statement = statement.where(Device.device_id == target_id)
    else:
        statement = statement.where(Device.revoked_at.is_(None))
    targets = (await db.scalars(statement.order_by(Device.device_id).with_for_update()
                                .execution_options(populate_existing=True))).all()
    if target_id is not None and not targets:
        raise HTTPException(404, 'Device not found')
    if user.arduino_device_approval and any(
        d.status == 'approved' and d.revoked_at is None and d.arduino_pin_key_wrapped for d in targets
    ):
        remaining = select(Device.device_id).where(Device.user_id == user.id, Device.revoked_at.is_(None),
            Device.status == 'approved', Device.arduino_pin_key_wrapped.is_not(None),
            Device.device_id.not_in([d.device_id for d in targets])).exists()
        if not await db.scalar(select(remaining)):
            raise HTTPException(409, 'Disable new-device Arduino approval before removing the last enrolled device')
    revoked = []
    for device in targets:
        if device.revoked_at is not None:
            continue
        device.status = 'revoked'
        device.revoked_at = datetime.now(timezone.utc)
        device.session_version += 1
        device.pending_identity_public_key = None
        device.pending_device_public_key = None
        device.pending_device_key_signature = None
        revoked.append(device.device_id)
    if revoked:
        await db.execute(delete(PushRegistration).where(PushRegistration.device_id.in_(revoked)))
    await record_security_event(db, 'device.revoke' if target_id else 'device.revoke_all', 'allowed',
                                user_id=user.id, device_id=actor.device_id, target_device_id=target_id,
                                details=f'revoked_count={len(revoked)}')
    await db.commit()
    for device_id in revoked:
        await event_bus.publish_to_user(user.id, {'type': 'device_revoked', 'device_id': device_id})
    return schemas.DeviceActionResponse(status='revoked', device_id=target_id or actor.device_id,
                                        message=f'Revoked {len(revoked)} device(s)')


@router.post('/devices/{device_id}/revoke', response_model=schemas.DeviceActionResponse)
async def revoke_device(device_id: uuid.UUID, body: schemas.DeviceManagementRequest,
                        current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    return await _revoke_managed_devices(body, current, db, str(device_id))


@router.post('/devices/revoke-all-except-current', response_model=schemas.DeviceActionResponse)
async def revoke_other_devices(body: schemas.DeviceManagementRequest, current: tuple = Depends(get_current_user),
                              db: AsyncSession = Depends(get_db)):
    return await _revoke_managed_devices(body, current, db, None)


@router.get('/device-status', response_model=schemas.AuthResponse)
async def device_status(credentials:HTTPAuthorizationCredentials=Depends(security_scheme),db:AsyncSession=Depends(get_db)):
    user,device=await resolve_session_token(credentials.credentials,db,allow_pending=True)
    pending = device.status == 'pending' and user.arduino_device_approval
    if device.status != 'approved' and not pending:
        raise HTTPException(401, 'Sign in again to complete this device login')
    return schemas.AuthResponse(user_id=user.id, username=user.username, device_id=device.device_id,
        session_token=credentials.credentials, arduino_device_approval=user.arduino_device_approval,
        friend_invite_pending=not pending and await friend_invites.pending_conversation(db, user.id),
        requires_approval=pending, trusted_approval_available=pending,
        approval_code=approval_code(device, user.password_hash) if pending else None,
        arduino_setup_required=not await _account_has_arduino(db,user.id))

@router.post('/refresh', response_model=schemas.AuthResponse)
async def refresh_session(current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    """Rotate an active in-memory access token without weakening device checks.

    The normal authentication dependency validates the current signature,
    expiry, account state, device approval, and session version before a new
    short-lived token is issued.  No persistent refresh credential is stored
    in the browser.
    """
    user,device=current
    device.last_seen=datetime.now(timezone.utc)
    token=create_access_token(user.id,device.device_id,device.session_version)
    await db.flush()
    return schemas.AuthResponse(
        user_id=user.id,username=user.username,device_id=device.device_id,session_token=token,
        requires_approval=False,key_changed=False,bootstrap_required=False,arduino_device_approval=user.arduino_device_approval,
        friend_invite_pending=await friend_invites.pending_conversation(db, user.id),
        arduino_setup_required=not await _account_has_arduino(db,user.id)
    )

@router.post('/logout',status_code=204)
async def logout(current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    user,device=current; device.session_version+=1
    await db.execute(delete(PushRegistration).where(PushRegistration.device_id==device.device_id))
    await record_security_event(db,'auth.logout','allowed',user_id=user.id,device_id=device.device_id)
    await db.flush(); await db.commit()
    await event_bus.publish_to_user(user.id,{'type':'session_revoked','device_id':device.device_id})
    return None
