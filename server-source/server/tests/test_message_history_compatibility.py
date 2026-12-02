import os
os.environ.setdefault("DEBUG", "true")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("AUTO_CREATE_SCHEMA", "true")

from datetime import datetime, timedelta, timezone
import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from app.core.database import Base
from app.models.user import User
from app.models.device import Device
from app.models.conversation import Conversation, ConversationMember
from app.models.message import Message
from app.routers.conversations import get_messages


@pytest.mark.asyncio
async def test_page_bootstrap_is_device_scoped_and_old_clients_keep_their_cursor():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with sessions() as db:
            sender = User(id="sender", username="history_sender", password_hash="unused")
            recipient = User(id="recipient", username="history_recipient", password_hash="unused")
            outsider = User(id="outsider", username="history_outsider", password_hash="unused")
            device = Device(device_id="target", user_id=recipient.id, identity_public_key="key", device_name="iPhone", status="approved")
            db.add_all([sender, recipient, outsider, device,
                Conversation(id="conversation", type="direct", status="accepted"),
                ConversationMember(conversation_id="conversation", user_id=sender.id),
                ConversationMember(conversation_id="conversation", user_id=recipient.id)])
            now = datetime.now(timezone.utc)
            for i in range(120):
                db.add(Message(id=f"message-{i:03d}", logical_message_id=f"logical-{i:03d}",
                    conversation_id="conversation", sender_device_id="source", recipient_device_id="target",
                    ciphertext="encrypted", nonce="nonce", e2ee_version=4, signed_prekey_id=1,
                    message_type="text", ratchet_session_id=f"session-{i//32}", message_number=i%32,
                    ephemeral_public_key="public" if i%32==0 else None, created_at=now+timedelta(seconds=i)))
            db.add(Message(id="other-device", logical_message_id="private-other-device",
                conversation_id="conversation", sender_device_id="source", recipient_device_id="other-target",
                ciphertext="not-for-current-device", nonce="nonce", e2ee_version=4, signed_prekey_id=1,
                message_type="text", ratchet_session_id="session-3", message_number=0,
                ephemeral_public_key="other-public", created_at=now))
            await db.commit()
            page = await get_messages("conversation", limit=5, include_session_starts=True, current=(recipient, device), db=db)
            assert [m.message_id for m in page.messages] == [f"message-{i:03d}" for i in range(115,120)]
            assert [m.message_id for m in page.session_starts] == ["message-096"]
            assert page.has_more
            legacy = await get_messages("conversation", limit=5, current=(recipient, device), db=db)
            assert legacy.messages == page.messages and legacy.session_starts == []
            older = await get_messages("conversation", limit=100, before=page.messages[0].message_id,
                include_session_starts=True, current=(recipient, device), db=db)
            assert len(older.messages) == 100 and older.has_more
            assert not set(m.message_id for m in page.messages) & set(m.message_id for m in older.messages)
            assert all(m.recipient_device_id == "target" for m in older.session_starts)
            first = await get_messages("conversation", limit=100, before=older.messages[0].message_id,
                include_session_starts=True, current=(recipient, device), db=db)
            assert len(first.messages) == 15 and not first.has_more
            with pytest.raises(HTTPException) as denied:
                await get_messages("conversation", limit=5, include_session_starts=True, current=(outsider, device), db=db)
            assert denied.value.status_code == 403
    finally:
        await engine.dispose()
