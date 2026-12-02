import base64
import json
import secrets
import uuid
from unittest.mock import MagicMock

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import WebSocket, WebSocketDisconnect
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.database import AsyncSessionLocal
from app.main import app
from app.models.device import Device
from test_recovery_pin_and_sync import _device_payload


def bearer(auth):
    return {'Authorization': 'Bearer ' + auth['session_token']}


@pytest.fixture
def account(monkeypatch):
    async def allow(*args):
        return True

    monkeypatch.setattr('app.routers.auth.allow_registration', allow)
    monkeypatch.setattr('app.routers.auth.allow_login', allow)
    monkeypatch.setattr('app.routers.auth.allow_device_challenge', allow)
    monkeypatch.setattr('app.routers.auth.allow', allow)
    monkeypatch.setattr(settings, 'REQUIRE_FIRST_DEVICE_ARDUINO', True)
    monkeypatch.setattr(settings, 'REQUIRE_DEVICE_POP', True)
    monkeypatch.setattr(settings, 'SECURITY_STATE_LOCAL_FALLBACK', True)
    owner_key = Ed25519PrivateKey.generate()
    payload = _device_payload('devices_' + uuid.uuid4().hex[:10], secrets.token_urlsafe(24), identity=owner_key)
    with TestClient(app, base_url='http://localhost') as client:
        registered = client.post('/api/auth/register', json=payload)
        assert registered.status_code == 201, registered.text
        yield client, payload, registered.json(), owner_key


def signed_login(client, payload, key, device_id):
    challenge = client.post('/api/auth/device-challenge', json={'username': payload['username'], 'device_id': device_id})
    assert challenge.status_code == 200
    nonce = challenge.json()
    message = f"AKFES-DEVICE-POP-v1|{nonce['challenge_id']}|{payload['username']}|{device_id}|{nonce['nonce']}"
    return client.post('/api/auth/login', json={**payload, 'device_id': device_id,
        'device_challenge_id': nonce['challenge_id'], 'device_proof_b64': base64.b64encode(key.sign(message.encode())).decode()})


def test_leaving_just_after_login_releases_the_realtime_connection(account):
    from app.routers import ws

    client, _, owner, _ = account
    socket = MagicMock(spec=WebSocket)
    socket.headers = {}
    socket.client = None
    socket.receive_text.return_value = json.dumps({'type': 'auth', 'token': owner['session_token']})
    socket.send_json.side_effect = WebSocketDisconnect(1006)
    client.portal.call(ws.websocket_endpoint, socket)
    socket.send_json.assert_awaited_once_with({'type': 'ready', 'user_id': owner['user_id'], 'device_id': owner['device_id']})
    assert ws.manager.counts(owner['user_id'], owner['device_id']) == (0, 0)


def test_direct_login_device_list_and_revocation_are_scoped_and_require_reauthentication(account):
    client, payload, owner, _ = account
    other = client.post('/api/auth/register', json=_device_payload('other_' + uuid.uuid4().hex[:10], payload['password'])).json()
    additional = _device_payload(payload['username'], payload['password'], 'Additional computer')
    logged = client.post('/api/auth/login', json=additional)
    assert logged.status_code == 200, logged.text
    target = logged.json()
    assert not target['requires_approval'] and target['arduino_setup_required']
    assert client.get('/api/conversations', headers=bearer(target)).status_code == 200
    rows = client.get('/api/devices', headers=bearer(owner)).json()['devices']
    assert {row['device_id'] for row in rows} == {owner['device_id'], target['device_id']}
    assert client.post('/api/keys/secret-gate', headers=bearer(target),
                       json={'public_key': additional['device_public_key'], 'signature': additional['device_key_signature']}).status_code == 428

    url = f"/api/auth/devices/{target['device_id']}/revoke"
    secret = {'password': payload['password']}
    assert client.post(url, headers=bearer(owner)).status_code == 422
    assert client.post(url, headers=bearer(owner), json={'password': secrets.token_urlsafe(24)}).status_code == 403
    assert client.post(url, headers=bearer(other), json=secret).status_code == 404
    assert client.post(url, headers=bearer(target), json=secret).status_code == 400
    success = client.post(url, headers=bearer(owner), json=secret)
    assert success.status_code == 200, success.text
    assert client.post(url, headers=bearer(owner), json=secret).status_code == 200
    assert client.get('/api/devices', headers=bearer(target)).status_code == 403
    for device_id in (None, target['device_id'], str(uuid.uuid4())):
        assert client.post('/api/auth/login', json={**additional, 'device_id': device_id}).status_code == 403
    assert client.get('/api/devices', headers=bearer(owner)).status_code == 200


