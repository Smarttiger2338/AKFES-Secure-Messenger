from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import base64
import secrets
import uuid

import pytest
import pytest_asyncio
from fastapi import HTTPException, Response
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from app.core.database import Base
from app.core.high_risk import arduino_grant_lookup_id, require_arduino_grant
from app.core.security import resolve_session_token, hash_password
from app.models import schemas
from app.models.device import Device
from app.models.security import ArduinoGrant
from app.models.user import User
from app.routers import arduino, auth


def test_pin_verifier_rejects_wrong_device_and_modified_ciphertext():
    board = str(uuid.uuid4())
    key = secrets.token_bytes(32)
    wrapped = arduino._wrap_pin_key(board, key)
    assert len(wrapped) <= 64
    assert arduino._unwrap_pin_key(board, wrapped) == key
    with pytest.raises(ValueError):
        arduino._unwrap_pin_key(str(uuid.uuid4()), wrapped)
    raw = bytearray(base64.b64decode(wrapped.removeprefix('kw2:')))
    raw[-1] ^= 1
    for invalid in ('kw2:' + base64.b64encode(raw).decode(), wrapped[:-1], 'kw2:' + '!' * 56):
        with pytest.raises(ValueError):
            arduino._unwrap_pin_key(board, invalid)


@pytest.mark.asyncio
async def test_per_device_legacy_verifier_upgrades_only_after_valid_proof(device_session):
    db, current, key, _ = device_session
    _, board = current
    mask = hmac.digest(settings.ARDUINO_MASTER_SECRET.encode(),
                       ('akfes-pin-wrap-v1:' + board.device_id).encode(), 'sha256')
    legacy = bytes(a ^ b for a, b in zip(mask, key, strict=True)).hex()
    board.arduino_pin_key_wrapped = legacy
    await db.commit()
    action = 'arduino.connect'
    for valid in (False, True):
        challenge = await arduino.create_challenge(schemas.ArduinoChallengeRequest(action=action), current, db)
        proof = hmac.digest(key, challenge.nonce.encode(), 'sha256').hex() if valid else '00' * 32
        request = schemas.ArduinoVerifyRequest(challenge_id=challenge.challenge_id, action=action, response_hex=proof)
        if valid:
            assert (await arduino.verify_challenge(request, current, db)).verified
        else:
            with pytest.raises(HTTPException) as denied:
                await arduino.verify_challenge(request, current, db)
            assert denied.value.status_code == 403
        await db.refresh(board)
        assert board.arduino_pin_key_wrapped == (arduino._wrap_pin_key(board.device_id, key) if valid else legacy)


@pytest.mark.asyncio
async def test_approved_device_bootstrap_cannot_return_its_board_key(device_session):
    db, current, _, _ = device_session
    _, board = current
    correct_pin = '123456'
    verifier = arduino._wrap_pin_key(board.device_id, arduino._pin_key(board.device_id, correct_pin))
    board.arduino_pin_key_wrapped = verifier
    for pin in (None, '321654', correct_pin):
        with pytest.raises(HTTPException) as rejected:
            await arduino.bootstrap_provisioning(schemas.ArduinoBootstrapProvisioningRequest(pin=pin),
                                                 Response(), current, db)
        assert rejected.value.status_code == 403
        assert board.arduino_pin_key_wrapped == verifier


@pytest.mark.asyncio
@pytest.mark.parametrize('action', ['device.bootstrap', 'device.revoke', 'device.revoke_all'])
async def test_obsolete_arduino_actions_are_closed(device_session, monkeypatch, action):
    db, current, _, _ = device_session
    monkeypatch.setattr(settings, 'ARDUINO_ACTIONS', [action])
    with pytest.raises(HTTPException) as issue:
        await arduino.create_challenge(schemas.ArduinoChallengeRequest(action=action), current, db)
    with pytest.raises(HTTPException) as verify:
        await arduino.verify_challenge(schemas.ArduinoVerifyRequest(
            challenge_id=str(uuid.uuid4()), action=action, response_hex='00' * 32), current, db)
    assert issue.value.status_code == verify.value.status_code == 400


