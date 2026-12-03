import asyncio
import base64
import hashlib
import hmac
import json
import logging
import secrets
import struct
import time
import urllib.parse
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timedelta, timezone
from typing import Literal

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response
from pydantic import BaseModel, Field, field_validator
from redis.exceptions import RedisError
from sqlalchemy import case, delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import record_security_event
from app.core.config import settings
from app.core.database import get_db
from app.core.rate_limit import allow
from app.core.redis_client import make_redis_client
from app.core.security import get_current_user, verify_password_async
from app.models.admin import AdminMfa, AdminPasskey
from app.models.device import Device
from app.models.push import PushRegistration
from app.models.security import SecurityAuditEvent
from app.models.user import User
from app.realtime import event_bus

router=APIRouter()
log=logging.getLogger(__name__)


class PasswordBody(BaseModel): password:str=Field(...,min_length=10,max_length=128)
ADMIN_GRANT_ACTIONS=frozenset({'admin.user_suspend','admin.user_reactivate','admin.user_revoke_devices','admin.user_revoke_device','admin.passkey_register','admin.totp_rotate'})


class GrantScope(BaseModel):
    action:str=Field(...,min_length=1,max_length=64)
    target_id:str=Field(...,min_length=1,max_length=64)
class TotpBody(GrantScope): code:str=Field(...,pattern=r'^[0-9]{6}$')
class TotpConfirmBody(BaseModel):
    code:str=Field(...,pattern=r'^[0-9]{6}$')
    setup_id:str=Field(...,min_length=32,max_length=64)
class PasskeyRegisterBody(BaseModel):
    challenge_id:str=Field(...,min_length=16,max_length=64);credential_id:str=Field(...,min_length=16,max_length=1024);public_key_spki_b64:str=Field(...,min_length=80,max_length=2048);client_data_json_b64:str=Field(...,min_length=16,max_length=4096);name:str=Field(default='Passkey',min_length=1,max_length=64)
class PasskeyAssertionBody(GrantScope):
    challenge_id:str=Field(...,min_length=16,max_length=64);credential_id:str=Field(...,min_length=16,max_length=1024);client_data_json_b64:str=Field(...,min_length=16,max_length=4096);authenticator_data_b64:str=Field(...,min_length=48,max_length=2048);signature_b64:str=Field(...,min_length=32,max_length=2048)
class ActionReason(BaseModel):
    reason: str | None = Field(default=None, min_length=3, max_length=300)

    @field_validator('reason')
    @classmethod
    def normalize_reason(cls, reason: str | None) -> str | None:
        if reason is None:
            return None
        normalized = ' '.join(reason.split())
        if len(normalized) < 3 or any(not char.isprintable() for char in normalized):
            raise ValueError('Enter a reason of at least three printable characters')
        return normalized


class SuspendBody(ActionReason):
    suspended: bool


def _b64u(data:bytes)->str:return base64.urlsafe_b64encode(data).decode().rstrip('=')
def _unb64u(value:str)->bytes:return base64.urlsafe_b64decode(value+'='*((4-len(value)%4)%4))
def _admin(user: User) -> bool:
    if settings.ADMIN_USER_IDS or not settings.DEBUG:
        return user.id in settings.ADMIN_USER_IDS
    return user.username.lower() in {v.strip().lower() for v in settings.ADMIN_USERNAMES if v.strip()}


def _require_admin(current:tuple=Depends(get_current_user))->tuple:
    user,_=current
    if not _admin(user):raise HTTPException(403,'Administrator access required')
    return current


def _mfa_key()->bytes:
    if len(settings.ADMIN_MFA_ENCRYPTION_KEY)<32:raise HTTPException(503,'Administrator MFA encryption is not configured')
    return hashlib.sha256(settings.ADMIN_MFA_ENCRYPTION_KEY.encode()).digest()
