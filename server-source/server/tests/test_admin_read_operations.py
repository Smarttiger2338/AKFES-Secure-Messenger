from datetime import datetime, timedelta, timezone

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI, Request
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base
from app.models import Device, SecurityAuditEvent, User
from app.routers import admin


OWNER_ID = '00000000-0000-0000-0000-000000000001'
MEMBER_ID = '00000000-0000-0000-0000-000000000002'
SUSPENDED_ID = '00000000-0000-0000-0000-000000000003'
PENDING_DEVICE_ID = '10000000-0000-0000-0000-000000000002'
REVOKED_DEVICE_ID = '10000000-0000-0000-0000-000000000003'


@pytest_asyncio.fixture
async def admin_client(monkeypatch):
    monkeypatch.setattr(admin.settings, 'ADMIN_USERNAMES', ['operator'])
    monkeypatch.setattr(admin.settings, 'ADMIN_USER_IDS', [])
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        now = datetime.now(timezone.utc)
        owner = User(id=OWNER_ID, username='operator', password_hash='unused', created_at=now)
        member = User(
            id=MEMBER_ID, username='member', nickname='Sales 100%', password_hash='unused',
            email_verified_at=now, phone_verified_at=now, created_at=now,
        )
        async with sessions.begin() as db:
            db.add_all([
                owner,
                member,
                User(id=SUSPENDED_ID, username='paused', password_hash='unused', disabled_at=now, created_at=now),
            ])
            await db.flush()
            db.add_all([
                Device(
                    device_id='10000000-0000-0000-0000-000000000001', user_id=OWNER_ID,
                    device_name='Operator Browser', identity_public_key='unused', status='approved', created_at=now,
                ),
                Device(
                    device_id=PENDING_DEVICE_ID, user_id=MEMBER_ID, device_name='New Device',
                    identity_public_key='unused', status='pending', created_at=now,
                ),
                Device(
                    device_id=REVOKED_DEVICE_ID, user_id=MEMBER_ID, device_name='Old Device',
                    identity_public_key='unused', status='revoked', created_at=now, revoked_at=now,
                ),
                SecurityAuditEvent(user_id=OWNER_ID, action='admin.step_up_totp', result='denied', created_at=now),
                SecurityAuditEvent(user_id=None, action='system.check', result='allowed', created_at=now),
                SecurityAuditEvent(
                    user_id=MEMBER_ID, action='auth.login', result='allowed', created_at=now - timedelta(hours=25),
                ),
            ])

        app = FastAPI()
        app.include_router(admin.router, prefix='/api/admin')

        async def current_user(request: Request):
            return (member if request.headers.get('x-test-role') == 'member' else owner), None

        async def read_db():
            async with sessions() as db:
                yield db

        app.dependency_overrides[admin.get_current_user] = current_user
        app.dependency_overrides[admin.get_db] = read_db
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            yield client
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    'debug, admin_ids, operator_status, member_status',
    [
        pytest.param(True, [], 200, 403, id='local-username-only-configuration'),
        pytest.param(False, [], 403, 403, id='production-username-grants-no-access'),
        pytest.param(False, [OWNER_ID], 200, 403, id='production-configured-operator-id'),
        pytest.param(False, [MEMBER_ID], 403, 200, id='production-id-overrides-matching-name'),
        pytest.param(True, [MEMBER_ID], 403, 200, id='local-id-overrides-matching-name'),
    ],
)
async def test_admin_identity_on_protected_route(admin_client, monkeypatch, debug, admin_ids, operator_status, member_status):
    monkeypatch.setattr(admin.settings, 'DEBUG', debug)
    monkeypatch.setattr(admin.settings, 'ADMIN_USER_IDS', admin_ids)
    operator = await admin_client.get('/api/admin/overview')
    member = await admin_client.get('/api/admin/overview', headers={'x-test-role': 'member'})
    assert operator.status_code == operator_status
    assert member.status_code == member_status


@pytest.mark.asyncio
async def test_overview_and_filtered_users(admin_client):
    response = await admin_client.get('/api/admin/overview')
    assert response.status_code == 200
    assert response.headers['cache-control'] == 'no-store'
    overview = response.json()
    assert overview.pop('generated_at').endswith('+00:00')
    assert overview == {
        'total_users': 3, 'active_users': 2, 'suspended_users': 1,
        'approved_devices': 1, 'pending_devices': 1, 'audit_events_24h': 2,
    }

    pending = await admin_client.get('/api/admin/users', params={'status': 'pending_devices', 'q': '%', 'limit': 1})
    assert pending.status_code == 200
    data = pending.json()
    assert data['total'] == 1
    assert data['has_more'] is False
    assert data['users'][0]['user_id'] == MEMBER_ID
    assert data['users'][0]['active_devices'] == data['users'][0]['pending_devices'] == 1

    first = (await admin_client.get('/api/admin/users', params={'limit': 2})).json()
    second = (await admin_client.get('/api/admin/users', params={'limit': 2, 'page': 2})).json()
    assert first['has_more'] is True
    assert [row['user_id'] for row in first['users']] == [SUSPENDED_ID, MEMBER_ID]
    assert [row['user_id'] for row in second['users']] == [OWNER_ID]
    assert second['users'][0]['is_admin'] is True

    legacy = (await admin_client.get('/api/admin/users')).json()
    assert legacy['limit'] == 200 and len(legacy['users']) == 3
    assert (await admin_client.get('/api/admin/users', params={'limit': 0})).status_code == 422


@pytest.mark.asyncio
async def test_sensitive_admin_reads_are_scoped_and_paginated(admin_client):
    paths = ('overview', 'users', f'users/{MEMBER_ID}/devices', 'audit')
    for path in paths:
        denied = await admin_client.get(f'/api/admin/{path}', headers={'x-test-role': 'member'})
        assert denied.status_code == 403

    devices_path = f'/api/admin/users/{MEMBER_ID}/devices'
    first = (await admin_client.get(devices_path, params={'limit': 1})).json()
    second = (await admin_client.get(devices_path, params={'limit': 1, 'page': 2})).json()
    assert first['total'] == 2 and first['has_more'] is True
    assert first['devices'][0]['device_id'] == PENDING_DEVICE_ID
    assert set(first['devices'][0]) == {
        'device_id', 'device_name', 'status', 'created_at', 'approved_at', 'last_seen', 'revoked_at',
    }
    assert second['devices'][0]['device_id'] == REVOKED_DEVICE_ID
    assert second['devices'][0]['status'] == 'revoked'

    audit = await admin_client.get('/api/admin/audit', params={'q': 'operator', 'result': 'denied', 'limit': 1})
    assert audit.status_code == 200
    assert audit.json()['total'] == 1
    assert audit.json()['events'][0]['action'] == 'admin.step_up_totp'
    assert audit.json()['events'][0]['username'] == 'operator'
    legacy = (await admin_client.get('/api/admin/audit')).json()
    assert legacy['limit'] == 300 and len(legacy['events']) == 3
    assert next(row for row in legacy['events'] if row['action'] == 'system.check')['username'] is None
