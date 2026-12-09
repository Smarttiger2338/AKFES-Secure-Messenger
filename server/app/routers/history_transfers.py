import base64
import binascii
import hmac
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import Field, UUID4, field_validator
from sqlalchemy import delete, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.device_approval import lock_account
from app.core.roles import require_control_plane
from app.core.security import get_current_user
from app.models.device import Device
from app.models.history_transfer import HistoryTransfer, HistoryTransferItem as Item
from app.models.message import Message
from app.models.schemas import StrictRequest
from app.routers.conversations import utc_iso
from app.services.conversation_policy import require_conversation_access, require_send_access


router = APIRouter(dependencies=[Depends(require_control_plane)])
WRITE_WINDOW = timedelta(hours=24)
MAX_SLOTS = 128
MAX_ITEMS = 100_000
MAX_STORED_BYTES = 256 * 1024 * 1024
MAX_ENVELOPE_BYTES = 32 * 1024


class ConfirmHistoryKey(StrictRequest):
    key_tag: str = Field(min_length=64, max_length=64, pattern=r'^[0-9a-f]{64}$')


class ReceiveHistory(ConfirmHistoryKey):
    transfer_id: UUID4


class EncryptedItem(StrictRequest):
    message_id: UUID
    nonce: bytes = Field(min_length=12, max_length=12)
    ciphertext: bytes = Field(min_length=17, max_length=MAX_ENVELOPE_BYTES)

    @field_validator('nonce', 'ciphertext', mode='before')
    @classmethod
    def decode_base64(cls, value):
        if not isinstance(value, str) or len(value) > 4 * ((MAX_ENVELOPE_BYTES + 2) // 3):
            raise ValueError('Expected a bounded base64 string')
        try:
            raw = base64.b64decode(value, validate=True)
        except (ValueError, binascii.Error):
            raise ValueError('Invalid base64') from None
        if base64.b64encode(raw).decode('ascii') != value:
            raise ValueError('Invalid base64 padding')
        return raw


class WriteHistory(ConfirmHistoryKey):
    target_device_id: UUID
    items: list[EncryptedItem] = Field(min_length=1, max_length=25)


def available_devices(user_id, device_ids):
    return select(Device.device_id, Device.session_version).where(
        Device.user_id == user_id, Device.device_id.in_(device_ids),
        Device.status == 'approved', Device.revoked_at.is_(None),
    ).order_by(Device.device_id)


def unavailable():
    return HTTPException(404, 'History transfer unavailable')


@router.post('', status_code=201)
async def receive_history(body: ReceiveHistory, current: tuple = Depends(get_current_user),
                          db: AsyncSession = Depends(get_db)):
    user, device = current
    await lock_account(db, user)
    approved = dict((await db.execute(available_devices(user.id, [device.device_id]).with_for_update())).all())
    if approved.get(device.device_id) != device.session_version:
        raise unavailable()
    key = str(body.transfer_id)
    now = datetime.now(timezone.utc)
    slot = await db.get(HistoryTransfer, key)
    if slot is not None and (slot.user_id != user.id or slot.target_device_id != device.device_id
                             or not hmac.compare_digest(slot.key_tag, body.key_tag)):
        raise unavailable()
    if slot is None:
        await db.execute(delete(HistoryTransfer).where(
            HistoryTransfer.user_id == user.id, HistoryTransfer.expires_at <= now,
            HistoryTransfer.item_count == 0))
        slots = await db.scalar(select(func.count()).select_from(HistoryTransfer).where(HistoryTransfer.user_id == user.id))
        if slots >= MAX_SLOTS:
            raise HTTPException(409, 'History transfer slot limit reached')
        slot = HistoryTransfer(id=key, user_id=user.id, target_device_id=device.device_id, key_tag=body.key_tag)
        db.add(slot)
    slot.expires_at = now + WRITE_WINDOW
    try:
        await db.commit()
    except IntegrityError:
        # Two different accounts may have proposed the same id.
        await db.rollback()
        raise unavailable() from None
    return {'transfer_id': key, 'expires_at': utc_iso(slot.expires_at)}


@router.put('/{transfer_id}/rooms/{room_id}')
async def write_history(transfer_id: UUID, room_id: UUID, body: WriteHistory,
                        current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    user, device = current
    await lock_account(db, user)
    slot = await db.get(HistoryTransfer, str(transfer_id))
    if (slot is None or slot.user_id != user.id or slot.target_device_id != str(body.target_device_id)
            or slot.target_device_id == device.device_id or not hmac.compare_digest(slot.key_tag, body.key_tag)):
        raise unavailable()
    devices = dict((await db.execute(available_devices(user.id, [device.device_id, slot.target_device_id])
                                     .with_for_update())).all())
    if devices.get(device.device_id) != device.session_version or slot.target_device_id not in devices:
        raise unavailable()
    if slot.source_device_id is not None and slot.source_device_id != device.device_id:
        raise HTTPException(409, 'This transfer is paired with a different source device')
    expiry = slot.expires_at if slot.expires_at.tzinfo else slot.expires_at.replace(tzinfo=timezone.utc)
    if expiry <= datetime.now(timezone.utc):
        raise HTTPException(410, 'Reopen the transfer code on the receiving device')

    room = str(room_id)
    await require_send_access(db, room, user.id)
    message_ids = {str(item.message_id) for item in body.items}
    # An imported original can move again only from the device that received it.
    received = select(Item.message_id).join(HistoryTransfer, HistoryTransfer.id == Item.transfer_id).where(
        HistoryTransfer.user_id == user.id, HistoryTransfer.target_device_id == device.device_id,
        Item.conversation_id == room, Item.message_id.in_(message_ids))
    query = select(Message.id, Message.sender_device_id, Message.logical_message_id).where(
        Message.conversation_id == room, Message.id.in_(message_ids), Message.message_type.in_(['text', 'file']),
        or_(Message.sender_device_id == device.device_id, Message.recipient_device_id == device.device_id,
            Message.id.in_(received)))
    originals = {row.id: (row.sender_device_id, row.logical_message_id) for row in (await db.execute(query))}
    if originals.keys() != message_ids:
        raise HTTPException(403, 'Only ordinary messages available to the sending device can be transferred')

    existing = set((await db.execute(select(Item.sender_device_id, Item.logical_message_id).where(
        Item.transfer_id == slot.id, Item.conversation_id == room,
        Item.logical_message_id.in_([logical for _, logical in originals.values()])))).all())
    additions = []
    for envelope in body.items:
        message_id = str(envelope.message_id)
        identity = originals[message_id]
        if identity in existing:
            continue
        existing.add(identity)
        additions.append(Item(transfer_id=slot.id, message_id=message_id, conversation_id=room,
                              sender_device_id=identity[0], logical_message_id=identity[1],
                              nonce=envelope.nonce, ciphertext=envelope.ciphertext))
    if additions:
        count, size = (await db.execute(select(func.sum(HistoryTransfer.item_count), func.sum(HistoryTransfer.stored_bytes))
                                        .where(HistoryTransfer.user_id == user.id))).one()
        added_bytes = sum(len(item.ciphertext) + len(item.nonce) for item in additions)
        if count + len(additions) > MAX_ITEMS or size + added_bytes > MAX_STORED_BYTES:
            raise HTTPException(409, 'Account history transfer storage limit reached')
        slot.source_device_id = device.device_id
        slot.item_count += len(additions)
        slot.stored_bytes += added_bytes
        db.add_all(additions)
        try:
            await db.commit()
        except IntegrityError:
            await db.rollback()
            raise HTTPException(409, 'Conflicting encrypted history items') from None
    return {'stored': len(additions)}


@router.get('/{transfer_id}/rooms/{room_id}')
async def read_history(transfer_id: UUID, room_id: UUID, after: int = Query(default=0, ge=0, le=2**63-1),
                       limit: int = Query(default=50, ge=1, le=100), current: tuple = Depends(get_current_user),
                       db: AsyncSession = Depends(get_db)):
    user, device = current
    room = str(room_id)
    slot = await db.scalar(select(HistoryTransfer.id).where(
        HistoryTransfer.id == str(transfer_id), HistoryTransfer.user_id == user.id,
        HistoryTransfer.target_device_id == device.device_id))
    if slot is None:
        raise unavailable()
    await require_conversation_access(db, room, user.id, 'message')
    query = (select(Item.sequence, Item.message_id, Item.logical_message_id, Item.sender_device_id,
                    Item.nonce, Item.ciphertext, Message.created_at, Message.message_type, Device.user_id)
             .join(Message, Message.id == Item.message_id)
             .join(Device, Device.device_id == Item.sender_device_id)
             .where(Item.transfer_id == slot, Item.conversation_id == room, Item.sequence > after,
                    Message.message_type.in_(['text', 'file']))
             .order_by(Item.sequence).limit(limit + 1))
    rows = (await db.execute(query)).all()
    items = [{'message_id': row.message_id, 'logical_message_id': row.logical_message_id, 'conversation_id': room,
              'sender_device_id': row.sender_device_id, 'sender_user_id': row.user_id, 'message_type': row.message_type,
              'created_at': utc_iso(row.created_at), 'encrypted_file_id': None,
              'nonce': base64.b64encode(row.nonce).decode('ascii'),
              'ciphertext': base64.b64encode(row.ciphertext).decode('ascii')} for row in rows[:limit]]
    return {'items': items, 'next_cursor': str(rows[limit - 1].sequence) if len(rows) > limit else None}