def _seal(secret:str)->str:
    nonce=secrets.token_bytes(12);return _b64u(nonce+AESGCM(_mfa_key()).encrypt(nonce,secret.encode(),b'akfes-admin-totp-v1'))
def _open(value:str)->str:
    raw=_unb64u(value);return AESGCM(_mfa_key()).decrypt(raw[:12],raw[12:],b'akfes-admin-totp-v1').decode()


def _totp(secret:str,counter:int)->str:
    key=base64.b32decode(secret);digest=hmac.new(key,struct.pack('>Q',counter),hashlib.sha1).digest();offset=digest[-1]&15
    return f'{(struct.unpack(">I",digest[offset:offset+4])[0]&0x7fffffff)%1_000_000:06d}'
def _verify_totp(secret:str,code:str)->bool:
    counter=int(time.time())//30
    return any(hmac.compare_digest(_totp(secret,counter+delta),code) for delta in (-1,0,1))


def _totp_revision(enrollment: AdminMfa | None) -> str:
    if enrollment is None:
        return 'unconfigured'
    state = json.dumps([enrollment.totp_enabled, enrollment.totp_secret_encrypted], separators=(',', ':'))
    return hashlib.sha256(state.encode()).hexdigest()


def _validate_grant_scope(action:str,target_id:str)->None:
    if action not in ADMIN_GRANT_ACTIONS:raise HTTPException(400,'Unsupported administrator action')
    if not target_id or len(target_id)>64:raise HTTPException(400,'Invalid administrator action target')


