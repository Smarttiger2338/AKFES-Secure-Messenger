from __future__ import annotations
import base64,hashlib,hmac,json,secrets,time,uuid
from datetime import datetime,timedelta,timezone
from fastapi import APIRouter,Depends,Header,HTTPException,Response
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap, aes_key_unwrap, aes_key_wrap
from sqlalchemy import select,update
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.audit import record_security_event, safe_security_log
from app.core.config import settings
from app.core.redis_client import make_redis_client
from app.core.database import get_db
from app.core.security import get_current_user, get_current_user_allow_pending, verify_password_async
from app.core import device_approval
from app.core.high_risk import DEVICE_POLICY_GRANTS, arduino_grant_lookup_id, device_policy_grant_id, require_arduino_grant
from app.core.rate_limit import allow_arduino_challenge
from app.models import schemas
from app.models.device import Device
from app.models.security import ArduinoGrant
router=APIRouter(); TTL_SECONDS=90; PIN_SETUP_TTL_SECONDS=600

def _secret(device_id:str)->bytes:
    return hmac.new(settings.ARDUINO_MASTER_SECRET.encode(),('akfes-arduino-device-v1:'+device_id).encode(),hashlib.sha256).digest()
def _pin_key(device_id:str,pin:str)->bytes:
    return hmac.new(_secret(device_id),('akfes-pin-v1:'+pin).encode('ascii'),hashlib.sha256).digest()
PIN_WRAP_PREFIX = 'kw2:'


def _wrapping_key(device_id: str, version: str) -> bytes:
    context = f'akfes-pin-wrap-{version}:{device_id}'.encode()
    return hmac.digest(settings.ARDUINO_MASTER_SECRET.encode(), context, 'sha256')


def _wrap_pin_key(device_id: str, key: bytes) -> str:
    if len(key) != 32:
        raise ValueError('Invalid keypad verifier length')
    wrapped = aes_key_wrap(_wrapping_key(device_id, 'v2'), key)
    return PIN_WRAP_PREFIX + base64.b64encode(wrapped).decode('ascii')


def _unwrap_pin_key(device_id: str, wrapped: str) -> bytes:
    if wrapped.startswith(PIN_WRAP_PREFIX):
        encoded = wrapped[len(PIN_WRAP_PREFIX):]
        raw = base64.b64decode(encoded, validate=True)
        if len(raw) != 40 or base64.b64encode(raw).decode('ascii') != encoded:
            raise ValueError('Invalid wrapped PIN key')
        try:
            return aes_key_unwrap(_wrapping_key(device_id, 'v2'), raw)
        except InvalidUnwrap as exc:
            raise ValueError('Invalid wrapped PIN key') from exc
    if len(wrapped) != 64:
        raise ValueError('Invalid wrapped PIN key')
    raw = bytes.fromhex(wrapped)
    return bytes(a ^ b for a, b in zip(raw, _wrapping_key(device_id, 'v1'), strict=True))
def _state_key(kind: str, token: str, device: Device) -> str:
    # A token refresh keeps this version. Logout, revocation and identity
    # changes rotate it. Old records expire under their original keys.
    return f'akfes:arduino:v2:{kind}:{device.device_id}:{device.session_version}:{token}'
def _redis_client(): return make_redis_client(socket_connect_timeout=1,socket_timeout=2)
def _enabled():
    if not settings.ARDUINO_VERIFIER_ENABLED:
        raise HTTPException(503, 'Physical authentication verifier is not enabled on this node')


def _validate_action(action: str):
    # Older deployment configs predate account-level login policy. The legacy
    # global bootstrap/revocation actions must never be re-enabled via env.
    if action in {'device.login', 'device.approval_policy', 'device.approve'}:
        return
    if action not in {'secret.gate_register', 'arduino.connect', 'arduino.pin_setup'} or action not in settings.ARDUINO_ACTIONS:
        raise HTTPException(400, 'Unsupported physical-authentication action')


