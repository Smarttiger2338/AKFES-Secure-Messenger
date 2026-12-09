import hashlib
import uuid
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from sqlalchemy import and_, case, delete, func, or_, select, tuple_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.audit import record_security_event
from app.core.config import settings
from app.core.database import get_db
from app.core.roles import require_control_plane
from app.core.security import get_current_user
from app.core.rate_limit import allow_conversation_request, allow_conversation_target, allow_message_send
from app.models import schemas
from app.models.conversation import Conversation, ConversationMember
from app.models.social import CommunityServer, Friendship
from app.models.friend_invite import FriendInvite
from app.services.friend_invites import eligible_inviter
from app.models.device import Device
from app.models.message import Message
from app.models.file import EncryptedFile
from app.models.key import PreKeyClaimLease
from app.models.user import User
from app.realtime import event_bus
from app.push import schedule_push
from app.services.conversation_policy import require_conversation_access, require_send_access, transition_conversation

router=APIRouter()

async def require_membership(db:AsyncSession,conversation_id:str,user_id:str,*,accepted:bool=True)->None:
    # Compatibility shim for older internal callers. New callers must name the
    # intended action so policy cannot silently become less strict.
    await require_conversation_access(db,conversation_id,user_id,'message' if accepted else 'settings')

async def recipient_for_message(db:AsyncSession,conversation_id:str,sender_user_id:str,sender_device_id:str,recipient_device_id:str)->tuple[Device,str]:
    device=(await db.execute(select(Device).where(Device.device_id==recipient_device_id,Device.revoked_at.is_(None),Device.status=='approved'))).scalar_one_or_none()
    if device is None: raise HTTPException(404,'Recipient device not found')
    if device.device_id==sender_device_id: raise HTTPException(400,'Recipient must be a different device')
    # Envelopes for another approved device belonging to the sender provide
    # E2EE history synchronization without exposing plaintext to the server.
    if device.user_id==sender_user_id: return device,device.user_id
    member=(await db.execute(select(ConversationMember.user_id).where(ConversationMember.conversation_id==conversation_id,ConversationMember.user_id==device.user_id))).scalar_one_or_none()
    if member is None: raise HTTPException(403,'Recipient device is not in this conversation')
    return device,device.user_id

def utc_iso(value:datetime | None)->str | None:
    if value is None:return None
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()

def message_response(m:Message,created_at:datetime|None=None)->schemas.MessageResponse:
    return schemas.MessageResponse(message_id=m.id,logical_message_id=m.logical_message_id,conversation_id=m.conversation_id,
        sender_device_id=m.sender_device_id,recipient_device_id=m.recipient_device_id,ciphertext=m.ciphertext,nonce=m.nonce,
        e2ee_version=m.e2ee_version,signed_prekey_id=m.signed_prekey_id,one_time_prekey_id=m.one_time_prekey_id,
        message_number=m.message_number,ratchet_session_id=m.ratchet_session_id,ephemeral_public_key=m.ephemeral_public_key,message_type=m.message_type,
        created_at=utc_iso(created_at or m.created_at))

