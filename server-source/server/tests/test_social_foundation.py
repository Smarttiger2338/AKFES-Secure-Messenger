import pytest
from pydantic import ValidationError

from app.models import schemas
from app.routers.social import _pair_key


def test_friend_pair_key_is_canonical():
    assert _pair_key('user-a', 'user-b') == _pair_key('user-b', 'user-a')
    assert _pair_key('user-a', 'user-b') == 'user-a:user-b'


def test_group_member_ids_are_unique_and_bounded():
    member = '00000000-0000-0000-0000-000000000001'
    request = schemas.CreateGroupRequest(name=' Security team ', member_user_ids=[member])
    assert request.name == 'Security team'
    with pytest.raises(ValidationError):
        schemas.CreateGroupRequest(name='team', member_user_ids=[member, member])
    with pytest.raises(ValidationError):
        schemas.CreateGroupRequest(name='team', member_user_ids=['not-a-user-id'])


@pytest.mark.parametrize('model', [schemas.CommunityCreate, schemas.CommunityChannelCreate])
def test_server_and_channel_names_reject_whitespace(model):
    with pytest.raises(ValidationError):
        model(name='   ')


@pytest.mark.asyncio
async def test_friend_requests_group_creation_and_device_coverage(monkeypatch):
    import uuid
    from unittest.mock import AsyncMock
    from fastapi import HTTPException
    from sqlalchemy import func, select
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.core.database import Base
    from app.models import Conversation, Device, User
    from app.routers import conversations, social

    quota = AsyncMock(return_value=True)
    notify = AsyncMock()
    monkeypatch.setattr(social, 'allow_conversation_request', quota)
    monkeypatch.setattr(social, 'allow_conversation_target', AsyncMock(return_value=True))
    monkeypatch.setattr(social.event_bus, 'publish_to_user', notify)
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            owner, b, c, outsider = users = [User(id=str(uuid.uuid4()), username=n, password_hash='fixture')
                                             for n in ('anna', 'bo', 'cam', 'dan')]
            db.add_all(users)
            await db.commit()
            async def request(sender, target):
                return await social.request_friend(schemas.FriendRequestCreate(user_id=target.id), (sender, None), db)
            invite = await request(owner, b)
            assert invite.status == 'pending'
            assert (await request(b, owner)).status == 'accepted'
            notify.reset_mock()
            assert (await social.accept_friend(invite.friendship_id, (b, None), db)).status == 'accepted'
            notify.assert_not_awaited()
            with pytest.raises(HTTPException) as wrong_user:
                await social.accept_friend(invite.friendship_id, (outsider, None), db)
            assert wrong_user.value.status_code == 409
            invite = await request(c, owner)
            await social.accept_friend(invite.friendship_id, (owner, None), db)
            def group(name, people):
                return schemas.CreateGroupRequest(name=name, member_user_ids=[person.id for person in people])
            key = uuid.uuid4()
            notify.reset_mock()
            room = await social.create_group(group('team', [b, c]), (owner, None), db, key)
            assert [(m.username, m.role) for m in room.members] == [('anna', 'owner'), ('bo', 'member'), ('cam', 'member')]
            assert {call.args[0] for call in notify.await_args_list} == {owner.id, b.id, c.id}
            assert notify.await_count == 3
            notify.reset_mock()
            quota.reset_mock()
            retry = await social.create_group(group(' team ', [c, b]), (owner, None), db, key)
            assert retry == room
            for changed in [group('changed', [c,b]), group('team', [b])]:
                with pytest.raises(HTTPException) as conflict:
                    await social.create_group(changed, (owner, None), db, key)
                assert conflict.value.status_code == 409
            quota.assert_not_awaited()
            notify.assert_not_awaited()
            assert await db.scalar(select(func.count()).select_from(Conversation)) == 1
            with pytest.raises(HTTPException) as non_friend:
                await social.create_group(group('private', [outsider]), (owner,None), db)
            assert non_friend.value.status_code == 409
            legacy = await social.create_group(group('team', [b, c]), (owner,None), db)
            assert legacy.conversation_id != room.conversation_id and legacy.members == room.members

            def device(person, status='approved'):
                return Device(device_id=str(uuid.uuid4()),user_id=person.id,identity_public_key='identity',
                              device_public_key='device',device_key_signature='signature',device_name='fixture',status=status)
            sender, optional, first, second, pending = device(owner), device(owner), device(b), device(b), device(c, 'pending')
            db.add_all([sender, optional, first, second, pending])
            await db.commit()
            addresses = {first.device_id,second.device_id}
            async def check(targets):
                await conversations.require_group_devices(db, room.conversation_id, owner.id, targets)
            with pytest.raises(HTTPException) as unavailable:
                await check(addresses)
            assert unavailable.value.status_code == 412
            pending.status = 'approved'
            await db.commit()
            with pytest.raises(HTTPException) as incomplete:
                await check({first.device_id,pending.device_id})
            assert incomplete.value.status_code == 412
            await check(addresses | {pending.device_id})
            await check(addresses | {pending.device_id, optional.device_id})
    finally:
        await engine.dispose()
