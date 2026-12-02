from datetime import datetime, timedelta, timezone
from uuid import UUID

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base
from app.models import Conversation, ConversationMember, Device, Message, User
from app.models.schemas import ConversationReadRequest, ConversationSettingsRequest
from app.routers import conversations as api

ROOM = 'cursor-test'
START = datetime(2025, 1, 1, tzinfo=timezone.utc)


def identifier(value):
    return str(UUID(int=value))


def envelope(envelope_id, logical, sender, recipient, offset=0, room=ROOM):
    return Message(id=identifier(envelope_id), logical_message_id=identifier(logical),
                   conversation_id=room, sender_device_id=sender, recipient_device_id=recipient,
                   created_at=START + timedelta(seconds=offset), ciphertext='encrypted', nonce='nonce')


@pytest_asyncio.fixture
async def inbox():
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            bob = User(id='bob', username='bob', password_hash='test')
            alice = User(id='alice', username='alice', password_hash='test')
            devices = [Device(device_id=name, user_id=user.id, identity_public_key='key',
                              device_name=name, status='approved')
                       for name, user in [('laptop', bob), ('phone', bob), ('sender', alice)]]
            db.add_all([bob, alice, Conversation(id=ROOM, type='direct', status='accepted'),
                        Conversation(id='other', type='direct', status='accepted')])
            await db.flush()
            db.add_all([*devices, ConversationMember(user_id=bob.id, conversation_id=ROOM),
                        ConversationMember(user_id=alice.id, conversation_id=ROOM)])
            await db.commit()
            yield db, (bob, devices[0]), (bob, devices[1]), (alice, devices[2])
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_conversation_list_reads_only_member_summary_fields(inbox):
    db, laptop, _, sender = inbox
    alice = sender[0]
    alice.nickname = 'Alice'
    membership = await db.get(ConversationMember, (ROOM, alice.id))
    membership.role = 'owner'
    await db.commit()

    columns = []
    def capture_member_columns(conn, cursor, statement, parameters, context, executemany):
        if 'JOIN users ON' in statement:
            columns.append({field[0] for field in cursor.description})

    engine = db.bind.sync_engine
    event.listen(engine, 'after_cursor_execute', capture_member_columns)
    try:
        result = await api.list_conversations(current=laptop, db=db)
    finally:
        event.remove(engine, 'after_cursor_execute', capture_member_columns)

    assert columns == [{'conversation_id', 'user_id', 'username', 'nickname', 'share_read_receipts',
                        'role', 'last_read_at', 'last_read_logical_message_id'}]
    room, = result.conversations
    assert [(m.user_id, m.nickname, m.role) for m in room.members] == [
        ('alice', 'Alice', 'owner'), ('bob', 'bob', 'member')]
    assert room.peer.user_id == 'alice'
    assert room.peer.nickname == 'Alice'


@pytest.mark.asyncio
async def test_partial_read_ties_devices_stale_updates_and_receipt_privacy(inbox, monkeypatch):
    db, laptop, phone, sender = inbox
    published = []

    async def capture(target, event):
        published.append((target, event))

    monkeypatch.setattr(api.event_bus, 'publish_to_user', capture)
    # Envelope ID and delivery order differ between devices, including an older
    # client that sent the second device's copy much later.
    db.add_all([envelope(500, 1, 'sender', 'laptop'), envelope(300, 2, 'sender', 'laptop'),
                envelope(400, 3, 'sender', 'laptop', 1), envelope(100, 1, 'sender', 'phone', 5),
                envelope(101, 2, 'sender', 'phone'), envelope(102, 3, 'sender', 'phone', 1),
                envelope(900, 4, 'laptop', 'phone', 10), envelope(901, 5, 'sender', 'phone', room='other')])
    await db.commit()

    async def mark(device, envelope_id):
        return await api.mark_conversation_read(ROOM, ConversationReadRequest(message_id=identifier(envelope_id)),
                                                current=device, db=db)

    async def summary(device):
        return (await api.list_conversations(current=device, db=db)).conversations[0]

    assert (await summary(laptop)).unread_count == 3
    page = await api.get_messages(ROOM, limit=20, current=phone, db=db)
    assert [m.logical_message_id for m in page.messages][:3] == [identifier(i) for i in (1, 2, 3)]
    assert page.messages[0].created_at == START.isoformat()
    assert (await mark(phone, 100)).unread_count == 2
    assert (await summary(laptop)).unread_count == 2
    peer = await summary(sender)
    assert peer.supports_read_marker
    assert (peer.peer_last_read_at, peer.peer_last_read_logical_message_id) == (START.isoformat(), identifier(1))
    assert {target for target, _ in published} == {'alice', 'bob'}

    laptop[0].share_read_receipts = False
    await db.commit()
    published.clear()
    assert (await mark(laptop, 300)).unread_count == 1
    assert (await mark(phone, 100)).unread_count == 1  # Delayed read must not rewind the cursor.
    assert [target for target, _ in published] == ['bob']
    assert published[0][1]['read_logical_message_id'] == identifier(2)
    hidden = await summary(sender)
    assert hidden.peer_last_read_at is None and hidden.peer_last_read_logical_message_id is None
    settings = await api.update_conversation_settings(ROOM, ConversationSettingsRequest(muted=True),
                                                      current=phone, db=db)
    assert settings.muted and settings.unread_count == 1
    for invalid in (100, 900, 901):  # Other device, outgoing, other conversation.
        with pytest.raises(HTTPException) as denied:
            await mark(laptop, invalid)
        assert denied.value.status_code == 400
    with pytest.raises(HTTPException):
        await mark(phone, 900)  # A sync envelope from the reader's other device.
    assert (await summary(laptop)).unread_count == 1
    assert (await mark(laptop, 400)).unread_count == 0
    assert (await mark(phone, 102)).unread_count == 0


