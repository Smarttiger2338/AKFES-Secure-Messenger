import asyncio
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base
from app.models import Conversation, ConversationMember, Device, User, schemas
from app.models.social import Friendship
from app.routers import conversations, social


@pytest_asyncio.fixture
async def community(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'community.sqlite'}")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    identities = {name: (str(uuid4()), str(uuid4())) for name in ('owner', 'guest', 'third')}
    publish = AsyncMock()
    monkeypatch.setattr(social.event_bus, 'publish_to_user', publish)
    try:
        async with engine.begin() as setup:
            await setup.run_sync(Base.metadata.create_all)
        async with sessions.begin() as db:
            for name, (uid, device_id) in identities.items():
                db.add(User(id=uid, username=name, password_hash='test'))
                db.add(Device(device_id=device_id, user_id=uid, device_name='test', identity_public_key='test'))
            await db.flush()
            owner = identities['owner'][0]
            for name in ('guest', 'third'):
                peer = identities[name][0]
                db.add(Friendship(pair_key=social._pair_key(owner, peer), requester_user_id=owner,
                                  addressee_user_id=peer, status='accepted'))

        async def invoke(name, route, *args, **kwargs):
            async with sessions() as db:
                user_id, device_id = identities[name]
                current = await db.get(User, user_id), await db.get(Device, device_id)
                return await route(*args, current=current, db=db, **kwargs)

        yield invoke, {name: uid for name, (uid, _) in identities.items()}, sessions, publish
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_simultaneous_server_channel_and_invite_requests_converge(community):
    invoke, ids, sessions, publish = community
    request_id = uuid4()

    async def create():
        return await invoke('owner', social.create_server, schemas.CommunityCreate(name='same name'), request_id=request_id)

    first, replay = await asyncio.gather(create(), create())
    assert first == replay and len(first.channels) == 1
    assert first.channels[0].server_name == 'same name'
    assert publish.await_count == 1
    sid = first.server_id
    with pytest.raises(HTTPException, match='409'):
        await invoke('owner', social.create_server, schemas.CommunityCreate(name='changed'), request_id=request_id)
    other = await invoke('third', social.create_server, schemas.CommunityCreate(name='same name'), request_id=request_id)
    assert other.server_id != sid

    room_request = uuid4()
    async def create_channel():
        return await invoke('owner', social.create_server_channel, sid,
                            schemas.CommunityChannelCreate(name='announcements'), request_id=room_request)

    invite = schemas.CommunityMemberAdd(user_id=ids['guest'])
    room1, _, room2, _ = await asyncio.gather(create_channel(), invoke('owner', social.add_server_member, sid, invite),
                                              create_channel(), invoke('owner', social.add_server_member, sid, invite))
    assert room1.conversation_id == room2.conversation_id
    with pytest.raises(HTTPException, match='409'):
        await invoke('owner', social.create_server_channel, sid, schemas.CommunityChannelCreate(name='another'),
                     request_id=room_request)
    result = (await invoke('guest', social.list_servers)).servers
    assert len(result) == 1
    assert result[0].member_count == 2
    assert {room.title for room in result[0].channels} == {'일반', 'announcements'}
    rooms = (await invoke('guest', conversations.list_conversations)).conversations
    assert len(rooms) == 2
    for room in rooms:
        assert room.server_name == 'same name' and room.server_id == sid
        assert {member.user_id for member in room.members} == {ids['owner'], ids['guest']}


@pytest.mark.asyncio
async def test_channel_roles_leave_and_removal_update_all_devices(community):
    invoke, ids, sessions, publish = community
    info = await invoke('owner', social.create_server, schemas.CommunityCreate(name='private'))
    sid = info.server_id
    for name in ('guest', 'third'):
        await invoke('owner', social.add_server_member, sid, schemas.CommunityMemberAdd(user_id=ids[name]))
        await invoke('owner', social.update_server_member_role, sid, ids[name], schemas.CommunityRoleUpdate(role='admin'))
    await invoke('guest', social.create_server_channel, sid, schemas.CommunityChannelCreate(name='news'))
    with pytest.raises(HTTPException, match='403'):
        await invoke('guest', social.remove_server_member, sid, ids['third'])
    with pytest.raises(HTTPException, match='409'):
        await invoke('owner', social.remove_server_member, sid, ids['owner'])
    await invoke('owner', social.update_server_member_role, sid, ids['third'], schemas.CommunityRoleUpdate(role='member'))
    with pytest.raises(HTTPException, match='403'):
        await invoke('third', social.create_server_channel, sid, schemas.CommunityChannelCreate(name='extra'))
    for room in (await invoke('owner', conversations.list_conversations)).conversations:
        assert {m.username: m.role for m in room.members} == {'owner': 'owner', 'guest': 'admin', 'third': 'member'}

    publish.reset_mock()
    await invoke('guest', social.remove_server_member, sid, ids['third'])
    events = {call.args[0]:call.args[1]['removed'] for call in publish.await_args_list
              if call.args[1]['type'] == 'community_changed'}
    assert events == {ids['owner']: False, ids['guest']: False, ids['third']: True}
    assert not (await invoke('third', social.list_servers)).servers
    assert not (await invoke('third', conversations.list_conversations)).conversations
    await invoke('guest', social.remove_server_member, sid, ids['guest'])
    assert not (await invoke('guest', social.list_servers)).servers
    async with sessions() as db:
        remaining = await db.scalars(select(ConversationMember.user_id).join(Conversation).where(Conversation.server_id == sid))
        assert list(remaining) == [ids['owner'], ids['owner']]