async def persist_message(db:AsyncSession,*,conversation_id:str,sender_user_id:str,sender_device_id:str,body:schemas.SendMessageRequest,sent_at:datetime)->tuple[Message,str,bool]:
    recipient,recipient_user_id=await recipient_for_message(db,conversation_id,sender_user_id,sender_device_id,body.recipient_device_id)
    if body.message_number is not None:
        duplicate=(await db.execute(select(Message).where(Message.conversation_id==conversation_id,Message.sender_device_id==sender_device_id,
            Message.recipient_device_id==body.recipient_device_id,Message.ratchet_session_id==body.ratchet_session_id,Message.message_number==body.message_number).limit(1))).scalar_one_or_none()
        if duplicate:
            same=(duplicate.logical_message_id==body.logical_message_id and duplicate.ciphertext==body.ciphertext and duplicate.nonce==body.nonce and
                duplicate.message_type==body.message_type and duplicate.ephemeral_public_key==body.ephemeral_public_key and duplicate.one_time_prekey_id==body.one_time_prekey_id)
            if not same: raise HTTPException(409,'Ratchet message number conflicts with different ciphertext')
            return duplicate,recipient_user_id,False
    if body.message_type in {'secret_text', 'secret_file'} and not (
        recipient.secret_gate_public_key and recipient.secret_gate_key_signature
    ):
        raise HTTPException(412, 'Recipient device has not set up secret chat')
    if body.one_time_prekey_id is not None:
        lease=(await db.execute(select(PreKeyClaimLease).where(
            PreKeyClaimLease.requester_device_id==sender_device_id,
            PreKeyClaimLease.target_device_id==body.recipient_device_id,
            PreKeyClaimLease.prekey_id==body.one_time_prekey_id,
            PreKeyClaimLease.expires_at>datetime.now(timezone.utc),
        ))).scalar_one_or_none()
        if lease is None: raise HTTPException(409,'One-time prekey was not leased to this sender session')
    message=Message(id=str(uuid.uuid4()),logical_message_id=body.logical_message_id,conversation_id=conversation_id,sender_device_id=sender_device_id,
        recipient_device_id=body.recipient_device_id,ciphertext=body.ciphertext,nonce=body.nonce,e2ee_version=body.e2ee_version,
        signed_prekey_id=body.signed_prekey_id,one_time_prekey_id=body.one_time_prekey_id,message_number=body.message_number,ratchet_session_id=body.ratchet_session_id,
        ephemeral_public_key=body.ephemeral_public_key,message_type=body.message_type,created_at=sent_at)
    db.add(message); await db.flush(); await db.refresh(message)
    # A one-time prekey lease is idempotent while a session is being created.
    # Once the first envelope referencing that prekey is durably staged, the
    # lease is completed by deleting it, allowing a future *new* session to
    # consume another OTP instead of reusing the same one.
    if body.one_time_prekey_id is not None:
        await db.execute(delete(PreKeyClaimLease).where(
            PreKeyClaimLease.requester_device_id==sender_device_id,
            PreKeyClaimLease.target_device_id==body.recipient_device_id,
            PreKeyClaimLease.prekey_id==body.one_time_prekey_id,
        ))
    return message,recipient_user_id,True

async def prepare_encrypted_file(db:AsyncSession,conversation_id:str,sender_device_id:str,file_id:str|None)->EncryptedFile|None:
    if file_id is None:return None
    row=(await db.execute(update(EncryptedFile).where(
        EncryptedFile.id==file_id,EncryptedFile.conversation_id==conversation_id,
        EncryptedFile.sender_device_id==sender_device_id,EncryptedFile.storage_state.in_({'pending','ready'})
    ).values(storage_state='ready').returning(EncryptedFile))).scalar_one_or_none()
    if row is None:raise HTTPException(409,'Encrypted file is unavailable for this message')
    return row

def logical_sent_at(conversation_id, sender_device_id, logical_id):
    # All device copies have one position, even for older clients that uploaded
    # each envelope in a separate request.
    return (select(func.min(Message.created_at)).where(
        Message.conversation_id == conversation_id, Message.sender_device_id == sender_device_id,
        Message.logical_message_id == logical_id,
    ).correlate_except(Message).scalar_subquery())


async def send_timestamp(db, conversation_id: str, sender: str, logical_id: str) -> datetime:
    previous = await db.scalar(select(logical_sent_at(conversation_id, sender, logical_id)))
    return previous or datetime.now(timezone.utc)


def device_timeline(conversation_ids: list[str], device_id: str):
    # Collapse fan-out before pagination. A group conversation can have many
    # more than eight recipient envelopes for a single outgoing message. Take
    # the timestamp across all copies, but return only this device's envelope.
    visible = or_(Message.sender_device_id == device_id, Message.recipient_device_id == device_id)
    visible_id = func.min(case((visible, Message.id)))
    return (select(Message.conversation_id, Message.sender_device_id, Message.logical_message_id,
                   visible_id.label('message_id'), func.min(Message.created_at).label('sent_at'))
            .where(Message.conversation_id.in_(conversation_ids))
            .group_by(Message.conversation_id, Message.sender_device_id, Message.logical_message_id)
            .having(visible_id.is_not(None)).subquery())


def beyond_read_cursor(sent_at, logical_id):
    member = ConversationMember
    return or_(member.last_read_at.is_(None), member.last_read_at < sent_at,
               and_(member.last_read_at == sent_at, member.last_read_logical_message_id < logical_id))