def test_revoke_all_keeps_only_own_session_and_rate_limits_password_checks(account, monkeypatch):
    client, payload, owner, _ = account
    sessions = [client.post('/api/auth/login', json=_device_payload(payload['username'], payload['password'])).json()
                for _ in range(2)]
    url = '/api/auth/devices/revoke-all-except-current'
    success = client.post(url, headers=bearer(owner), json={'password': payload['password']})
    assert success.status_code == 200, success.text
    for session in sessions:
        assert client.get('/api/devices', headers=bearer(session)).status_code == 403
    assert client.get('/api/devices', headers=bearer(owner)).status_code == 200

    async def deny(*args):
        return False
    monkeypatch.setattr('app.routers.auth.allow', deny)
    assert client.post(url, headers=bearer(owner), json={'password': payload['password']}).status_code == 429


def test_lost_binding_recovers_via_challenge_and_legacy_pending_token_stays_invalid(account):
    client, payload, owner, key = account
    lost_id = client.post('/api/auth/login', json=payload)
    assert lost_id.status_code == 409
    assert lost_id.json()['detail'] == {'code': 'device_proof_required', 'device_id': owner['device_id']}

    async def make_legacy():
        async with AsyncSessionLocal() as db:
            device = await db.get(Device, owner['device_id'])
            device.status = 'pending'
            device.pending_identity_public_key = 'untrusted previous replacement'
            await db.commit()
    client.portal.call(make_legacy)
    assert client.get('/api/auth/device-status', headers=bearer(owner)).status_code == 401
    assert client.post('/api/auth/login', json={**payload, 'device_id': owner['device_id']}).status_code == 401
    result = signed_login(client, payload, key, owner['device_id'])
    assert result.status_code == 200, result.text
    assert not result.json()['requires_approval']
    rows = client.get('/api/devices', headers=bearer(result.json())).json()['devices']
    assert rows[0]['identity_public_key'] == payload['identity_public_key'] and rows[0]['status'] == 'approved'
    assert client.get('/api/devices', headers=bearer(owner)).status_code == 401


def setup_board_and_grants(client, owner):
    from datetime import datetime, timedelta, timezone
    from app.core.high_risk import DEVICE_POLICY_GRANTS, arduino_grant_lookup_id, device_policy_grant_id
    from app.models.security import ArduinoGrant
    from app.routers.arduino import _wrap_pin_key

    async def make_grant(action, enrolled):
        async with AsyncSessionLocal() as db:
            actor = await db.get(Device, owner['device_id'])
            if enrolled:
                actor.arduino_pin_key_wrapped = _wrap_pin_key(actor.device_id, secrets.token_bytes(32))
            token = str(uuid.uuid4())
            lookup = (device_policy_grant_id(token, actor.session_version, actor.device_id, actor.arduino_pin_key_wrapped)
                      if action in DEVICE_POLICY_GRANTS and actor.arduino_pin_key_wrapped
                      else arduino_grant_lookup_id(token, actor.session_version))
            db.add(ArduinoGrant(grant_id=lookup,
                                challenge_id=str(uuid.uuid4()), user_id=actor.user_id, device_id=actor.device_id,
                                action=action, expires_at=datetime.now(timezone.utc) + timedelta(seconds=60)))
            await db.commit()
            return {**bearer(owner), 'X-Arduino-Grant': token}
    return lambda action, enrolled=False: client.portal.call(make_grant, action, enrolled)