@pytest_asyncio.fixture
async def device_session(monkeypatch):
    class Tickets:
        def __init__(self):
            self.records = {}

        async def set(self, key, value, *, ex, nx):
            assert nx and ex > 0 and key not in self.records
            self.records[key] = value
            return True

        async def getdel(self, key):
            return self.records.pop(key, None)

        async def aclose(self):
            pass

    async def allow(_):
        return True

    tickets = Tickets()
    monkeypatch.setattr(arduino, '_redis_client', lambda: tickets)
    monkeypatch.setattr(arduino, 'allow_arduino_challenge', allow)
    monkeypatch.setattr(settings, 'ARDUINO_VERIFIER_ENABLED', True)
    monkeypatch.setattr(settings, 'ARDUINO_MASTER_SECRET', secrets.token_hex(32))
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            user = User(id=str(uuid.uuid4()), username='arduino_session', password_hash='unused')
            device = Device(device_id=str(uuid.uuid4()), user_id=user.id, identity_public_key='unused',
                            device_name='test', status='approved', session_version=1)
            board_key = secrets.token_bytes(32)
            device.arduino_pin_key_wrapped = arduino._wrap_pin_key(device.device_id, board_key)
            db.add_all([user, device])
            await db.commit()
            yield db, (user, device), board_key, tickets
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_hardware_challenge_and_grant_follow_session_version(device_session):
    db, current, board_key, _ = device_session
    user, device = current
    action = 'secret.gate_register'
    consume = require_arduino_grant(action)

    async def pending():
        challenge = await arduino.create_challenge(schemas.ArduinoChallengeRequest(action=action), current, db)
        proof = hmac.new(board_key, challenge.nonce.encode('ascii'), hashlib.sha256).hexdigest()
        return schemas.ArduinoVerifyRequest(challenge_id=challenge.challenge_id, action=action, response_hex=proof)

    challenge = await pending()
    refresh = await auth.refresh_session(current, db)
    refreshed = await resolve_session_token(refresh.session_token, db)
    verified = await arduino.verify_challenge(challenge, refreshed, db)
    assert str(uuid.UUID(verified.grant_id)) == verified.grant_id  # Existing clients receive a UUID.
    with pytest.raises(HTTPException) as wrong_action:
        await require_arduino_grant('device.approve')(refreshed, db, verified.grant_id)
    assert wrong_action.value.status_code == 403
    assert await consume(refreshed, db, verified.grant_id) == refreshed
    with pytest.raises(HTTPException) as reused:
        await consume(refreshed, db, verified.grant_id)
    assert reused.value.status_code == 403

    challenge = await pending()
    grant = await arduino.verify_challenge(await pending(), current, db)
    legacy_id = str(uuid.uuid4())
    db.add(ArduinoGrant(grant_id=legacy_id, challenge_id=str(uuid.uuid4()), user_id=user.id,
                        device_id=device.device_id, action=action,
                        expires_at=datetime.now(timezone.utc) + timedelta(seconds=60)))
    device.session_version += 1
    await db.commit()
    with pytest.raises(HTTPException) as changed:
        await arduino.verify_challenge(challenge, current, db)
    assert changed.value.status_code == 400
    for token in (grant.grant_id, legacy_id):
        with pytest.raises(HTTPException) as denied:
            await consume(current, db, token)
        assert denied.value.status_code == 403


async def _physical_request(db, current, key, action):
    challenge = await arduino.create_challenge(schemas.ArduinoChallengeRequest(action=action), current, db)
    return schemas.ArduinoVerifyRequest(challenge_id=challenge.challenge_id, action=action,
        response_hex=hmac.digest(key, challenge.nonce.encode(), 'sha256').hex())


async def _grant(db, current, key, action='arduino.pin_setup'):
    request = await _physical_request(db, current, key, action)
    result = await arduino.verify_challenge(request, current, db)
    await require_arduino_grant(action)(current, db, result.grant_id)
    return result.grant_id