async def unread_counts(db, timeline, user_id: str) -> dict[str, int]:
    item = timeline.c
    rows = await db.execute(select(item.conversation_id, func.count()).select_from(timeline)
        .join(ConversationMember, and_(ConversationMember.conversation_id == item.conversation_id,
                                      ConversationMember.user_id == user_id))
        .where(item.sender_device_id.not_in(select(Device.device_id).where(Device.user_id == user_id)),
               beyond_read_cursor(item.sent_at, item.logical_message_id))
        .group_by(item.conversation_id))
    return dict(rows.all())


@router.get('',response_model=schemas.ConversationListResponse)
async def list_conversations(current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane(); user,device=current
    rooms = (await db.execute(select(
        Conversation.id, Conversation.type, Conversation.title, Conversation.server_id,
        Conversation.status, Conversation.requested_by_user_id, CommunityServer.name.label('server_name'),
        ConversationMember.pinned, ConversationMember.muted, ConversationMember.archived)
        .select_from(Conversation)
        .join(ConversationMember, ConversationMember.conversation_id == Conversation.id)
        .outerjoin(CommunityServer, CommunityServer.id == Conversation.server_id)
        .where(ConversationMember.user_id == user.id, Conversation.status != 'rejected'))).all()
    conversation_ids = [room.id for room in rooms]
    if not conversation_ids:return schemas.ConversationListResponse(conversations=[])

    # A user can appear in many rooms. Keep their profile images and other
    # private account fields out of the repeated membership rows.
    member_rows = await db.execute(
        select(ConversationMember.conversation_id, ConversationMember.user_id, User.username, User.nickname,
               User.share_read_receipts, ConversationMember.role, ConversationMember.last_read_at,
               ConversationMember.last_read_logical_message_id)
        .select_from(ConversationMember)
        .join(User, User.id == ConversationMember.user_id)
        .where(ConversationMember.conversation_id.in_(conversation_ids))
        .order_by(ConversationMember.conversation_id, User.username))
    members_by_conversation = {room_id: [] for room_id in conversation_ids}
    for member in member_rows:
        members_by_conversation[member.conversation_id].append(member)

    timeline = device_timeline(conversation_ids, device.device_id)
    item = timeline.c
    unread = and_(item.sender_device_id.not_in(select(Device.device_id).where(Device.user_id == user.id)),
                  beyond_read_cursor(item.sent_at, item.logical_message_id))
    ranked = select(timeline, func.sum(case((unread, 1), else_=0)).over(
        partition_by=item.conversation_id).label('unread_count'), func.row_number().over(
        partition_by=item.conversation_id, order_by=(item.sent_at.desc(), item.logical_message_id.desc(),
                                                     item.sender_device_id.desc()),
    ).label('rank')).select_from(timeline).join(
        ConversationMember, and_(ConversationMember.conversation_id == item.conversation_id,
                                ConversationMember.user_id == user.id)).subquery()
    previews = await db.execute(select(ranked.c.conversation_id, ranked.c.message_id, ranked.c.sender_device_id,
        Message.message_type, ranked.c.sent_at, ranked.c.unread_count)
        .select_from(ranked).join(Message, Message.id == ranked.c.message_id).where(ranked.c.rank == 1))
    last_by_conversation = {row.conversation_id: (schemas.LastMessagePreview(message_id=row.message_id,
        sender_device_id=row.sender_device_id, message_type=row.message_type, created_at=utc_iso(row.sent_at)),
        row.unread_count) for row in previews}

    items=[]
    for room in rooms:
        peer=None;peer_last_read_at=None;peer_last_read_logical_id=None
        members = members_by_conversation[room.id]
        public_members = [schemas.ConversationMemberPublic(user_id=m.user_id, username=m.username,
            nickname=m.nickname or m.username, role=m.role) for m in members]
        if room.type == 'direct':
            other = next((m for m in members if m.user_id != user.id), None)
            if other is not None:
                peer = schemas.UserPublic(user_id=other.user_id, username=other.username, nickname=other.nickname or other.username)
                if other.share_read_receipts:
                    peer_last_read_at = utc_iso(other.last_read_at)
                    peer_last_read_logical_id = other.last_read_logical_message_id
        preview,unread=last_by_conversation.get(room.id,(None,0))
        items.append(schemas.ConversationSummary(conversation_id=room.id,type=room.type,peer=peer,title=room.title,
            server_id=room.server_id,server_name=room.server_name,members=public_members,last_message=preview,unread_count=unread,pinned=room.pinned,
            muted=room.muted,archived=room.archived,peer_last_read_at=peer_last_read_at,
            peer_last_read_logical_message_id=peer_last_read_logical_id,
            request_status=room.status,incoming_request=room.status=='pending' and room.requested_by_user_id!=user.id))
    items.sort(key=lambda i:(not i.pinned,i.archived,-(datetime.fromisoformat(i.last_message.created_at).timestamp() if i.last_message and i.last_message.created_at else 0)))
    return schemas.ConversationListResponse(conversations=items)

@router.patch('/{conversation_id}/settings',response_model=schemas.ConversationSettingsResponse)
async def update_conversation_settings(conversation_id:str,body:schemas.ConversationSettingsRequest,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane();user,device=current
    access=await require_conversation_access(db,conversation_id,user.id,'settings');member=access.membership
    if body.pinned is not None:member.pinned=body.pinned
    if body.muted is not None:member.muted=body.muted
    if body.archived is not None:member.archived=body.archived
    changed = db.is_modified(member, include_collections=False)
    await db.commit()
    if changed:
        await event_bus.publish_to_user(user.id, {'type': 'conversation_settings_changed', 'conversation_id': conversation_id})
    counts=await unread_counts(db,device_timeline([conversation_id],device.device_id),user.id)
    return schemas.ConversationSettingsResponse(conversation_id=conversation_id,pinned=member.pinned,muted=member.muted,
        archived=member.archived,unread_count=counts.get(conversation_id,0),last_read_at=utc_iso(member.last_read_at))

@router.post('/{conversation_id}/read',response_model=schemas.ConversationSettingsResponse)
async def mark_conversation_read(conversation_id:str,body:schemas.ConversationReadRequest|None=None,
                                 current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane()
    user, device = current
    access = await require_conversation_access(db, conversation_id, user.id, 'read')
    membership = access.membership
    if body is None:
        # Existing clients explicitly open the whole conversation.
        sent_at = datetime.now(timezone.utc)
        logical_id = None
        advances = or_(ConversationMember.last_read_at.is_(None), ConversationMember.last_read_at < sent_at,
                       and_(ConversationMember.last_read_at == sent_at,
                            ConversationMember.last_read_logical_message_id.is_not(None)))
    else:
        anchor = (await db.execute(select(Message.logical_message_id, Message.sender_device_id)
            .join(Device, Device.device_id == Message.sender_device_id)
            .where(Message.id == body.message_id, Message.conversation_id == conversation_id,
                   Message.recipient_device_id == device.device_id, Device.user_id != user.id))).one_or_none()
        if anchor is None:
            raise HTTPException(400, 'Invalid incoming message marker')
        logical_id, sender = anchor
        sent_at = logical_sent_at(conversation_id, sender, logical_id)
        advances = beyond_read_cursor(sent_at, logical_id)

    # Compare and advance in one UPDATE so delayed requests from another device
    # cannot move the account cursor backwards or publish a stale receipt.
    changed = await db.scalar(update(ConversationMember)
        .where(ConversationMember.conversation_id == conversation_id, ConversationMember.user_id == user.id, advances)
        .values(last_read_at=sent_at, last_read_logical_message_id=logical_id)
        .returning(ConversationMember.user_id).execution_options(synchronize_session=False))
    await db.refresh(membership)
    counts = await unread_counts(db, device_timeline([conversation_id], device.device_id), user.id)
    response = schemas.ConversationSettingsResponse(conversation_id=conversation_id, pinned=membership.pinned,
        muted=membership.muted, archived=membership.archived, unread_count=counts.get(conversation_id, 0),
        last_read_at=utc_iso(membership.last_read_at))
    if changed:
        targets = [user.id]
        if user.share_read_receipts:
            targets = list(await db.scalars(select(ConversationMember.user_id)
                                           .where(ConversationMember.conversation_id == conversation_id)))
        event = {'type':'read_receipt','conversation_id':conversation_id,'reader_user_id':user.id,
                 'read_at':response.last_read_at, 'read_logical_message_id':membership.last_read_logical_message_id}
    await db.commit()
    if changed:
        for member_id in targets:
            await event_bus.publish_to_user(member_id, event)
    return response

async def _direct_room(db: AsyncSession, requester_id: str, recipient_id: str, *, accepted: bool):
    pair = ':'.join(sorted((requester_id, recipient_id)))
    key = hashlib.sha256(pair.encode()).hexdigest()
    lookup = select(Conversation).where(Conversation.direct_key == key)
    existing = await db.scalar(lookup)
    if existing is not None:
        return existing, False
    room = Conversation(id=str(uuid.uuid4()), type='direct', direct_key=key,
                        status='accepted' if accepted else 'pending', requested_by_user_id=requester_id)
    try:
        # A concurrent ordinary request for the same pair can win. Keep the
        # caller's invitation transaction intact when reusing the existing room.
        async with db.begin_nested():
            db.add(room)
            await db.flush()
            db.add_all([ConversationMember(conversation_id=room.id, user_id=uid) for uid in (requester_id, recipient_id)])
            await db.flush()
    except IntegrityError:
        existing = await db.scalar(lookup)
        if existing is None:
            raise
        return existing, False
    return room, True


def _direct_summary(room: Conversation, peer: User, viewer_id: str):
    return schemas.ConversationSummary(conversation_id=room.id, type='direct',
        peer=schemas.UserPublic(user_id=peer.id, username=peer.username, nickname=peer.nickname or peer.username),
        request_status=room.status, incoming_request=room.status == 'pending' and room.requested_by_user_id != viewer_id)


@router.post('/from-invite', response_model=schemas.ConversationSummary | None)
async def open_invited_conversation(current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db),
                                    invite_id: uuid.UUID | None = None):
    require_control_plane()
    user, device = current
    conditions = [FriendInvite.claimed_user_id == user.id, FriendInvite.revoked_at.is_(None)]
    if invite_id is not None:
        conditions.append(FriendInvite.invite_id == str(invite_id))
    if db.get_bind().dialect.name == 'sqlite':
        # SQLite has no row locks. A write reservation serializes finalization.
        await db.execute(update(FriendInvite).where(*conditions)
                         .values(conversation_id=FriendInvite.conversation_id))
    # Older clients open their registration invite without an ID. Resume an
    # unfinished claim first; explicit links always select their exact claim.
    claim = select(FriendInvite).where(*conditions).order_by(
        FriendInvite.conversation_id.is_(None).desc(), FriendInvite.created_at.desc(), FriendInvite.invite_id
    ).limit(1).with_for_update()
    invite = await db.scalar(claim)
    if invite is None:
        return None
    peer = await db.get(User, invite.inviter_id)
    if peer is None or peer.id == user.id or not eligible_inviter(settings, peer) or not eligible_inviter(settings, user):
        raise HTTPException(409, 'Invited conversation is unavailable')
    pair = ':'.join(sorted((user.id, peer.id)))
    if await db.scalar(select(Friendship.id).where(Friendship.pair_key == pair, Friendship.status == 'blocked')):
        raise HTTPException(409, 'Invited conversation is unavailable')
    room, created = await _direct_room(db, peer.id, user.id, accepted=True)
    if room.status in ('blocked', 'rejected') or (invite.conversation_id and invite.conversation_id != room.id):
        raise HTTPException(409, 'Invited conversation is unavailable')
    if invite.conversation_id is None:
        invite.conversation_id = room.id
        await record_security_event(db, 'friend_invite.open', 'allowed', user_id=user.id, device_id=device.device_id)
    result = _direct_summary(room, peer, user.id)
    await db.commit()
    if created:
        for member_id in (peer.id, user.id):
            await event_bus.publish_to_user(member_id, {'type':'conversation_accepted','conversation_id':room.id})
    return result


@router.post('/direct',response_model=schemas.ConversationSummary)
async def get_or_create_direct(body:schemas.CreateDirectRequest,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane(); user,device=current
    if body.peer_user_id==user.id: raise HTTPException(400,'Cannot create conversation with yourself')
    if not await allow_conversation_request(user.id):raise HTTPException(429,'Too many conversation requests; try again later')
    if not await allow_conversation_target(body.peer_user_id):raise HTTPException(429,'This account is receiving too many conversation requests')
    peer=(await db.execute(select(User).where(User.id==body.peer_user_id))).scalar_one_or_none()
    if peer is None: raise HTTPException(404,'User not found')
    room, created = await _direct_room(db, user.id, peer.id, accepted=False)
    result = _direct_summary(room, peer, user.id)
    if created:
        await db.commit()
        await event_bus.publish_to_user(peer.id,{'type':'conversation_request','conversation_id':room.id,'requester_user_id':user.id})
        schedule_push({peer.id},room.id,device.device_id,'request')
    return result

@router.post('/{conversation_id}/accept',response_model=schemas.ConversationSummary)
async def accept_conversation(conversation_id:str,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane();user,_=current
    c,changed=await transition_conversation(db,conversation_id,user.id,'accepted');await db.commit()
    peer=(await db.execute(select(User).join(ConversationMember,ConversationMember.user_id==User.id).where(ConversationMember.conversation_id==c.id,ConversationMember.user_id!=user.id))).scalar_one()
    if changed:
        for member_id in (peer.id, user.id):
            await event_bus.publish_to_user(member_id, {'type':'conversation_accepted','conversation_id':c.id})
    return schemas.ConversationSummary(conversation_id=c.id,type=c.type,peer=schemas.UserPublic(user_id=peer.id,username=peer.username,nickname=peer.nickname or peer.username),request_status='accepted')

@router.post('/{conversation_id}/reject',status_code=204)
async def reject_conversation(conversation_id:str,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane();user,_=current
    _, changed = await transition_conversation(db, conversation_id, user.id, 'rejected')
    if not changed:
        return
    members = (await db.scalars(select(ConversationMember.user_id).where(
        ConversationMember.conversation_id == conversation_id))).all()
    await db.commit()
    for member_id in members:
        await event_bus.publish_to_user(member_id, {'type':'conversation_settings_changed','conversation_id':conversation_id})

async def require_group_devices(db: AsyncSession, room_id: str, sender_id: str, sent_to: set[str]) -> None:
    # An outer join keeps members with no usable device visible to this check.
    devices = (await db.execute(select(ConversationMember.user_id, Device.device_id)
        .outerjoin(Device, and_(Device.user_id == ConversationMember.user_id,
            Device.status == 'approved', Device.revoked_at.is_(None),
            Device.device_public_key.is_not(None), Device.device_key_signature.is_not(None)))
        .where(ConversationMember.conversation_id == room_id, ConversationMember.user_id != sender_id))).all()
    required = {device_id for _, device_id in devices}
    if not required or None in required or not required.issubset(sent_to):
        raise HTTPException(412, 'Group devices changed or unavailable; refresh all participant devices before sending')


@router.post('/{conversation_id}/messages/batch',response_model=schemas.MessageBatchResponse,status_code=201)
async def send_message_batch(conversation_id:str,body:schemas.SendMessageBatchRequest,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane();user,device=current
    access=await require_send_access(db,conversation_id,user.id)
    if not await allow_message_send(device.device_id):raise HTTPException(429,'Too many messages; try again later')
    if body.messages[0].message_type in {'secret_text', 'secret_file'}:
        if not device.secret_gate_public_key or not device.secret_gate_key_signature:
            raise HTTPException(403, 'Register an Arduino and unlock secret chat on this device first')
        board = select(Device.device_id).where(Device.user_id == user.id, Device.status == 'approved',
            Device.revoked_at.is_(None), Device.arduino_pin_key_wrapped.is_not(None)).exists()
        if not await db.scalar(select(board)):
            raise HTTPException(403, 'An active Arduino is required for secret chat')
    await prepare_encrypted_file(db,conversation_id,device.device_id,body.messages[0].encrypted_file_id)
    stored=[];recipients=[];created=[]
    sent_at=await send_timestamp(db,conversation_id,device.device_id,body.messages[0].logical_message_id)
    # Validate and stage every device envelope before committing any of them.
    for envelope in body.messages:
        m,recipient_user,is_created=await persist_message(db,conversation_id=conversation_id,sender_user_id=user.id,sender_device_id=device.device_id,body=envelope,sent_at=sent_at)
        stored.append(m);recipients.append(recipient_user);created.append(is_created)
    if access.conversation.type in {'group', 'channel'} and any(created):
        await require_group_devices(db, conversation_id, user.id, {m.recipient_device_id for m in stored})
    await db.commit()
    responses=[message_response(m) for m in stored]
    for recipient_user,response,is_created in zip(recipients,responses,created):
        if is_created:await event_bus.publish_to_user(recipient_user,{'type':'new_message',**response.model_dump()})
    schedule_push({recipient for recipient,was_created in zip(recipients,created) if was_created and recipient!=user.id},conversation_id,device.device_id)
    return schemas.MessageBatchResponse(messages=responses)

@router.post('/{conversation_id}/messages',response_model=schemas.MessageResponse,status_code=201)
async def send_message(conversation_id:str,body:schemas.SendMessageRequest,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    batch = schemas.SendMessageBatchRequest(messages=[body])
    result = await send_message_batch(conversation_id, batch, current, db)
    return result.messages[0]


@router.get('/{conversation_id}/messages/status/{logical_message_id}', response_model=schemas.MessageDeliveryStatusResponse)
async def get_message_delivery_status(
    response: Response,
    conversation_id: str = Path(min_length=36, max_length=36),
    logical_message_id: str = Path(min_length=36, max_length=36),
    current: tuple = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    require_control_plane()
    user, device = current
    await require_conversation_access(db, conversation_id, user.id, 'message')
    # A batch becomes visible only after its transaction commits. An absent
    # row does not prove that an earlier request has stopped processing.
    committed = (await db.execute(select(Message.id).where(
        Message.conversation_id == conversation_id,
        Message.sender_device_id == device.device_id,
        Message.logical_message_id == logical_message_id,
    ).limit(1))).scalar_one_or_none()
    response.headers['Cache-Control'] = 'no-store'
    return schemas.MessageDeliveryStatusResponse(status='committed' if committed is not None else 'not_found')


@router.get('/{conversation_id}/messages',response_model=schemas.MessageListResponse)
async def get_messages(conversation_id:str,limit:int=Query(50,ge=1,le=100),before:str|None=None,include_session_starts:bool=False,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane(); user,device=current; await require_conversation_access(db,conversation_id,user.id,'message')
    timeline = device_timeline([conversation_id], device.device_id)
    item = timeline.c
    query = select(timeline)
    if before:
        anchor = (await db.execute(select(Message.logical_message_id, Message.sender_device_id).where(
            Message.id == before, Message.conversation_id == conversation_id,
            or_(Message.sender_device_id == device.device_id, Message.recipient_device_id == device.device_id),
        ))).one_or_none()
        if anchor is None:raise HTTPException(400, 'Invalid message cursor')
        logical_id, sender = anchor
        query = query.where(tuple_(item.sent_at, item.logical_message_id, item.sender_device_id)
                            < tuple_(logical_sent_at(conversation_id, sender, logical_id), logical_id, sender))
    page_ids = query.order_by(item.sent_at.desc(), item.logical_message_id.desc(),
                              item.sender_device_id.desc()).limit(limit + 1).subquery()
    rows = (await db.execute(select(Message, page_ids.c.sent_at).join(page_ids, page_ids.c.message_id == Message.id)
                             .order_by(page_ids.c.sent_at.desc(), page_ids.c.logical_message_id.desc(),
                                       page_ids.c.sender_device_id.desc()))).all()
    has_more = len(rows) > limit
    page = list(reversed(rows[:limit]))
    dedup = [m for m, _ in page]
    starts=[]
    if include_session_starts:
        # Only return initialization envelopes already addressed to this device.
        # The normal page/cursor remains unchanged for older clients.
        sessions={(m.sender_device_id,m.ratchet_session_id) for m in dedup
                  if m.recipient_device_id==device.device_id and m.sender_device_id!=device.device_id and m.ratchet_session_id}
        if sessions:
            starts=list((await db.execute(select(Message).where(
                Message.conversation_id==conversation_id,
                Message.recipient_device_id==device.device_id,
                Message.ephemeral_public_key.is_not(None),
                Message.message_number==0,
                or_(*(and_(Message.sender_device_id==sender,Message.ratchet_session_id==sid) for sender,sid in sessions)),
            ).order_by(Message.created_at,Message.id))).scalars().all())
    return schemas.MessageListResponse(messages=[message_response(m, sent_at) for m, sent_at in page],has_more=has_more,
        session_starts=[message_response(m) for m in starts])