def test_opt_in_requires_owner_password_and_active_hardware_then_targets_new_login(account):
    client, payload, owner, owner_key = account
    policy = '/api/auth/device-approval-policy'
    enable = {'enabled': True, 'password': payload['password']}
    grant = setup_board_and_grants(client, owner)
    assert not owner['arduino_device_approval']
    assert client.post(policy, json=enable, headers=bearer(owner)).status_code == 428
    assert client.post(policy, json=enable, headers=grant('device.approval_policy')).status_code == 403
    assert client.post(policy, json=enable, headers=grant('arduino.connect', True)).status_code == 403
    manage = grant('device.approval_policy')
    assert client.post(policy, json={**enable, 'password': secrets.token_urlsafe(24)}, headers=manage).status_code == 403
    assert client.post(policy, json=enable, headers=manage).json() == {'enabled': True}
    assert client.post(policy, json=enable, headers=manage).status_code == 403
    assert client.get('/api/auth/device-status', headers=bearer(owner)).json()['arduino_device_approval']
    assert not signed_login(client, payload, owner_key, owner['device_id']).json()['requires_approval']

    target_key = Ed25519PrivateKey.generate()
    additional = _device_payload(payload['username'], payload['password'], 'Second computer', identity=target_key)
    target = client.post('/api/auth/login', json=additional).json()
    assert target['requires_approval'] and target['arduino_device_approval'] and not target['bootstrap_required']
    assert client.get('/api/devices', headers=bearer(target)).status_code == 403
    assert client.post(policy, json={**enable, 'enabled': False}, headers=bearer(target)).status_code == 403
    status = client.get('/api/auth/device-status', headers=bearer(target)).json()
    code = status['approval_code']
    assert len(code) == 8
    assert signed_login(client, additional, target_key, target['device_id']).json()['requires_approval']
    listed = client.get('/api/devices', headers=bearer(owner)).json()['devices']
    listed_target = next(row for row in listed if row['device_id'] == target['device_id'])
    assert listed_target['approval_code'] is None and listed_target['trusted_approval_available']

    url = f"/api/auth/devices/{target['device_id']}/confirm"
    body = {**{field: additional[field] for field in ('identity_public_key', 'device_public_key', 'password')},
            'approval_code': code}
    assert client.post(url, json=body, headers=bearer(owner)).status_code == 428
    assert client.post(url, json=body, headers=grant('device.approval_policy')).status_code == 403
    authorization = grant('device.approve')
    assert client.post(url, json=body, headers={**authorization, **bearer(target)}).status_code == 403
    foreign = client.post('/api/auth/register', json=_device_payload('foreign_' + uuid.uuid4().hex[:10], payload['password'])).json()
    assert client.post(url, json=body, headers={**authorization, **bearer(foreign)}).status_code == 403
    assert client.post(url, json={**body, 'approval_code': format(int(code, 16) ^ 1, '08X')}, headers=authorization).status_code == 409
    assert client.post(url, json={**body, 'device_public_key': body['identity_public_key']}, headers=authorization).status_code == 409
    assert client.post(url, json=body, headers=authorization).status_code == 200
    assert client.post(url, json=body, headers=authorization).status_code == 403
    assert client.get('/api/auth/device-status', headers=bearer(target)).status_code == 401
    approved = signed_login(client, additional, target_key, target['device_id']).json()
    assert approved['arduino_device_approval'] and not approved['requires_approval']

    remove_owner = f"/api/auth/devices/{owner['device_id']}/revoke"
    assert client.post(remove_owner, headers=bearer(approved), json={'password': payload['password']}).status_code == 409
    disable = {**enable, 'enabled': False}
    assert client.post(policy, json=disable, headers=bearer(owner)).status_code == 428
    assert client.post(policy, json=disable, headers=grant('device.approval_policy')).json() == {'enabled': False}
    assert client.post(remove_owner, headers=bearer(approved), json={'password': payload['password']}).status_code == 200
    assert not client.post('/api/auth/login', json=_device_payload(payload['username'], payload['password'])).json()['requires_approval']


@pytest.mark.parametrize('previous_policy', [False, True])
def test_existing_global_policy_migrates_once_only_for_accounts_with_an_active_board(monkeypatch, previous_policy):
    from sqlalchemy import create_engine, inspect, text
    from app.core.database import migrate_device_approval_policy
    monkeypatch.setattr(settings, 'REQUIRE_FIRST_DEVICE_ARDUINO', previous_policy)
    engine = create_engine('sqlite+pysqlite:///:memory:')
    try:
        with engine.begin() as connection:
            connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
            connection.execute(text('CREATE TABLE devices (user_id INTEGER, status TEXT, revoked_at TEXT, arduino_pin_key_wrapped TEXT)'))
            connection.execute(text('INSERT INTO users(id) VALUES (1),(2),(3)'))
            connection.execute(text("""INSERT INTO devices VALUES
                (1,'approved',NULL,'wrapped'),(2,'revoked','yesterday','wrapped'),(3,'approved',NULL,NULL)"""))
            migrate_device_approval_policy(connection, inspect(connection))
            assert list(connection.execute(text('SELECT arduino_device_approval FROM users ORDER BY id')).scalars()) == [previous_policy, False, False]
            connection.execute(text('UPDATE users SET arduino_device_approval=FALSE WHERE id=1'))
            connection.execute(text('INSERT INTO users(id) VALUES (4)'))
            migrate_device_approval_policy(connection, inspect(connection))
            assert connection.execute(text('SELECT count(*) FROM users WHERE arduino_device_approval=TRUE')).scalar_one() == 0
    finally:
        engine.dispose()

def test_approval_code_bound_to_original_keys_password_session_and_short_time(monkeypatch):
    from app.core import device_approval
    from types import SimpleNamespace

    now = [3000]
    monkeypatch.setattr(device_approval, 'time', SimpleNamespace(time=lambda: now[0]))
    device = Device(device_id=str(uuid.uuid4()), user_id=str(uuid.uuid4()), session_version=1, status='pending',
                    identity_public_key='registered-identity', device_public_key='registered-encryption')
    password_hash = secrets.token_hex(32)
    code = device_approval.approval_code(device, password_hash)
    for field in ('device_id', 'user_id', 'identity_public_key', 'device_public_key', 'session_version'):
        old = getattr(device, field)
        setattr(device, field, 2 if field == 'session_version' else str(uuid.uuid4()))
        assert not device_approval.matches_approval_code(device, code, password_hash)
        setattr(device, field, old)
    assert not device_approval.matches_approval_code(device, code, password_hash + 'changed')
    now[0] += 2 * device_approval.CODE_WINDOW_SECONDS
    assert not device_approval.matches_approval_code(device, code, password_hash)
