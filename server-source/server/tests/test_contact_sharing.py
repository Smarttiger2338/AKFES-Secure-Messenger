from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base, get_db
from app.core.security import create_access_token
from app.models import Device, User
from app.routers import profile


@pytest.mark.parametrize('contents', [
    None, b'', b'https://chat.team.ts.net', b'chat.team.ts.net:443',
    b'chat.team.ts.net/other', b'Chat.team.ts.net', b'chat.team.ts.net.',
    b'-chat.team.ts.net', b'chat.team.more.ts.net', b'chat.example.com',
    b'chat.team.ts.net\nextra', b'x' * 64 + b'.team.ts.net', b'\xff',
])
def test_unpublished_or_invalid_host_does_not_produce_a_link(tmp_path, monkeypatch, contents):
    marker = tmp_path / 'host'
    if contents is not None:
        marker.write_bytes(contents)
    monkeypatch.setattr(profile, 'FRIEND_SHARE_HOST_FILE', marker)
    monkeypatch.setattr(profile.settings, 'ROUTE_PROFILE', 'all')
    user = SimpleNamespace(discoverable_by_username=True)
    assert profile.get_contact_sharing((user, None)).model_dump() == {'discoverable': True, 'origin': None}


@pytest.mark.asyncio
async def test_sharing_requires_an_approved_session_and_reads_only_its_own_settings(tmp_path, monkeypatch):
    marker = tmp_path / 'host'
    marker.write_text('chat.my-tailnet.ts.net\n')
    monkeypatch.setattr(profile, 'FRIEND_SHARE_HOST_FILE', marker)
    monkeypatch.setattr(profile.settings, 'ROUTE_PROFILE', 'all')
    monkeypatch.setattr(profile.settings, 'DEBUG', True)
    monkeypatch.setattr(profile.settings, 'JWT_ALGORITHM', 'HS256')
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    sessions = async_sessionmaker(engine)
    app = FastAPI()
    app.include_router(profile.router, prefix='/api/profile')

    async def fixture_db():
        async with sessions() as session:
            yield session

    app.dependency_overrides[get_db] = fixture_db
    path = '/api/profile/me/contact-sharing'
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions.begin() as db:
            db.add(User(id='owner', username='owner', password_hash='unused'))
            for state in ['pending', 'approved']:
                db.add(Device(device_id=state, user_id='owner', device_name=state, identity_public_key='test', status=state))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            assert (await client.get(path)).status_code in {401, 403}
            client.headers['Authorization'] = 'Bearer ' + create_access_token('owner', 'pending')
            assert (await client.get(path)).status_code == 403
            client.headers['Authorization'] = 'Bearer ' + create_access_token('owner', 'approved')
            assert (await client.get(path)).json() == {'discoverable': True, 'origin': 'https://chat.my-tailnet.ts.net'}
            assert (await client.get('/api/profile/owner/contact-sharing')).status_code == 404
            marker.unlink()
            response = await client.get(path, headers={'X-Forwarded-Host': 'unused.my-tailnet.ts.net'})
            assert response.json() == {'discoverable': True, 'origin': None}
            marker.write_text('chat2.my-tailnet.ts.net')
            assert (await client.get(path)).json() == {'discoverable': True, 'origin': 'https://chat2.my-tailnet.ts.net'}
            for route_profile in ['home-friend', 'api']:
                monkeypatch.setattr(profile.settings, 'ROUTE_PROFILE', route_profile)
                assert (await client.get(path)).json() == {'discoverable': True, 'origin': None}
            monkeypatch.setattr(profile.settings, 'ROUTE_PROFILE', 'all')
            async with sessions.begin() as db:
                user = await db.get(User, 'owner')
                user.discoverable_by_username = False
            assert (await client.get(path)).json() == {'discoverable': False, 'origin': None}
    finally:
        await engine.dispose()