@pytest.mark.asyncio
async def test_history_paginates_logical_messages_before_limiting_fanout(inbox):
    db, laptop, phone, sender = inbox
    for i in range(30):
        db.add(Device(device_id=f'device-{i}', user_id=phone[0].id, identity_public_key='key',
                      device_name='test', status='approved'))
    await db.flush()
    for i in range(30):
        db.add(envelope(200 + i, 2, 'sender', f'device-{i}', 1))
    db.add_all([envelope(600, 1, 'sender', 'phone'), envelope(601, 3, 'sender', 'phone', 2)])
    await db.commit()
    page = await api.get_messages(ROOM, limit=1, current=sender, db=db)
    seen = []
    while True:
        assert len(page.messages) == 1
        seen.append(page.messages[0].logical_message_id)
        if not page.has_more:
            break
        assert len(seen) <= 3
        page = await api.get_messages(ROOM, limit=1, before=page.messages[0].message_id, current=sender, db=db)
    assert seen == [identifier(i) for i in (3, 2, 1)]
    # A client resuming with a previous server version's alternate copy still
    # gets the preceding logical message; copies are never repeated across pages.
    older = await api.get_messages(ROOM, limit=2, before=identifier(222), current=sender, db=db)
    assert [m.logical_message_id for m in older.messages] == [identifier(1)]
    assert not older.has_more
    with pytest.raises(HTTPException) as denied:
        await api.get_messages(ROOM, limit=2, before=identifier(222), current=phone, db=db)
    assert denied.value.status_code == 400
    summary = (await api.list_conversations(current=laptop, db=db)).conversations[0]
    assert summary.unread_count == 0 and summary.last_message is None


@pytest.mark.asyncio
async def test_upgrade_preserves_existing_timestamp_only_receipts(inbox, monkeypatch):
    from sqlalchemy import text
    from app.core import database

    db, laptop, _, _ = inbox
    engine = db.bind
    assert engine is not None
    db.add_all([envelope(701, 1, 'sender', 'laptop'), envelope(702, 2, 'sender', 'laptop', 1)])
    member = await db.get(ConversationMember, (ROOM, laptop[0].id))
    member.last_read_at = START
    await db.commit()
    # Recreate the previous release's schema and run the real migration twice.
    async with engine.begin() as conn:
        await conn.execute(text('ALTER TABLE conversation_members DROP COLUMN last_read_logical_message_id'))
    monkeypatch.setattr(database, 'engine', engine)
    await database.init_db()
    await database.init_db()
    await db.refresh(member)
    assert member.last_read_logical_message_id is None
    summary = (await api.list_conversations(current=laptop, db=db)).conversations[0]
    assert summary.unread_count == 1
    # A delayed modern read at exactly the legacy timestamp cannot narrow it.
    response = await api.mark_conversation_read(ROOM, ConversationReadRequest(message_id=identifier(701)),
                                                current=laptop, db=db)
    assert response.last_read_at == START.isoformat() and response.unread_count == 1
    await db.refresh(member)
    assert member.last_read_logical_message_id is None