def _no_store(response: Response):
    response.headers['Cache-Control'] = 'no-store'
    response.headers['Pragma'] = 'no-cache'


async def _issue(kind, device, fields, ttl, token=None):
    token = token or str(uuid.uuid4())
    record = json.dumps(fields, separators=(',', ':'))
    client = _redis_client()
    try:
        stored = await client.set(_state_key(kind, token, device), record, ex=ttl, nx=True)
    except Exception as exc:
        raise HTTPException(503, 'Physical authentication state unavailable') from exc
    finally:
        await client.aclose()
    if not stored:
        raise HTTPException(503, 'Could not allocate physical authentication state')
    return token


async def _take(kind, token, device):
    client = _redis_client()
    try:
        record = await client.getdel(_state_key(kind, token, device))
    except Exception as exc:
        raise HTTPException(503, 'Physical authentication state unavailable') from exc
    finally:
        await client.aclose()
    if record is None:
        raise HTTPException(400, 'Unknown, expired, or already used request')
    try:
        fields = json.loads(record)
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, 'Invalid physical authentication state') from exc
    if not isinstance(fields, dict):
        raise HTTPException(400, 'Invalid physical authentication state')
    return fields


def _boards(user_id):
    return select(Device).where(Device.user_id == user_id, Device.arduino_pin_key_wrapped.is_not(None))


def _active_boards(user_id):
    return _boards(user_id).where(Device.status == 'approved', Device.revoked_at.is_(None))


async def _enrollment_mode(db, user_id):
    if await db.scalar(select(_active_boards(user_id).exists())):
        return 'configured'
    if await db.scalar(select(_boards(user_id).exists())):
        return 'rebind'
    return 'first'


async def _lock_actor(db, current, status='approved'):
    user, device = current
    version = device.session_version
    await device_approval.lock_account(db, user)
    actor = await db.scalar(select(Device).where(Device.user_id == user.id, Device.device_id == device.device_id,
        Device.status == status, Device.revoked_at.is_(None), Device.session_version == version
    ).with_for_update().execution_options(populate_existing=True))
    if actor is None:
        raise HTTPException(403, 'An active signed-in device is required')
    return user, actor


