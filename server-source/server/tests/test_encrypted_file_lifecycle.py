import os
from io import BytesIO
from unittest.mock import AsyncMock
from datetime import datetime, timedelta, timezone

os.environ.setdefault("DEBUG", "true")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("AUTO_CREATE_SCHEMA", "true")

import pytest
from fastapi import HTTPException, UploadFile
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from app.core.database import Base
from app.models.conversation import Conversation, ConversationMember
from app.models.device import Device
from app.models.file import EncryptedFile
from app.models.user import User
from app.routers.conversations import prepare_encrypted_file
from app.routers import files
from app.routers.files import cleanup_stale_pending, discard_pending_file


@pytest.mark.asyncio
async def test_commit_transition_wins_over_late_discard(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "FILES_DIR", str(tmp_path))
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with sessions() as db:
            user = User(id="user", username="file_user", password_hash="unused")
            device = Device(device_id="device", user_id=user.id, identity_public_key="identity", device_name="Device", status="approved")
            db.add_all([user, device, Conversation(id="conversation", type="direct")])
            row = EncryptedFile(id="00000000-0000-0000-0000-000000000001", conversation_id="conversation", sender_device_id=device.device_id, stored_name="00000000-0000-0000-0000-000000000001.akfenc", size_bytes=4, storage_state="pending")
            db.add(row)
            await db.commit()
            blob = tmp_path / row.stored_name
            blob.write_bytes(b"test")

            committed = await prepare_encrypted_file(db, row.conversation_id, device.device_id, row.id)
            assert committed is not None and committed.storage_state == "ready"
            await db.commit()
            with pytest.raises(HTTPException) as denied:
                await discard_pending_file(row.id, current=(user, device), db=db)
            assert denied.value.status_code == 409
            assert blob.read_bytes() == b"test"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_discard_and_cleanup_only_remove_pending_files(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "FILES_DIR", str(tmp_path))
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with sessions() as db:
            user = User(id="user", username="cleanup_user", password_hash="unused")
            device = Device(device_id="device", user_id=user.id, identity_public_key="identity", device_name="Device", status="approved")
            db.add_all([user, device, Conversation(id="conversation", type="direct")])
            discard = EncryptedFile(id="00000000-0000-0000-0000-000000000002", conversation_id="conversation", sender_device_id=device.device_id, stored_name="00000000-0000-0000-0000-000000000002.akfenc", size_bytes=4, storage_state="pending")
            stale = EncryptedFile(id="00000000-0000-0000-0000-000000000003", conversation_id="conversation", sender_device_id=device.device_id, stored_name="00000000-0000-0000-0000-000000000003.akfenc", size_bytes=4, storage_state="pending", created_at=datetime.now(timezone.utc)-timedelta(hours=2))
            ready = EncryptedFile(id="00000000-0000-0000-0000-000000000004", conversation_id="conversation", sender_device_id=device.device_id, stored_name="00000000-0000-0000-0000-000000000004.akfenc", size_bytes=4, storage_state="ready", created_at=datetime.now(timezone.utc)-timedelta(hours=2))
            db.add_all([discard, stale, ready])
            await db.commit()
            for row in (discard, stale, ready):
                (tmp_path / row.stored_name).write_bytes(b"test")

            await discard_pending_file(discard.id, current=(user, device), db=db)
            assert not (tmp_path / discard.stored_name).exists()
            # A worker that already claimed the row can safely resume before
            # or after unlinking, even when the upload is less than an hour old.
            interrupted = EncryptedFile(id="interrupted", conversation_id="conversation",
                sender_device_id=device.device_id, stored_name="interrupted.akfenc", size_bytes=4,
                storage_state="discarding")
            db.add(interrupted)
            await db.commit()
            assert await files._user_usage(db, user.id) == (12, 16)
            await cleanup_stale_pending(db)
            states = dict((await db.execute(select(EncryptedFile.id, EncryptedFile.storage_state))).all())
            assert states == {ready.id: 'ready', discard.id: 'discarded', stale.id: 'discarded', interrupted.id: 'discarded'}
            assert await files._user_usage(db, user.id) == (4, 16)
            assert not (tmp_path / stale.stored_name).exists()
            assert (tmp_path / ready.stored_name).read_bytes() == b"test"
    finally:
        await engine.dispose()

@pytest.mark.asyncio
async def test_daily_upload_bytes_follow_the_account_for_24_hours(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, 'FILES_DIR', str(tmp_path))
    monkeypatch.setattr(settings, 'FILES_ENABLED', True)
    monkeypatch.setattr(settings, 'FILE_MIN_FREE_BYTES', 0)
    monkeypatch.setattr(settings, 'MAX_FILE_BYTES', 4)
    monkeypatch.setattr(settings, 'FILE_USER_QUOTA_BYTES', 4)
    monkeypatch.setattr(settings, 'FILE_DAILY_UPLOAD_BYTES', 6)
    monkeypatch.setattr(files, 'allow_file_upload', AsyncMock(return_value=True))
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with sessions() as db:
            owner = User(id='owner', username='owner', password_hash='unused')
            peer = User(id='peer', username='peer', password_hash='unused')
            devices = [Device(device_id=label, user_id=owner.id, identity_public_key='identity',
                              device_name=label, status='approved') for label in ('phone', 'desktop')]
            room = Conversation(id='room', type='direct', status='accepted')
            db.add_all([owner, peer, room, *devices])
            db.add_all([ConversationMember(conversation_id=room.id, user_id=user.id) for user in (owner, peer)])
            await db.commit()

            async def upload(device_id, data):
                async with sessions() as request_db:
                    auth = (await request_db.get(User, 'owner'), await request_db.get(Device, device_id))
                    part = UploadFile(file=BytesIO(data))
                    try:
                        return await files.upload_encrypted_file('room', part, auth, request_db)
                    finally:
                        await part.close()

            first = await upload('phone', b'abc')
            # Only the uploading device can retire a pending upload.
            await discard_pending_file(first['file_id'], (owner, devices[1]), db)
            assert await files._user_usage(db, owner.id) == (3, 3)
            await discard_pending_file(first['file_id'], (owner, devices[0]), db)
            await discard_pending_file(first['file_id'], (owner, devices[0]), db)
            assert await files._user_usage(db, owner.id) == (0, 3)
            assert await files._user_usage(db, peer.id) == (0, 0)
            await upload('desktop', b'de')
            with pytest.raises(HTTPException) as over_quota:
                await upload('desktop', b'fg')
            assert over_quota.value.status_code == 413
            assert await files._user_usage(db, owner.id) == (2, 5)
            await upload('desktop', b'f')
            assert await files._user_usage(db, owner.id) == (3, 6)
            with pytest.raises(HTTPException) as at_quota:
                await upload('phone', b'g')
            assert at_quota.value.status_code == 429

            retired = await db.get(EncryptedFile, first['file_id'])
            retired.created_at = datetime.now(timezone.utc) - timedelta(hours=25)
            await db.commit()
            await cleanup_stale_pending(db)
            assert await db.get(EncryptedFile, first['file_id']) is None
            assert await files._user_usage(db, owner.id) == (3, 3)
            await upload('phone', b'g')
            assert await files._user_usage(db, owner.id) == (4, 4)
    finally:
        await engine.dispose()
