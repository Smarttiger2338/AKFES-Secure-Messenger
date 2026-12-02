from uuid import uuid4
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base
from app.models import Conversation, ConversationMember, Device, Message, User, schemas
from app.routers import conversations
from app.models.social import CommunityServer


@pytest.mark.asyncio
@pytest.mark.parametrize("room_type", ["group", "channel"])
async def test_group_batch_is_atomic_when_another_device_joins_before_submission(monkeypatch, room_type):
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(conversations, 'allow_message_send', AsyncMock(return_value=True))
    publish = AsyncMock()
    monkeypatch.setattr(conversations.event_bus, 'publish_to_user', publish)
    room_id = str(uuid4())
    sender, first_peer, other_peer, new_device = [str(uuid4()) for _ in range(4)]
    logical = str(uuid4())

    def envelope(recipient):
        return schemas.SendMessageRequest(logical_message_id=logical, recipient_device_id=recipient,
            ciphertext='opaque', nonce='A'*16, ratchet_session_id='group-fixture-session', message_number=1)

    async def send(targets, *, single=False):
        # Same unit of work as the API dependency: returning commits, raising rolls back.
        async with sessions.begin() as db:
            auth = (await db.get(User, 'owner'), await db.get(Device, sender))
            if single:
                return await conversations.send_message(room_id, envelope(targets[0]), auth, db)
            return await conversations.send_message_batch(room_id,
                schemas.SendMessageBatchRequest(messages=[envelope(target) for target in targets]), auth, db)

    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with sessions.begin() as db:
            people = ['owner','first','other']
            db.add_all([User(id=person, username=person, password_hash='fixture') for person in people])
            server_id = None
            if room_type == 'channel':
                await db.flush()
                server_id = str(uuid4())
                db.add(CommunityServer(id=server_id, name='channel fixture', owner_user_id='owner'))
                await db.flush()
            db.add(Conversation(id=room_id, type=room_type, status='accepted', server_id=server_id))
            await db.flush()
            db.add_all([ConversationMember(conversation_id=room_id, user_id=person) for person in people])
            for person, device in zip([*people, 'other'], [sender, first_peer, other_peer, new_device]):
                db.add(Device(device_id=device, user_id=person, device_name='fixture', status='approved',
                              identity_public_key='identity', device_public_key='public', device_key_signature='signature'))

        with pytest.raises(HTTPException) as incomplete:
            await send([first_peer], single=True)
        assert incomplete.value.status_code == 412
        with pytest.raises(HTTPException) as stale:
            await send([first_peer, other_peer])
        assert stale.value.status_code == 412
        async with sessions() as db:
            assert await db.scalar(select(func.count()).select_from(Message)) == 0
        publish.assert_not_awaited()

        recipients = [first_peer, other_peer, new_device]
        sent = await send(recipients)
        assert {message.recipient_device_id for message in sent.messages} == set(recipients)
        assert publish.await_count == 3
        publish.reset_mock()
        replay = await send(recipients)
        assert [message.message_id for message in replay.messages] == [message.message_id for message in sent.messages]
        one_replay = await send([first_peer], single=True)
        assert one_replay.message_id == sent.messages[0].message_id
        publish.assert_not_awaited()
    finally:
        await engine.dispose()

@pytest.mark.asyncio
@pytest.mark.parametrize('room_type', ['direct', 'group', 'channel'])
async def test_single_message_with_one_recipient_device(monkeypatch, room_type):
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(conversations, 'allow_message_send', AsyncMock(return_value=True))
    publish = AsyncMock()
    monkeypatch.setattr(conversations.event_bus, 'publish_to_user', publish)
    room_id, sender, recipient = (str(uuid4()) for _ in range(3))
    message = schemas.SendMessageRequest(logical_message_id=str(uuid4()), recipient_device_id=recipient,
        ciphertext='fixture', nonce='A' * 16, ratchet_session_id='single-fixture-session', message_number=1)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with sessions.begin() as db:
            room = Conversation(id=room_id, type=room_type, status='accepted')
            for person, device_id in [('owner', sender), ('peer', recipient)]:
                db.add(User(id=person, username=person, password_hash='unused'))
                db.add(Device(device_id=device_id, user_id=person, device_name='fixture', status='approved',
                              identity_public_key='identity', device_public_key='public', device_key_signature='signature'))
                db.add(ConversationMember(conversation_id=room_id, user_id=person))
            if room_type == 'channel':
                room.server_id = str(uuid4())
                db.add(CommunityServer(id=room.server_id, name='fixture', owner_user_id='owner'))
            db.add(room)
        async with sessions() as db:
            auth = (await db.get(User, 'owner'), await db.get(Device, sender))
            sent = await conversations.send_message(room_id, message, auth, db)
            replay = await conversations.send_message(room_id, message, auth, db)
            assert replay.message_id == sent.message_id
            assert sent.recipient_device_id == recipient
            assert await db.scalar(select(func.count()).select_from(Message)) == 1
        publish.assert_awaited_once()
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_secret_delivery_checks_enrollment_and_each_device_gate(monkeypatch):
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    monkeypatch.setattr(conversations, 'allow_message_send', AsyncMock(return_value=True))
    monkeypatch.setattr(conversations.event_bus, 'publish_to_user', AsyncMock())
    sender, recipient = [Device(device_id=str(uuid4()), user_id=str(uuid4()), device_name='fixture',
                               identity_public_key='public', status='approved') for _ in range(2)]
    room = Conversation(id=str(uuid4()), type='direct', status='accepted')
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            for device in (sender, recipient):
                db.add(User(id=device.user_id, username=device.user_id, password_hash='unused'))
                db.add(device)
                db.add(ConversationMember(conversation_id=room.id, user_id=device.user_id))
            db.add(room)
            await db.commit()
            actor = await db.get(User, sender.user_id), sender
            def envelope(kind):
                return schemas.SendMessageRequest(logical_message_id=str(uuid4()), recipient_device_id=recipient.device_id,
                    message_type=kind, encrypted_file_id=str(uuid4()) if kind=='secret_file' else None,
                    ciphertext='opaque', nonce='A'*16, ratchet_session_id='test-secret-message', message_number=1)
            for kind in ('secret_text', 'secret_file'):
                with pytest.raises(HTTPException) as blocked:
                    await conversations.send_message(room.id, envelope(kind), actor, db)
                assert blocked.value.status_code == 403
            sender.secret_gate_public_key, sender.secret_gate_key_signature = 'public', 'signature'
            with pytest.raises(HTTPException) as missing_board:
                await conversations.send_message(room.id, envelope('secret_text'), actor, db)
            assert missing_board.value.status_code == 403
            sender.arduino_pin_key_wrapped = 'fixture'
            await db.flush()
            with pytest.raises(HTTPException) as missing_peer_gate:
                await conversations.send_message(room.id, envelope('secret_text'), actor, db)
            assert missing_peer_gate.value.status_code == 412
            assert await db.scalar(select(func.count()).select_from(Message)) == 0
            recipient.secret_gate_public_key, recipient.secret_gate_key_signature = 'public', 'signature'
            await db.flush()
            sent = await conversations.send_message(room.id, envelope('secret_text'), actor, db)
            assert sent.message_type == 'secret_text'
    finally:
        await engine.dispose()
