from datetime import datetime, timezone

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base, get_db
from app.core.security import create_access_token
from app.models import Device, User
from app.models.social import Friendship
from app.routers import profile


@pytest.mark.asyncio
async def test_peer_card_and_avatar_enforce_live_visibility_and_exclude_account_details(monkeypatch):
    monkeypatch.setattr(profile.settings, 'DEBUG', True)
    monkeypatch.setattr(profile.settings, 'JWT_ALGORITHM', 'HS256')
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    sessions = async_sessionmaker(engine)
    app = FastAPI()
    app.include_router(profile.router, prefix='/api/profile')

    async def database():
        async with sessions() as db:
            yield db

    app.dependency_overrides[get_db] = database
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions.begin() as db:
            for username in ['owner', 'reader', 'stranger']:
                db.add(User(id=username, username=username, password_hash='unused'))
                db.add(Device(device_id=username, user_id=username, device_name='test',
                              identity_public_key='test', status='approved'))
            db.add(Device(device_id='waiting', user_id='reader', device_name='test',
                          identity_public_key='test', status='pending'))
            await db.flush()
            owner = await db.get(User, 'owner')
            owner.email, owner.phone_e164 = 'owner@example.invalid', '+12025550123'
            owner.nickname, owner.status_text, owner.bio = 'Owner', 'Available', 'Hello'
            owner.avatar_data_url, owner.cover_data_url = 'avatar', 'cover'
            db.add(Friendship(id='pair', pair_key='owner:reader', requester_user_id='reader',
                              addressee_user_id='owner', status='pending'))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            async def read(viewer, target='owner', device=None):
                headers = {} if viewer is None else {
                    'Authorization': 'Bearer ' + create_access_token(viewer, device or viewer)
                }
                return [await client.get(f'/api/profile/{target}/{part}', headers=headers) for part in ('card', 'avatar')]

            def codes(responses):
                return [r.status_code for r in responses]

            assert all(r.status_code in (401, 403) for r in await read(None))
            assert codes(await read('reader', device='waiting')) == [403, 403]
            assert codes(await read('reader')) == codes(await read('stranger')) == [404, 404]
            async with sessions.begin() as db:
                (await db.get(Friendship, 'pair')).status = 'accepted'
            card, avatar = await read('reader')
            assert card.json() == dict(user_id='owner', username='owner', nickname='Owner', status_text='Available',
                                       bio='Hello', accent_color='#7867f5', avatar_data_url='avatar', cover_data_url='cover')
            assert avatar.json() == dict(avatar_data_url='avatar', accent_color='#7867f5')
            assert codes(await read('owner', target='reader')) == [200, 200]
            async with sessions.begin() as db:
                (await db.get(User, 'owner')).profile_visibility = 'private'
            assert codes(await read('owner')) == [200, 200]
            assert codes(await read('reader')) == [404, 404]
            async with sessions.begin() as db:
                (await db.get(User, 'owner')).profile_visibility = 'public'
                (await db.get(Friendship, 'pair')).status = 'blocked'
            assert codes(await read('reader')) == [404, 404]
            assert codes(await read('stranger')) == [200, 200]
            async with sessions.begin() as db:
                (await db.get(User, 'owner')).disabled_at = datetime.now(timezone.utc)
            assert codes(await read('stranger')) == codes(await read('stranger', target='missing')) == [404, 404]
    finally:
        await engine.dispose()