@pytest.mark.asyncio
async def test_pin_change_follows_session_version(device_session):
    db, current, key, tickets = device_session
    _, device = current

    async def setup(key):
        grant = await _grant(db, current, key)
        result = await arduino.start_pin_provisioning(schemas.ArduinoPinProvisioningRequest(), Response(), current, db, grant)
        return schemas.ArduinoPinCommitRequest(setup_id=result.setup_id, pin_key_hex=secrets.token_hex(32))

    same = await setup(key)
    assert (await arduino.commit_pin_provisioning(same, current, db)).status == 'configured'
    old = await setup(bytes.fromhex(same.pin_key_hex))
    previous_id = str(uuid.uuid4())
    tickets.records['akfes:arduino:pin-setup:' + previous_id] = next(iter(tickets.records.values()))
    device.session_version += 1
    await db.commit()
    for request in (old, old.model_copy(update={'setup_id': previous_id})):
        with pytest.raises(HTTPException) as denied:
            await arduino.commit_pin_provisioning(request, current, db)
        assert denied.value.status_code == 400


async def _proof(db, current, signing_key, password):
    response = Response()
    challenge = await arduino.first_enrollment_challenge(response, current, db)
    assert response.headers['Cache-Control'] == 'no-store'
    transcript = f'AKFES-DEVICE-POP-v1|{challenge.challenge_id}|{current[0].username}|{current[1].device_id}|{challenge.nonce}'.encode()
    return schemas.ArduinoFirstEnrollmentRequest(challenge_id=challenge.challenge_id, password=password,
        device_proof_b64=base64.b64encode(signing_key.sign(transcript)).decode())


@pytest.mark.asyncio
async def test_first_board_requires_session_password_and_device_proof_and_cannot_overwrite(device_session):
    db, current, _, _ = device_session
    user, device = current
    first = Ed25519PrivateKey.generate()
    second = Ed25519PrivateKey.generate()
    password = secrets.token_hex(16)
    user.password_hash = hash_password(password)
    device.identity_public_key = base64.b64encode(first.public_key().public_bytes_raw()).decode()
    device.arduino_pin_key_wrapped = None
    other = Device(device_id=str(uuid.uuid4()), user_id=user.id, identity_public_key=base64.b64encode(second.public_key().public_bytes_raw()).decode(),
                   device_name='other', status='approved', session_version=1)
    db.add(other)
    await db.commit()
    assert (await arduino.enrollment_status(Response(), current, db)).mode == 'first'
    for key, credential in [(second, password), (first, 'incorrect-password')]:
        request = await _proof(db, current, key, credential)
        with pytest.raises(HTTPException) as rejected:
            await arduino.start_first_enrollment(request, Response(), current, db)
        assert rejected.value.status_code == 403
        with pytest.raises(HTTPException) as replay:
            await arduino.start_first_enrollment(request, Response(), current, db)
        assert replay.value.status_code == 400
    request = await _proof(db, current, first, password)
    competing = await _proof(db, (user, other), second, password)
    response = Response()
    with pytest.raises(HTTPException) as crossed:
        await arduino.start_first_enrollment(request, response, (user, other), db)
    assert crossed.value.status_code == 400
    setup = await arduino.start_first_enrollment(request, response, current, db)
    old = await arduino.start_first_enrollment(competing, Response(), (user, other), db)
    assert response.headers['Cache-Control'] == 'no-store' and setup.device_id == device.device_id
    commit = schemas.ArduinoPinCommitRequest(setup_id=setup.setup_id,pin_key_hex=secrets.token_hex(32))
    with pytest.raises(HTTPException) as wrong:
        await arduino.commit_pin_provisioning(commit, (user, other), db)
    assert wrong.value.status_code == 400
    assert (await arduino.commit_pin_provisioning(commit, current, db)).status == 'configured'
    with pytest.raises(HTTPException) as replay:
        await arduino.commit_pin_provisioning(commit, current, db)
    assert replay.value.status_code == 400
    with pytest.raises(HTTPException) as loser:
        await arduino.commit_pin_provisioning(commit.model_copy(update={'setup_id':old.setup_id}), (user, other), db)
    assert loser.value.status_code == 409
    assert other.arduino_pin_key_wrapped is None
    assert (await arduino.enrollment_status(Response(), current, db)).mode == 'configured'