@asynccontextmanager
async def _security_store(**options):
    client = None
    try:
        client = make_redis_client(purpose='security', **options)
        yield client
    except (RedisError, OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(503, 'Administrator security store unavailable') from exc
    finally:
        if client is not None:
            with suppress(RedisError, OSError):
                await client.aclose()


async def _security_store_available() -> bool:
    try:
        async with asyncio.timeout(1):
            async with _security_store(socket_connect_timeout=0.5, socket_timeout=0.5) as client:
                return bool(await client.ping())
    except (HTTPException, TimeoutError):
        return False


def _admin_session(user: User, device: Device) -> dict:
    # Token refresh preserves this generation. Logout, revocation or device
    # reapproval changes it even when the same user returns on the same device.
    return {'user_id': user.id, 'device_id': device.device_id, 'version': device.session_version}


async def _grant(user:User,device:Device,action:str,target_id:str)->str:
    _validate_grant_scope(action,target_id)
    token=secrets.token_urlsafe(32);key='akfes:admin:grant:'+hashlib.sha256(token.encode()).hexdigest()
    async with _security_store() as client:
        stored=await client.set(key,json.dumps({'session':_admin_session(user,device),'action':action,'target_id':target_id},separators=(',',':')),ex=settings.ADMIN_STEP_UP_SECONDS,nx=True)
    if not stored:raise HTTPException(503,'Could not allocate administrator authorization')
    return token
async def _consume_grant(token:str|None,user:User,device:Device,action:str,target_id:str)->None:
    _validate_grant_scope(action,target_id)
    if not token:raise HTTPException(403,'Administrator step-up authentication required')
    key='akfes:admin:grant:'+hashlib.sha256(token.encode()).hexdigest()
    async with _security_store() as client:
        raw=await client.getdel(key)
    if raw is None:raise HTTPException(403,'Administrator step-up expired or already used')
    data=json.loads(raw)
    if data.get('session')!=_admin_session(user,device) or data.get('action')!=action or data.get('target_id')!=target_id:raise HTTPException(403,'Administrator step-up scope mismatch')


async def _challenge(kind:str,user:User,device:Device)->dict:
    challenge=_b64u(secrets.token_bytes(32));challenge_id=_b64u(secrets.token_bytes(18))
    value=json.dumps({'kind':kind,'session':_admin_session(user,device),'challenge':challenge},separators=(',',':'))
    async with _security_store() as client:
        stored=await client.set(f'akfes:admin:webauthn:{challenge_id}',value,ex=180,nx=True)
    if not stored:raise HTTPException(503,'Could not allocate passkey challenge')
    return {'challenge_id':challenge_id,'challenge':challenge}
async def _take_challenge(challenge_id:str,kind:str,user:User,device:Device)->str:
    async with _security_store() as client:
        raw=await client.getdel(f'akfes:admin:webauthn:{challenge_id}')
    if raw is None:raise HTTPException(400,'Unknown or expired passkey challenge')
    data=json.loads(raw)
    if data.get('kind')!=kind or data.get('session')!=_admin_session(user,device):raise HTTPException(400,'Passkey challenge mismatch')
    return str(data['challenge'])
def _client_data(value:str,challenge:str,expected_type:str)->bytes:
    raw=_unb64u(value)
    try:data=json.loads(raw)
    except Exception as exc:raise HTTPException(400,'Invalid passkey client data') from exc
    if data.get('type')!=expected_type or data.get('challenge')!=challenge or data.get('origin')!=settings.ADMIN_WEBAUTHN_ORIGIN:
        raise HTTPException(400,'Passkey origin or challenge mismatch')
    return raw


@router.get('/status')
async def status(current:tuple=Depends(_require_admin),db:AsyncSession=Depends(get_db)):
    user,_=current;mfa=(await db.execute(select(AdminMfa).where(AdminMfa.user_id==user.id))).scalar_one_or_none()
    count=(await db.execute(select(func.count()).select_from(AdminPasskey).where(AdminPasskey.user_id==user.id))).scalar_one()
    step_up_available = await _security_store_available()
    return {'is_admin':True,'totp_enabled':bool(mfa and mfa.totp_enabled),'passkey_count':count,
            'rp_id':settings.ADMIN_WEBAUTHN_RP_ID,'origin':settings.ADMIN_WEBAUTHN_ORIGIN,
            'step_up_available':step_up_available,
            'totp_setup_available':step_up_available and len(settings.ADMIN_MFA_ENCRYPTION_KEY)>=32}


@router.post('/totp/setup')
async def setup_totp(body:PasswordBody,current:tuple=Depends(_require_admin),db:AsyncSession=Depends(get_db),x_admin_step_up:str|None=Header(default=None)):
    user,device=current
    _mfa_key()
    if not await allow('admin-mfa-setup',device.device_id,5):raise HTTPException(429,'Too many administrator MFA setup attempts')
    if not await verify_password_async(body.password,user.password_hash):raise HTTPException(403,'Invalid password')
    existing=await db.get(AdminMfa,user.id)
    if existing is not None and existing.totp_enabled:
        await _consume_grant(x_admin_step_up,user,device,'admin.totp_rotate',user.id)
    secret=base64.b32encode(secrets.token_bytes(20)).decode().rstrip('=');setup_id=secrets.token_urlsafe(27)
    setup = {'session': _admin_session(user, device), 'secret': secret, 'revision': _totp_revision(existing)}
    async with _security_store() as client:
        stored=await client.set(f'akfes:admin:totp-setup:{setup_id}',json.dumps(setup,separators=(',',':')),ex=600,nx=True)
    if not stored:raise HTTPException(503,'Could not allocate TOTP setup')
    label=urllib.parse.quote(f'AKFES:{user.username}');issuer=urllib.parse.quote('AKFES Secure Messenger')
    return {'setup_id':setup_id,'secret':secret,'otpauth_uri':f'otpauth://totp/{label}?secret={secret}&issuer={issuer}&algorithm=SHA1&digits=6&period=30'}


@router.post('/totp/confirm')
async def confirm_totp(body:TotpConfirmBody,current:tuple=Depends(_require_admin),db:AsyncSession=Depends(get_db)):
    user,device=current
    async with _security_store() as client:
        raw=await client.getdel(f'akfes:admin:totp-setup:{body.setup_id}')
    if raw is None:raise HTTPException(400,'Unknown or expired TOTP setup')
    data=json.loads(raw)
    if data.get('session') != _admin_session(user, device):
        raise HTTPException(403, 'Invalid TOTP code')
    row = await db.get(AdminMfa, user.id)
    stale = 'TOTP configuration changed; start setup again'
    if data.get('revision') != _totp_revision(row):
        raise HTTPException(409, stale)
    if not _verify_totp(data['secret'], body.code):
        raise HTTPException(403, 'Invalid TOTP code')

    encrypted_secret = _seal(data['secret'])
    # Both branches protect the revision at write time. Another confirmation
    # may commit after the read, while this request is waiting to write.
    if row is None:
        insert_mfa = sqlite_insert if db.get_bind().dialect.name == 'sqlite' else postgres_insert
        mutation = insert_mfa(AdminMfa).values(
            user_id=user.id, totp_secret_encrypted=encrypted_secret, totp_enabled=True,
        ).on_conflict_do_nothing(index_elements=[AdminMfa.user_id])
    else:
        mutation = update(AdminMfa).where(
            AdminMfa.user_id == user.id,
            AdminMfa.totp_enabled == row.totp_enabled,
            AdminMfa.totp_secret_encrypted.is_not_distinct_from(row.totp_secret_encrypted),
        ).values(totp_secret_encrypted=encrypted_secret, totp_enabled=True)
    confirmed = (await db.execute(mutation.returning(AdminMfa.user_id))).scalar_one_or_none()
    if confirmed is None:
        raise HTTPException(409, stale)

    await record_security_event(db,'admin.totp_enable','allowed',user_id=user.id,device_id=device.device_id)
    return {'configured':True}


@router.post('/step-up/totp')
async def step_up_totp(body:TotpBody,current:tuple=Depends(_require_admin),db:AsyncSession=Depends(get_db)):
    user,device=current
    _validate_grant_scope(body.action,body.target_id)
    if not await allow('admin-step-up',device.device_id,8):raise HTTPException(429,'Too many administrator authentication attempts')
    row=(await db.execute(select(AdminMfa).where(AdminMfa.user_id==user.id,AdminMfa.totp_enabled.is_(True)))).scalar_one_or_none()
    if row is None or not row.totp_secret_encrypted or not _verify_totp(_open(row.totp_secret_encrypted),body.code):
        await record_security_event(db,'admin.step_up_totp','denied',user_id=user.id,device_id=device.device_id)
        await db.commit()
        raise HTTPException(403,'Invalid TOTP code')
    replay_key=f'akfes:admin:totp-used:{user.id}:{body.code}'
    async with _security_store() as client:
        fresh=await client.set(replay_key,'1',ex=90,nx=True)
    if not fresh:
        await record_security_event(db,'admin.step_up_totp','denied',user_id=user.id,device_id=device.device_id)
        await db.commit()
        raise HTTPException(403,'This TOTP code was already used')
    token=await _grant(user,device,body.action,body.target_id);await record_security_event(db,'admin.step_up_totp','allowed',user_id=user.id,device_id=device.device_id,details=f'action={body.action};target={body.target_id}')
    return {'grant_token':token,'expires_in':settings.ADMIN_STEP_UP_SECONDS}


@router.post('/passkeys/register/options')
async def passkey_register_options(current:tuple=Depends(_require_admin)):
    user,device=current;data=await _challenge('create',user,device)
    return {**data,'rp':{'id':settings.ADMIN_WEBAUTHN_RP_ID,'name':'AKFES Admin'},'user':{'id':_b64u(user.id.encode()),'name':user.username,'displayName':user.nickname or user.username}}


@router.post('/passkeys/register')
async def passkey_register(body:PasskeyRegisterBody,current:tuple=Depends(_require_admin),db:AsyncSession=Depends(get_db),x_admin_step_up:str|None=Header(default=None)):
    user,device=current;await _consume_grant(x_admin_step_up,user,device,'admin.passkey_register',user.id);challenge=await _take_challenge(body.challenge_id,'create',user,device);_client_data(body.client_data_json_b64,challenge,'webauthn.create')
    try:
        credential_raw=_unb64u(body.credential_id)
        if len(credential_raw)<16 or len(credential_raw)>1024:raise ValueError()
        public=serialization.load_der_public_key(base64.b64decode(body.public_key_spki_b64,validate=True))
        if not isinstance(public,ec.EllipticCurvePublicKey) or not isinstance(public.curve,ec.SECP256R1):raise ValueError()
    except Exception as exc:raise HTTPException(400,'Only P-256 passkeys are supported') from exc
    db.add(AdminPasskey(credential_id=body.credential_id,user_id=user.id,public_key_spki_b64=body.public_key_spki_b64,name=body.name.strip()))
    await record_security_event(db,'admin.passkey_register','allowed',user_id=user.id,device_id=device.device_id)
    return {'registered':True}


@router.post('/passkeys/auth/options')
async def passkey_auth_options(current:tuple=Depends(_require_admin),db:AsyncSession=Depends(get_db)):
    user,device=current
    if not await allow('admin-passkey-options',device.device_id,12):raise HTTPException(429,'Too many passkey requests')
    keys=(await db.execute(select(AdminPasskey).where(AdminPasskey.user_id==user.id))).scalars().all()
    if not keys:raise HTTPException(400,'No passkeys registered')
    return {**await _challenge('get',user,device),'rp_id':settings.ADMIN_WEBAUTHN_RP_ID,'allow_credentials':[k.credential_id for k in keys]}


@router.post('/step-up/passkey')
async def step_up_passkey(body:PasskeyAssertionBody,current:tuple=Depends(_require_admin),db:AsyncSession=Depends(get_db)):
    user,device=current;_validate_grant_scope(body.action,body.target_id);challenge=await _take_challenge(body.challenge_id,'get',user,device);client_data=_client_data(body.client_data_json_b64,challenge,'webauthn.get')
    key=(await db.execute(select(AdminPasskey).where(AdminPasskey.credential_id==body.credential_id,AdminPasskey.user_id==user.id))).scalar_one_or_none()
    if key is None:raise HTTPException(403,'Unknown passkey')
    auth=_unb64u(body.authenticator_data_b64)
    if len(auth)<37 or auth[:32]!=hashlib.sha256(settings.ADMIN_WEBAUTHN_RP_ID.encode()).digest() or not(auth[32]&1) or not(auth[32]&4):raise HTTPException(403,'Passkey user verification is required')
    count=int.from_bytes(auth[33:37],'big');signed=auth+hashlib.sha256(client_data).digest()
    try:serialization.load_der_public_key(base64.b64decode(key.public_key_spki_b64)).verify(_unb64u(body.signature_b64),signed,ec.ECDSA(hashes.SHA256()))
    except (ValueError,InvalidSignature) as exc:raise HTTPException(403,'Invalid passkey signature') from exc
    if count and key.sign_count and count<=key.sign_count:raise HTTPException(403,'Passkey counter rollback detected')
    key.sign_count=max(key.sign_count,count);key.last_used_at=datetime.now(timezone.utc);token=await _grant(user,device,body.action,body.target_id)
    await record_security_event(db,'admin.step_up_passkey','allowed',user_id=user.id,device_id=device.device_id,details=f'action={body.action};target={body.target_id}')
    return {'grant_token':token,'expires_in':settings.ADMIN_STEP_UP_SECONDS}


def _page_info(total: int, page: int, limit: int) -> dict:
    return {'page': page, 'limit': limit, 'total': total, 'has_more': page * limit < total}


def _admin_timestamp(value: datetime | None) -> str | None:
    # SQLite returns naive values for the same UTC timestamps PostgreSQL marks as aware.
    if value is None:
        return None
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()


@router.get('/overview')
async def admin_overview(
    response: Response, current: tuple = Depends(_require_admin), db: AsyncSession = Depends(get_db),
):
    now = datetime.now(timezone.utc)
    total_users, suspended_users = (await db.execute(
        select(func.count(User.id), func.count(User.disabled_at))
    )).one()
    approved_devices, pending_devices = (await db.execute(select(
        func.count().filter(Device.status == 'approved'),
        func.count().filter(Device.status == 'pending'),
    ).select_from(Device).where(Device.revoked_at.is_(None)))).one()
    audit_events = (await db.execute(select(func.count()).select_from(SecurityAuditEvent).where(
        SecurityAuditEvent.created_at >= now - timedelta(hours=24),
        SecurityAuditEvent.created_at <= now,
    ))).scalar_one()
    response.headers['Cache-Control'] = 'no-store'
    return {
        'total_users': total_users,
        'active_users': total_users - suspended_users,
        'suspended_users': suspended_users,
        'approved_devices': approved_devices,
        'pending_devices': pending_devices,
        'audit_events_24h': audit_events,
        'generated_at': now.isoformat(),
    }


@router.get('/users')
async def list_users(
    response: Response,
    q: str | None = Query(default=None, max_length=64),
    status: Literal['all', 'active', 'suspended', 'unverified', 'pending_devices'] = 'all',
    page: int = Query(default=1, ge=1, le=10000),
    limit: int = Query(default=200, ge=1, le=200),
    current: tuple = Depends(_require_admin),
    db: AsyncSession = Depends(get_db),
):
    criteria = []
    term = (q or '').strip().lower()
    if term:
        criteria.append(or_(
            func.lower(User.username).contains(term, autoescape=True),
            func.lower(User.nickname).contains(term, autoescape=True),
            User.id == term,
        ))
    if status == 'active':
        criteria.append(User.disabled_at.is_(None))
    elif status == 'suspended':
        criteria.append(User.disabled_at.is_not(None))
    elif status == 'unverified':
        criteria.append(or_(User.email_verified_at.is_(None), User.phone_verified_at.is_(None)))
    elif status == 'pending_devices':
        criteria.append(select(Device.device_id).where(
            Device.user_id == User.id, Device.status == 'pending', Device.revoked_at.is_(None),
        ).exists())

    total = (await db.execute(select(func.count()).select_from(User).where(*criteria))).scalar_one()
    users = (await db.execute(select(
        User.id, User.username, User.nickname, User.email_verified_at,
        User.phone_verified_at, User.disabled_at, User.created_at,
    ).where(*criteria).order_by(
        User.created_at.desc(), User.id.desc(),
    ).offset((page - 1) * limit).limit(limit))).all()
    counts = {}
    if users:
        counts = {user_id: (active, pending) for user_id, active, pending in (await db.execute(
            select(Device.user_id, func.count(), func.count().filter(Device.status == 'pending'))
            .where(Device.user_id.in_([user.id for user in users]), Device.revoked_at.is_(None))
            .group_by(Device.user_id)
        )).all()}

    result = []
    for user in users:
        active, pending = counts.get(user.id, (0, 0))
        result.append({
            'user_id': user.id,
            'username': user.username,
            'nickname': user.nickname or user.username,
            'email_verified': user.email_verified_at is not None,
            'phone_verified': user.phone_verified_at is not None,
            'is_admin': _admin(user),
            'active_devices': active,
            'pending_devices': pending,
            'suspended': user.disabled_at is not None,
            'created_at': _admin_timestamp(user.created_at),
        })
    response.headers['Cache-Control'] = 'no-store'
    return {'users': result, **_page_info(total, page, limit)}


@router.get('/users/{user_id}/devices')
async def list_user_devices(
    user_id: str,
    response: Response,
    page: int = Query(default=1, ge=1, le=10000),
    limit: int = Query(default=50, ge=1, le=100),
    current: tuple = Depends(_require_admin),
    db: AsyncSession = Depends(get_db),
):
    if (await db.execute(select(User.id).where(User.id == user_id))).scalar_one_or_none() is None:
        raise HTTPException(404, 'User not found')

    device_filter = Device.user_id == user_id
    total = (await db.execute(select(func.count()).select_from(Device).where(device_filter))).scalar_one()
    devices = (await db.execute(select(
        Device.device_id, Device.device_name, Device.status, Device.created_at,
        Device.approved_at, Device.last_seen, Device.revoked_at,
    ).where(device_filter).order_by(
        case((Device.revoked_at.is_not(None), 1), else_=0),
        Device.created_at.desc(), Device.device_id.desc(),
    ).offset((page - 1) * limit).limit(limit))).all()
    response.headers['Cache-Control'] = 'no-store'
    return {'devices': [{
        'device_id': device.device_id,
        'device_name': device.device_name,
        'status': 'revoked' if device.revoked_at is not None else device.status,
        'created_at': _admin_timestamp(device.created_at),
        'approved_at': _admin_timestamp(device.approved_at),
        'last_seen': _admin_timestamp(device.last_seen),
        'revoked_at': _admin_timestamp(device.revoked_at),
    } for device in devices], **_page_info(total, page, limit)}


@router.get('/audit')
async def admin_audit(
    response: Response,
    q: str | None = Query(default=None, max_length=128),
    result: Literal['all', 'allowed', 'denied'] = 'all',
    page: int = Query(default=1, ge=1, le=10000),
    limit: int = Query(default=300, ge=1, le=300),
    current: tuple = Depends(_require_admin),
    db: AsyncSession = Depends(get_db),
):
    criteria = []
    term = (q or '').strip().lower()
    if term:
        criteria.append(or_(*(
            func.lower(column).contains(term, autoescape=True)
            for column in (
                SecurityAuditEvent.action, SecurityAuditEvent.user_id, SecurityAuditEvent.device_id,
                SecurityAuditEvent.target_device_id, SecurityAuditEvent.details, User.username,
            )
        ), SecurityAuditEvent.event_id == term))
    if result != 'all':
        criteria.append(SecurityAuditEvent.result == result)
    actor_join = SecurityAuditEvent.user_id == User.id
    total = (await db.execute(select(func.count()).select_from(SecurityAuditEvent)
        .outerjoin(User, actor_join).where(*criteria))).scalar_one()
    events = (await db.execute(select(SecurityAuditEvent, User.username)
        .outerjoin(User, actor_join).where(*criteria)
        .order_by(SecurityAuditEvent.created_at.desc(), SecurityAuditEvent.event_id.desc())
        .offset((page - 1) * limit).limit(limit))).all()
    response.headers['Cache-Control'] = 'no-store'
    return {'events': [{
        'event_id': event.event_id,
        'user_id': event.user_id,
        'username': username,
        'device_id': event.device_id,
        'action': event.action,
        'result': event.result,
        'target_device_id': event.target_device_id,
        'details': event.details,
        'created_at': _admin_timestamp(event.created_at),
    } for event, username in events], **_page_info(total, page, limit)}


async def _require_manageable_user(db: AsyncSession, user_id: str) -> None:
    target = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    if target is None:
        raise HTTPException(404, 'User not found')
    if _admin(target):
        raise HTTPException(400, 'Administrator accounts must be changed through protected server configuration')


async def _audit_user_action(
    db: AsyncSession, actor: tuple[User, Device], action: str, target: str, summary: str,
    reason: str | None, target_device_id: str | None = None,
) -> None:
    admin, device = actor
    details = f'target_user={target};{summary}'
    if reason:
        details += f';reason={reason}'
    await record_security_event(
        db, action, 'allowed', user_id=admin.id, device_id=device.device_id,
        target_device_id=target_device_id, details=details,
    )
    await db.commit()


async def _notify_revoked_devices(user_id: str, device_ids: list[str], event_type: str, reason: str) -> None:
    for device_id in device_ids:
        try:
            await event_bus.publish_to_user(user_id, {'type': event_type, 'device_id': device_id, 'reason': reason})
        except Exception:
            # Sessions have already been invalidated in the database. Live sockets also revalidate.
            log.warning('Unable to notify a revoked session of an administrator action', exc_info=True)


@router.post('/users/{user_id}/suspension')
async def set_suspension(
    user_id: str, body: SuspendBody, current: tuple = Depends(_require_admin),
    db: AsyncSession = Depends(get_db), x_admin_step_up: str | None = Header(default=None),
):
    action = 'admin.user_suspend' if body.suspended else 'admin.user_reactivate'
    await _consume_grant(x_admin_step_up, *current, action, user_id)
    await _require_manageable_user(db, user_id)
    previous_state = User.disabled_at.is_(None) if body.suspended else User.disabled_at.is_not(None)
    updated_user = (await db.execute(
        update(User).where(User.id == user_id, previous_state)
        .values(disabled_at=datetime.now(timezone.utc) if body.suspended else None)
        .returning(User.id)
    )).scalar_one_or_none()
    changed = updated_user is not None
    revoked_sessions: list[str] = []
    if changed and body.suspended:
        revoked_sessions = list((await db.execute(
            update(Device).where(Device.user_id == user_id, Device.revoked_at.is_(None))
            .values(session_version=Device.session_version + 1)
            .returning(Device.device_id)
        )).scalars())
    await _audit_user_action(db, current, action, user_id, f'changed={str(changed).lower()}', body.reason)
    await _notify_revoked_devices(user_id, revoked_sessions, 'session_revoked', 'account_suspended')
    return {'user_id': user_id, 'suspended': body.suspended, 'changed': changed}


async def _revoke_managed_devices(
    db: AsyncSession, user_id: str, actor: tuple[User, Device], grant: str | None,
    body: ActionReason | None, device_id: str | None = None,
) -> dict:
    action = 'admin.user_revoke_device' if device_id else 'admin.user_revoke_devices'
    await _consume_grant(grant, *actor, action, device_id or user_id)
    await _require_manageable_user(db, user_id)
    criteria = [Device.user_id == user_id, Device.revoked_at.is_(None)]
    if device_id:
        owned_device = (await db.execute(
            select(Device.device_id).where(Device.device_id == device_id, Device.user_id == user_id)
        )).scalar_one_or_none()
        if owned_device is None:
            raise HTTPException(404, 'Device not found')
        criteria.append(Device.device_id == device_id)
    revoked = list((await db.execute(
        update(Device).where(*criteria)
        .values(
            status='revoked', revoked_at=datetime.now(timezone.utc), session_version=Device.session_version + 1,
            pending_identity_public_key=None, pending_device_public_key=None, pending_device_key_signature=None,
        ).returning(Device.device_id)
    )).scalars())
    if revoked:
        await db.execute(delete(PushRegistration).where(PushRegistration.device_id.in_(revoked)))
    await _audit_user_action(db, actor, action, user_id, f'count={len(revoked)}', body.reason if body else None, device_id)
    await _notify_revoked_devices(user_id, revoked, 'device_revoked', 'admin_revoked')
    return {'revoked_count': len(revoked)}


@router.post('/users/{user_id}/revoke-devices')
async def revoke_user_devices(
    user_id: str, body: ActionReason | None = None, current: tuple = Depends(_require_admin),
    db: AsyncSession = Depends(get_db), x_admin_step_up: str | None = Header(default=None),
):
    return await _revoke_managed_devices(db, user_id, current, x_admin_step_up, body)


@router.post('/users/{user_id}/devices/{device_id}/revoke')
async def revoke_user_device(
    user_id: str, device_id: str, body: ActionReason | None = None, current: tuple = Depends(_require_admin),
    db: AsyncSession = Depends(get_db), x_admin_step_up: str | None = Header(default=None),
):
    return await _revoke_managed_devices(db, user_id, current, x_admin_step_up, body, device_id)
