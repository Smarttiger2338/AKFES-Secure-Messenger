from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import secrets
import uuid

import pytest
import pytest_asyncio
from fastapi import HTTPException, Response
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from app.core.database import Base
from app.core.high_risk import require_arduino_grant
from app.core.security import resolve_session_token
from app.models import schemas
from app.models.device import Device
from app.models.security import ArduinoGrant
from app.models.user import User
from app.routers import arduino, auth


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


@pytest.mark.asyncio
@pytest.mark.parametrize('bootstrap', [False, True], ids=['pin-change', 'bootstrap'])
async def test_pin_setup_follows_session_version(device_session, bootstrap):
    db, current, _, tickets = device_session
    _, device = current
    if bootstrap:
        device.status = 'pending'
        device.arduino_pin_key_wrapped = None
        await db.flush()

    async def setup():
        if bootstrap:
            result = await arduino.bootstrap_provisioning(schemas.ArduinoBootstrapProvisioningRequest(),
                                                         Response(), current, db)
        else:
            result = await arduino.start_pin_provisioning(schemas.ArduinoPinProvisioningRequest(),
                                                          Response(), current, db)
        return schemas.ArduinoPinCommitRequest(setup_id=result.setup_id, pin_key_hex=secrets.token_hex(32))

    same = await setup()
    assert (await arduino.commit_pin_provisioning(same, current, db)).status == 'configured'
    old = await setup()
    # A valid setup already in the previous release's Redis namespace simply expires.
    previous_id = str(uuid.uuid4())
    tickets.records['akfes:arduino:pin-setup:' + previous_id] = next(iter(tickets.records.values()))
    device.session_version += 1
    await db.commit()
    for request in (old, old.model_copy(update={'setup_id': previous_id})):
        with pytest.raises(HTTPException) as denied:
            await arduino.commit_pin_provisioning(request, current, db)
        assert denied.value.status_code == 400