@pytest.mark.asyncio
async def test_rebind_needs_original_board_and_never_restores_revoked_login(device_session):
    db, (user, old), key, _ = device_session
    old.status = 'revoked'
    old.revoked_at = datetime.now(timezone.utc)
    current = Device(device_id=str(uuid.uuid4()),user_id=user.id,identity_public_key='new',device_name='new',
                     status='approved',session_version=1)
    db.add(current)
    await db.commit()
    session = (user, current)
    assert (await arduino.enrollment_status(Response(), session, db)).mode == 'rebind'
    with pytest.raises(HTTPException) as replace:
        await arduino.first_enrollment_challenge(Response(), session, db)
    assert replace.value.status_code == 409
    with pytest.raises(HTTPException) as secret:
        await arduino.create_challenge(schemas.ArduinoChallengeRequest(action='secret.gate_register'), session, db)
    assert secret.value.status_code == 409
    with pytest.raises(HTTPException) as incorrect:
        await _grant(db, session, secrets.token_bytes(32))
    assert incorrect.value.status_code == 403
    grant = await _grant(db, session, key)
    result = await arduino.rebind_board(session, db, grant)
    assert result.device_id == current.device_id and old.arduino_pin_key_wrapped is None
    assert old.revoked_at and old.status == 'revoked'
    assert arduino._unwrap_pin_key(current.device_id, current.arduino_pin_key_wrapped) == key
    with pytest.raises(HTTPException) as replay:
        await arduino.rebind_board(session, db, grant)
    assert replay.value.status_code == 400
    assert await _grant(db, session, key, 'secret.gate_register')


def _pending(user_id):
    signing = Ed25519PrivateKey.generate()
    encryption = base64.b64encode(secrets.token_bytes(32)).decode()
    signature = signing.sign(f'AKFES-DEVICE-KEY-v1|{encryption}'.encode())
    return Device(device_id=str(uuid.uuid4()), user_id=user_id, status='pending', session_version=1,
        device_name='new client', identity_public_key=base64.b64encode(signing.public_key().public_bytes_raw()).decode(),
        device_public_key=encryption, device_key_signature=base64.b64encode(signature).decode())


@pytest.mark.asyncio
async def test_optional_direct_board_login_is_bound_to_the_requesting_device(device_session):
    db, (user, signer), key, _ = device_session
    pending = _pending(user.id)
    different = _pending(user.id)
    db.add_all([pending, different])
    await db.commit()
    new = (user, pending)
    with pytest.raises(HTTPException) as disabled:
        await _physical_request(db, new, key, 'device.login')
    assert disabled.value.status_code == 403
    user.arduino_device_approval = True
    await db.commit()
    for action in ('secret.gate_register', 'arduino.pin_setup', 'device.approval_policy', 'device.approve'):
        with pytest.raises(HTTPException) as denied:
            await _physical_request(db, new, key, action)
        assert denied.value.status_code == 403
    invalid = await _physical_request(db, new, secrets.token_bytes(32), 'device.login')
    with pytest.raises(HTTPException) as invalid_key:
        await arduino.verify_challenge(invalid, new, db)
    assert invalid_key.value.status_code == 403
    request = await _physical_request(db, new, key, 'device.login')
    with pytest.raises(HTTPException) as crossed:
        await arduino.verify_challenge(request, (user, different), db)
    assert crossed.value.status_code == 400
    version = pending.session_version
    answer = await arduino.verify_challenge(request, new, db)
    assert answer.verified and answer.action == 'device.login'
    await db.refresh(pending)
    assert pending.status == 'approved' and pending.session_version == version + 1
    assert different.status == 'pending' and signer.status == 'approved'
    assert await db.get(ArduinoGrant, arduino_grant_lookup_id(answer.grant_id, version)) is None