@router.get('/enrollment-status', response_model=schemas.ArduinoEnrollmentStatus)
async def enrollment_status(response: Response, current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    _enabled()
    _no_store(response)
    return schemas.ArduinoEnrollmentStatus(mode=await _enrollment_mode(db, current[0].id))


@router.post('/first-enrollment/challenge', response_model=schemas.DeviceChallengeResponse)
async def first_enrollment_challenge(response: Response, current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    _enabled()
    user, device = current
    if not await allow_arduino_challenge('enroll:' + user.id):
        raise HTTPException(429, 'Too many enrollment requests')
    if await _enrollment_mode(db, user.id) != 'first':
        raise HTTPException(409, 'An existing board is required for this account')
    nonce = 'arduino-first-enrollment-v1:' + secrets.token_urlsafe(32)
    challenge = await _issue('first-proof', device, {'nonce': nonce}, TTL_SECONDS)
    _no_store(response)
    return schemas.DeviceChallengeResponse(challenge_id=challenge, nonce=nonce, expires_at=str(int(time.time()) + TTL_SECONDS))


@router.post('/first-enrollment/start', response_model=schemas.ArduinoPinProvisioningResponse)
async def start_first_enrollment(body: schemas.ArduinoFirstEnrollmentRequest, response: Response,
                                 current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    _enabled()
    user, device = current
    record = await _take('first-proof', body.challenge_id, device)
    nonce = record.get('nonce')
    if not isinstance(nonce, str) or not nonce.startswith('arduino-first-enrollment-v1:'):
        raise HTTPException(403, 'Invalid enrollment proof')
    transcript = f'AKFES-DEVICE-POP-v1|{body.challenge_id}|{user.username.lower()}|{device.device_id}|{nonce}'.encode()
    identity, password_hash = device.identity_public_key, user.password_hash
    try:
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(identity, validate=True))
        key.verify(base64.b64decode(body.device_proof_b64, validate=True), transcript)
    except (InvalidSignature, ValueError) as exc:
        raise HTTPException(403, 'Enrollment verification failed') from exc
    if not await verify_password_async(body.password, password_hash):
        raise HTTPException(403, 'Enrollment verification failed')
    user, device = await _lock_actor(db, current)
    if user.password_hash != password_hash or device.identity_public_key != identity:
        raise HTTPException(403, 'Account credentials changed; restart enrollment')
    if await _enrollment_mode(db, user.id) != 'first':
        raise HTTPException(409, 'An existing board is required for this account')
    return await _provisioning_response(db, user, device, response, {'mode': 'first'})


async def _provisioning_response(db, user, device, response, record):
    setup_id = await _issue('pin-setup-v3', device, record, PIN_SETUP_TTL_SECONDS)
    _no_store(response)
    await record_security_event(db, 'arduino.pin_setup_start', 'allowed', user_id=user.id, device_id=device.device_id)
    return schemas.ArduinoPinProvisioningResponse(device_id=device.device_id, device_secret_hex=_secret(device.device_id).hex(), setup_id=setup_id)


@router.post('/bootstrap-provisioning', response_model=schemas.ArduinoBootstrapProvisioningResponse, deprecated=True)
async def bootstrap_provisioning(body: schemas.ArduinoBootstrapProvisioningRequest, response: Response,
                                 current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    # Never issue firmware keys to clients using the old session-only startup flow.
    raise HTTPException(403, 'Use first board enrollment or authenticated keypad change')


async def _validate_setup_source(db, user, record):
    mode = record.get('mode')
    account_mode = await _enrollment_mode(db, user.id)
    if (mode, account_mode) not in {('change', 'configured'), ('rebind', 'rebind')}:
        raise HTTPException(409, 'Registered boards changed; start a new setup')
    boards = _active_boards(user.id) if mode == 'change' else _boards(user.id).where(Device.revoked_at.is_not(None))
    board = await db.scalar(boards.where(Device.device_id == record.get('source')).with_for_update().execution_options(populate_existing=True))
    if board is None or board.arduino_pin_key_wrapped != record.get('verifier'):
        raise HTTPException(409, 'Registered board changed; start a new setup')
    return board


@router.post('/rebind', response_model=schemas.ArduinoPinCommitResponse)
async def rebind_board(current: tuple = Depends(require_arduino_grant('arduino.pin_setup')),
                       db: AsyncSession = Depends(get_db), x_arduino_grant: str = Header()):
    _enabled()
    user, device = await _lock_actor(db, current)
    record = await _take('pin-grant', x_arduino_grant, device)
    if record.get('mode') != 'rebind':
        raise HTTPException(409, 'Original board recovery is not required')
    board = await _validate_setup_source(db, user, record)
    key = _unwrap_pin_key(board.device_id, board.arduino_pin_key_wrapped)
    device.arduino_pin_key_wrapped = _wrap_pin_key(device.device_id, key)
    board.arduino_pin_key_wrapped = None
    await record_security_event(db, 'arduino.rebind', 'allowed', user_id=user.id, device_id=device.device_id,
                                target_device_id=board.device_id)
    return schemas.ArduinoPinCommitResponse(status='configured', device_id=device.device_id)


@router.post('/pin-provisioning/start',response_model=schemas.ArduinoPinProvisioningResponse)
async def start_pin_provisioning(body: schemas.ArduinoPinProvisioningRequest, response: Response,
                                current: tuple = Depends(require_arduino_grant('arduino.pin_setup')),
                                db: AsyncSession = Depends(get_db), x_arduino_grant: str = Header()):
    _enabled()
    user, device = await _lock_actor(db, current)
    record = await _take('pin-grant', x_arduino_grant, device)
    if record.get('mode') != 'change':
        raise HTTPException(409, 'Reconnect the original board first')
    await _validate_setup_source(db, user, record)
    record['target_verifier'] = device.arduino_pin_key_wrapped
    if body.pin:
        record['pin_key_wrapped'] = _wrap_pin_key(device.device_id, _pin_key(device.device_id, body.pin))
    return await _provisioning_response(db, user, device, response, record)


@router.post('/pin-provisioning/commit',response_model=schemas.ArduinoPinCommitResponse)
async def commit_pin_provisioning(body: schemas.ArduinoPinCommitRequest, current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    _enabled()
    user, device = current
    record = await _take('pin-setup-v3', body.setup_id, device)
    mode = record.get('mode')
    if mode not in {'first', 'change'}:
        raise HTTPException(403, 'Unsupported keypad enrollment request')
    user, device = await _lock_actor(db, current)
    if mode == 'first':
        if await _enrollment_mode(db, user.id) != 'first':
            raise HTTPException(409, 'An existing board is required for this account')
    else:
        await _validate_setup_source(db, user, record)
        if device.arduino_pin_key_wrapped != record.get('target_verifier'):
            raise HTTPException(409, 'Target board changed; start a new setup')
    try:
        pin_key = bytes.fromhex(body.pin_key_hex) if body.pin_key_hex else _unwrap_pin_key(device.device_id, record.get('pin_key_wrapped', ''))
        device.arduino_pin_key_wrapped = _wrap_pin_key(device.device_id, pin_key)
    except ValueError as exc:
        raise HTTPException(400, 'Physical keypad PIN key is required') from exc
    await record_security_event(db, 'arduino.pin_setup_commit', 'allowed', user_id=user.id, device_id=device.device_id)
    return schemas.ArduinoPinCommitResponse(status='configured', device_id=device.device_id)


def _check_challenge_actor(user, device, action):
    if action == 'device.login':
        if not user.arduino_device_approval or device.status != 'pending' or device.revoked_at is not None:
            raise HTTPException(403, 'Device is not awaiting hardware login approval')
    elif device.status != 'approved' or device.revoked_at is not None:
        raise HTTPException(403, 'An approved device is required for this action')


def _binding(device):
    fields = (device.identity_public_key, device.device_public_key or '', device.device_key_signature or '')
    return hashlib.sha256('|'.join(fields).encode()).hexdigest()


@router.post('/challenge', response_model=schemas.ArduinoChallengeResponse)
async def create_challenge(body: schemas.ArduinoChallengeRequest, current: tuple = Depends(get_current_user_allow_pending), db: AsyncSession = Depends(get_db)):
    _enabled()
    _validate_action(body.action)
    user, device = current
    _check_challenge_actor(user, device, body.action)
    if not await allow_arduino_challenge(device.device_id):
        raise HTTPException(429, 'Too many physical authentication challenges')
    mode = await _enrollment_mode(db, user.id)
    if mode != 'configured' and not (mode == 'rebind' and body.action == 'arduino.pin_setup'):
        raise HTTPException(409, 'A registered board is required for this action')
    nonce = secrets.token_hex(32)
    cid = await _issue('challenge', device, {'device_id': device.device_id, 'nonce': nonce, 'action': body.action,
                                            'binding': _binding(device)}, TTL_SECONDS)
    return schemas.ArduinoChallengeResponse(challenge_id=cid, nonce=nonce, expires_at=str(int(time.time())+TTL_SECONDS),
                                           action=body.action, pin_required=True)


@router.post('/verify', response_model=schemas.ArduinoVerifyResponse)
async def verify_challenge(body: schemas.ArduinoVerifyRequest, current: tuple = Depends(get_current_user_allow_pending), db: AsyncSession = Depends(get_db)):
    _enabled()
    _validate_action(body.action)
    user, device = current
    _check_challenge_actor(user, device, body.action)
    version = device.session_version
    record = await _take('challenge', body.challenge_id, device)
    user, device = await _lock_actor(db, current, 'pending' if body.action == 'device.login' else 'approved')
    _check_challenge_actor(user, device, body.action)
    if record.get('device_id') != device.device_id or record.get('action') != body.action:
        raise HTTPException(400, 'Challenge mismatch')
    if body.action == 'device.login' and record.get('binding') != _binding(device):
        raise HTTPException(403, 'Device credentials changed; sign in again')
    nonce = record.get('nonce')
    if not isinstance(nonce, str) or len(nonce) != 64:
        raise HTTPException(400, 'Invalid challenge state')
    rebind = body.action == 'arduino.pin_setup' and await _enrollment_mode(db, user.id) == 'rebind'
    boards = _boards(user.id).where(Device.revoked_at.is_not(None)) if rebind else _active_boards(user.id)
    configured = (await db.scalars(boards.order_by(Device.device_id).with_for_update().execution_options(populate_existing=True))).all()
    matched = None
    try:
        for candidate in configured:
            key = _unwrap_pin_key(candidate.device_id, candidate.arduino_pin_key_wrapped)
            proof = hmac.digest(key, nonce.encode('ascii'), 'sha256').hex()
            if hmac.compare_digest(proof, body.response_hex.lower()):
                matched = candidate, key
                break
    except ValueError as exc:
        raise HTTPException(status_code=503,detail='Physical authentication key state is invalid') from exc
    if matched is None:
        safe_security_log('arduino.verify','denied',user_id=user.id,device_id=device.device_id,details={'action':body.action})
        raise HTTPException(status_code=403,detail='Arduino authentication failed')
    board, key = matched
    if not rebind and not board.arduino_pin_key_wrapped.startswith(PIN_WRAP_PREFIX):
        # Concurrent verifications may produce the same upgrade. A changed PIN wins.
        upgraded = _wrap_pin_key(board.device_id, key)
        result = await db.execute(update(Device).where(
            Device.device_id == board.device_id,
            Device.status == board.status, Device.revoked_at.is_(None),
            Device.arduino_pin_key_wrapped.in_([board.arduino_pin_key_wrapped, upgraded]),
        ).values(arduino_pin_key_wrapped=upgraded))
        if result.rowcount != 1:
            raise HTTPException(status_code=409, detail='Physical authentication changed; retry')
    grant_id=str(uuid.uuid4())
    if body.action == 'device.login':
        await device_approval.activate_login_device(db, device, expected_version=version, actor_id=None)
        return schemas.ArduinoVerifyResponse(verified=True, challenge_id=body.challenge_id, grant_id=grant_id,
                                             action=body.action, message='Approved. Sign in again on this device.')
    if body.action=='arduino.connect':
        await record_security_event(db,'arduino.connect','allowed',user_id=user.id,device_id=device.device_id)
        return schemas.ArduinoVerifyResponse(verified=True,challenge_id=body.challenge_id,grant_id=grant_id,action=body.action,message='Arduino connection verified')
    if body.action == 'arduino.pin_setup':
        await _issue('pin-grant', device, {
            'mode': 'rebind' if rebind else 'change',
            'source': board.device_id, 'verifier': board.arduino_pin_key_wrapped,
        }, 60, grant_id)
    lookup = (device_policy_grant_id(grant_id, device.session_version, board.device_id, board.arduino_pin_key_wrapped)
              if body.action in DEVICE_POLICY_GRANTS else arduino_grant_lookup_id(grant_id, device.session_version))
    db.add(ArduinoGrant(grant_id=lookup,challenge_id=body.challenge_id,user_id=user.id,device_id=device.device_id,action=body.action,expires_at=datetime.now(timezone.utc)+timedelta(seconds=60)))
    await record_security_event(db,'arduino.grant','allowed',user_id=user.id,device_id=device.device_id,details=body.action)
    return schemas.ArduinoVerifyResponse(verified=True,challenge_id=body.challenge_id,grant_id=grant_id,action=body.action,message='One-time physical-authentication grant issued')