@pytest.mark.asyncio
async def test_pending_login_checks_policy_binding_and_registered_board_again_at_verify(device_session):
    db, (user, signer), key, _ = device_session
    user.arduino_device_approval = True
    pending = _pending(user.id)
    db.add(pending)
    await db.commit()
    current = (user, pending)
    request = await _physical_request(db, current, key, 'device.login')
    user.arduino_device_approval = False
    await db.commit()
    with pytest.raises(HTTPException) as disabled:
        await arduino.verify_challenge(request, current, db)
    assert disabled.value.status_code == 403
    user.arduino_device_approval = True
    await db.commit()
    request = await _physical_request(db, current, key, 'device.login')
    binding = _pending(user.id)
    pending.identity_public_key, pending.device_public_key, pending.device_key_signature = (
        binding.identity_public_key, binding.device_public_key, binding.device_key_signature)
    await db.commit()
    with pytest.raises(HTTPException) as changed:
        await arduino.verify_challenge(request, current, db)
    assert changed.value.status_code == 403
    request = await _physical_request(db, current, key, 'device.login')
    signer.revoked_at = datetime.now(timezone.utc)
    signer.status = 'revoked'
    await db.commit()
    with pytest.raises(HTTPException) as retired:
        await arduino.verify_challenge(request, current, db)
    assert retired.value.status_code == 403 and pending.status == 'pending'


@pytest.mark.asyncio
async def test_two_devices_competing_for_first_board_have_one_winner(tmp_path, device_session):
    # Independent transactions model two simultaneous valid, signed starts.
    import asyncio
    engine = create_async_engine(f'sqlite+aiosqlite:///{tmp_path / "first-board.sqlite"}')
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with sessions.begin() as db:
            owner = User(id=str(uuid.uuid4()), username='concurrent_owner', password_hash='unused')
            boards = [_pending(owner.id), _pending(owner.id)]
            db.add(owner)
            for board in boards:
                board.status = 'approved'
                db.add(board)
            await db.flush()
            requests = [schemas.ArduinoPinCommitRequest(
                setup_id=await arduino._issue('pin-setup-v3', board, {'mode':'first'}, 600),
                pin_key_hex=secrets.token_hex(32)) for board in boards]
        ready = [asyncio.Event(), asyncio.Event()]

        async def finish(i):
            try:
                async with sessions.begin() as db:
                    current = await db.get(User, owner.id), await db.get(Device, boards[i].device_id)
                    ready[i].set()
                    await ready[1-i].wait()
                    await arduino.commit_pin_provisioning(requests[i], current, db)
            except HTTPException as error:
                return error.status_code
            return 200

        assert sorted(await asyncio.gather(finish(0),finish(1))) == [200,409]
        async with sessions() as db:
            assert len((await db.scalars(arduino._active_boards(owner.id))).all()) == 1
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize('action', ['device.approve', 'device.approval_policy'])
@pytest.mark.parametrize('change', ['revoke', 'replace'])
async def test_device_policy_grant_requires_exact_active_signer(device_session, action, change):
    db, (user, signer), key, _ = device_session
    actor = _pending(user.id)
    actor.status = 'approved'
    other_key = secrets.token_bytes(32)
    actor.arduino_pin_key_wrapped = arduino._wrap_pin_key(actor.device_id, other_key)
    db.add(actor)
    await db.commit()
    current = (user, actor)
    request = await _physical_request(db, current, key, action)
    grant = await arduino.verify_challenge(request, current, db)
    await db.commit()
    if change == 'revoke':
        signer.status = 'revoked'
        signer.revoked_at = datetime.now(timezone.utc)
    else:
        signer.arduino_pin_key_wrapped = arduino._wrap_pin_key(signer.device_id, secrets.token_bytes(32))
    await db.commit()
    with pytest.raises(HTTPException) as expired:
        await require_arduino_grant(action)(current, db, grant.grant_id)
    assert expired.value.status_code == 403
    assert await _grant(db, current, other_key, action)
