import uuid

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import MAX_CONVERSATION_MEMBERS
from app.core.database import get_db
from app.core.roles import require_control_plane
from app.core.rate_limit import allow_conversation_request, allow_conversation_target
from app.core.security import get_current_user
from app.models import schemas
from app.models.conversation import Conversation, ConversationMember
from app.models.social import CommunityServer, CommunityServerMember, Friendship
from app.models.user import User
from app.realtime import event_bus
from app.services.conversation_policy import lock_community, require_conversation_access

router = APIRouter()


def _pair_key(a: str, b: str) -> str:
    return ':'.join(sorted((a, b)))


async def _accepted_friends(db: AsyncSession, current_user_id: str, user_ids: set[str]) -> None:
    if not user_ids:
        return
    pairs = {_pair_key(current_user_id, member_id) for member_id in user_ids}
    accepted = set((await db.scalars(select(Friendship.pair_key).where(
        Friendship.status == 'accepted', Friendship.pair_key.in_(pairs),
    ))).all())
    if accepted != pairs:
        raise HTTPException(409, 'Only accepted friends can be added')


async def _server_membership(db: AsyncSession, server_id: str, user_id: str, *, manage: bool = False) -> CommunityServerMember:
    member = (await db.execute(select(CommunityServerMember).where(
        CommunityServerMember.server_id == server_id,
        CommunityServerMember.user_id == user_id,
    ))).scalar_one_or_none()
    if member is None:
        raise HTTPException(404, 'Server not found')
    if manage and member.role not in {'owner', 'admin'}:
        raise HTTPException(403, 'Server manager permission required')
    return member


@router.get('/friends', response_model=schemas.FriendshipListResponse)
async def list_friends(current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    require_control_plane(); user, _ = current
    rows = (await db.execute(select(Friendship).where(or_(
        Friendship.requester_user_id == user.id,
        Friendship.addressee_user_id == user.id,
    )).order_by(Friendship.updated_at.desc()))).scalars().all()
    other_ids = {r.addressee_user_id if r.requester_user_id == user.id else r.requester_user_id for r in rows}
    users = {u.id: u for u in (await db.execute(select(User).where(User.id.in_(other_ids)))).scalars().all()} if other_ids else {}
    result = []
    for row in rows:
        other_id = row.addressee_user_id if row.requester_user_id == user.id else row.requester_user_id
        other = users.get(other_id)
        if other:
            result.append(schemas.FriendshipInfo(
                friendship_id=row.id, status=row.status,
                incoming=row.status == 'pending' and row.addressee_user_id == user.id,
                user=schemas.UserPublic(user_id=other.id, username=other.username, nickname=other.nickname or other.username),
            ))
    return schemas.FriendshipListResponse(friends=result)


@router.post('/friends/requests', response_model=schemas.FriendshipInfo, status_code=201)
async def request_friend(body: schemas.FriendRequestCreate, current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    require_control_plane(); user, _ = current
    if body.user_id == user.id:
        raise HTTPException(400, 'Cannot add yourself')
    if not await allow_conversation_request(user.id):
        raise HTTPException(429, 'Too many social requests; try again later')
    if not await allow_conversation_target(body.user_id):
        raise HTTPException(429, 'This account is receiving too many social requests')
    peer = (await db.execute(select(User).where(User.id == body.user_id, User.disabled_at.is_(None)))).scalar_one_or_none()
    if peer is None:
        raise HTTPException(404, 'User not found')
    user_id = user.id
    other = schemas.UserPublic(user_id=peer.id, username=peer.username, nickname=peer.nickname or peer.username)
    pair = _pair_key(user_id, other.user_id)
    lookup = select(Friendship).where(Friendship.pair_key == pair).with_for_update()
    row = await db.scalar(lookup)
    changed = False
    if row is None:
        row = Friendship(id=str(uuid.uuid4()), pair_key=pair, requester_user_id=user_id,
                         addressee_user_id=other.user_id, status='pending')
        db.add(row)
        try:
            await db.flush()
            changed = True
        except IntegrityError:
            await db.rollback()
            row = await db.scalar(lookup)
            if row is None:
                raise
    if row.status == 'blocked':
        raise HTTPException(409, 'Friend relationship is blocked')
    if row.status == 'pending' and row.addressee_user_id == user_id:
        row.status = 'accepted'
        changed = True
    await db.commit()
    if changed:
        await _notify_friendship(user_id, other.user_id, row.id)
    return schemas.FriendshipInfo(friendship_id=row.id, status=row.status, incoming=False, user=other)


async def _notify_friendship(user_id: str, peer_id: str, friendship_id: str) -> None:
    event = {'type': 'friendship_changed', 'friendship_id': friendship_id}
    for recipient in (user_id, peer_id):
        await event_bus.publish_to_user(recipient, event)


@router.post('/friends/{friendship_id}/accept', response_model=schemas.FriendshipInfo)
async def accept_friend(friendship_id: str, current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    require_control_plane(); user, _ = current
    row = (await db.execute(select(Friendship).where(Friendship.id == friendship_id).with_for_update())).scalar_one_or_none()
    if row is None:
        raise HTTPException(404, 'Friend request not found')
    if row.addressee_user_id != user.id or row.status not in {'pending', 'accepted'}:
        raise HTTPException(409, 'Friend request is not awaiting your approval')
    changed = row.status == 'pending'
    row.status = 'accepted'
    await db.commit()
    peer = (await db.execute(select(User).where(User.id == row.requester_user_id))).scalar_one()
    if changed:
        await _notify_friendship(user.id, peer.id, row.id)
    return schemas.FriendshipInfo(friendship_id=row.id, status='accepted', incoming=False,
        user=schemas.UserPublic(user_id=peer.id, username=peer.username, nickname=peer.nickname or peer.username))


@router.delete('/friends/{friendship_id}', status_code=204)
async def remove_friend(friendship_id: str, current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    require_control_plane(); user, _ = current
    row = (await db.execute(select(Friendship).where(
        Friendship.id == friendship_id,
        or_(Friendship.requester_user_id == user.id, Friendship.addressee_user_id == user.id),
    ))).scalar_one_or_none()
    if row is None:
        raise HTTPException(404, 'Friend relationship not found')
    peer_id = row.addressee_user_id if row.requester_user_id == user.id else row.requester_user_id
    await db.delete(row); await db.commit()
    await _notify_friendship(user.id, peer_id, friendship_id)


async def _group_result(db: AsyncSession, conversation: Conversation, owner_id: str,
                        title: str, participants: set[str]) -> schemas.ConversationSummary:
    rows = (await db.execute(select(ConversationMember, User).join(
        User, User.id == ConversationMember.user_id,
    ).where(ConversationMember.conversation_id == conversation.id).order_by(User.username))).all()
    if (conversation.type != 'group' or conversation.requested_by_user_id != owner_id
            or conversation.title != title or {user.id for _, user in rows} != participants):
        raise HTTPException(409, 'This request ID was already used for a different group')
    return schemas.ConversationSummary(conversation_id=conversation.id, type='group', title=title,
        request_status='accepted', members=[schemas.ConversationMemberPublic(
            user_id=user.id, username=user.username, nickname=user.nickname or user.username, role=member.role
        ) for member, user in rows])


@router.post('/groups', response_model=schemas.ConversationSummary, status_code=201)
async def create_group(body: schemas.CreateGroupRequest, current: tuple = Depends(get_current_user),
                       db: AsyncSession = Depends(get_db), request_id: uuid.UUID | None = None):
    require_control_plane()
    user, _ = current
    owner_id = user.id
    member_ids = set(body.member_user_ids) - {owner_id}
    if not member_ids:
        raise HTTPException(400, 'A group needs at least one other member')
    participants = member_ids | {owner_id}
    title = body.name
    conversation_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f'akfes:group:{owner_id}:{request_id}')
                          if request_id is not None else uuid.uuid4())
    if request_id is not None:
        previous = await db.get(Conversation, conversation_id)
        if previous is not None:
            return await _group_result(db, previous, owner_id, title, participants)
    if not await allow_conversation_request(owner_id):
        raise HTTPException(429, 'Too many group operations; try again later')
    await _accepted_friends(db, owner_id, member_ids)
    existing = set((await db.scalars(select(User.id).where(User.id.in_(member_ids), User.disabled_at.is_(None)))).all())
    if existing != member_ids:
        raise HTTPException(404, 'One or more members were not found')
    conversation = Conversation(id=conversation_id, type='group', title=title, status='accepted', requested_by_user_id=owner_id)
    try:
        db.add(conversation)
        await db.flush()
        db.add_all([ConversationMember(conversation_id=conversation_id, user_id=member_id,
                    role='owner' if member_id == owner_id else 'member') for member_id in sorted(participants)])
        await db.commit()
    except IntegrityError:
        await db.rollback()
        previous = await db.get(Conversation, conversation_id) if request_id is not None else None
        if previous is None:
            raise
        return await _group_result(db, previous, owner_id, title, participants)
    result = await _group_result(db, conversation, owner_id, title, participants)
    for member_id in participants:
        await event_bus.publish_to_user(member_id, {'type': 'conversation_accepted', 'conversation_id': conversation_id})
    return result


async def _communities(db: AsyncSession, user_id: str, server_id: str | None = None) -> list[schemas.CommunityInfo]:
    membership = CommunityServerMember
    mine = select(membership.server_id).where(membership.user_id == user_id)
    if server_id is not None:
        mine = mine.where(membership.server_id == server_id)
    mine = mine.correlate(None)
    rows = (await db.execute(select(CommunityServer, membership.role)
        .join(membership, membership.server_id == CommunityServer.id)
        .where(membership.user_id == user_id, CommunityServer.id.in_(mine))
        .order_by(CommunityServer.created_at, CommunityServer.id))).all()
    servers = {server.id: schemas.CommunityInfo(server_id=server.id, name=server.name, role=role, member_count=0)
               for server, role in rows}
    if not servers:
        return []
    for sid, uid, username, nickname, role in (await db.execute(
        select(membership.server_id, User.id, User.username, User.nickname, membership.role)
        .join(User, User.id == membership.user_id).where(membership.server_id.in_(mine)).order_by(User.username)
    )).all():
        if sid in servers:
            servers[sid].members.append(schemas.ConversationMemberPublic(
                user_id=uid, username=username, nickname=nickname or username, role=role))
    rooms = await db.execute(select(Conversation, ConversationMember).join(ConversationMember).where(
        Conversation.server_id.in_(mine), ConversationMember.user_id == user_id,
    ).order_by(Conversation.created_at, Conversation.id))
    for room, viewer in rooms:
        if room.server_id in servers:
            server = servers[room.server_id]
            server.channels.append(_channel_summary(room, server_name=server.name, viewer=viewer))
    for item in servers.values():
        item.member_count = len(item.members)
    return list(servers.values())


def _channel_summary(room: Conversation, members: list[schemas.ConversationMemberPublic] | None = None, *,
                     server_name: str, viewer: ConversationMember | None = None) -> schemas.ConversationSummary:
    summary = schemas.ConversationSummary(conversation_id=room.id, type='channel', title=room.title,
        server_id=room.server_id, server_name=server_name, request_status='accepted', members=members or [])
    if viewer is not None:
        summary.pinned = viewer.pinned
        summary.muted = viewer.muted
        summary.archived = viewer.archived
    return summary


async def _community_result(db: AsyncSession, user_id: str, server_id: str) -> schemas.CommunityInfo:
    result = await _communities(db, user_id, server_id)
    if not result:
        raise HTTPException(404, 'Server not found')
    return result[0]


async def _notify_community(server_id: str, recipients: set[str], *, removed: str | None = None,
                            legacy: set[str] | None = None, channel_id: str | None = None) -> None:
    for user_id in recipients:
        await event_bus.publish_to_user(user_id, {'type': 'community_changed', 'server_id': server_id,
                                                  'removed': user_id == removed})
    # Unmodified clients refresh their conversation list on this existing notification.
    for user_id in legacy or ():
        event = {'type': 'conversation_accepted', 'server_id': server_id}
        if channel_id:
            event['conversation_id'] = channel_id
        await event_bus.publish_to_user(user_id, event)


@router.get('/servers', response_model=schemas.CommunityListResponse)
async def list_servers(current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    require_control_plane()
    return schemas.CommunityListResponse(servers=await _communities(db, current[0].id))


@router.post('/servers', response_model=schemas.CommunityInfo, status_code=201)
async def create_server(body: schemas.CommunityCreate, current: tuple = Depends(get_current_user),
                        db: AsyncSession = Depends(get_db), request_id: uuid.UUID | None = None):
    require_control_plane()
    owner_id = current[0].id
    server_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f'akfes:community:{owner_id}:{request_id}')
                    if request_id else uuid.uuid4())
    if db.get_bind().dialect.name == 'sqlite':
        await lock_community(db, server_id)
    else:
        # Serialize the per-owner limit and retries, including before the new server row exists.
        await db.execute(select(User.id).where(User.id == owner_id).with_for_update())
    if request_id:
        previous = await db.get(CommunityServer, server_id)
        if previous is not None:
            if previous.name != body.name or previous.owner_user_id != owner_id:
                raise HTTPException(409, 'Request ID belongs to a different server')
            return await _community_result(db, owner_id, server_id)
    owned = await db.scalar(select(func.count()).select_from(CommunityServer).where(CommunityServer.owner_user_id == owner_id))
    if owned >= 20:
        raise HTTPException(409, 'Server limit reached')
    db.add(CommunityServer(id=server_id, name=body.name, owner_user_id=owner_id))
    await db.flush()
    room = Conversation(id=str(uuid.uuid4()), type='channel', title='일반', server_id=server_id,
                        status='accepted', requested_by_user_id=owner_id)
    db.add_all([room, CommunityServerMember(server_id=server_id, user_id=owner_id, role='owner')])
    await db.flush()
    db.add(ConversationMember(conversation_id=room.id, user_id=owner_id, role='owner'))
    result = await _community_result(db, owner_id, server_id)
    await db.commit()
    await _notify_community(server_id, {owner_id})
    return result


@router.post('/servers/{server_id}/members', response_model=schemas.CommunityInfo)
async def add_server_member(server_id: str, body: schemas.CommunityMemberAdd, current: tuple = Depends(get_current_user),
                            db: AsyncSession = Depends(get_db)):
    require_control_plane()
    user_id = current[0].id
    await lock_community(db, server_id)
    await _server_membership(db, server_id, user_id, manage=True)
    if body.user_id == user_id:
        raise HTTPException(409, 'Already a server member')
    await _accepted_friends(db, user_id, {body.user_id})
    if not await db.scalar(select(User.id).where(User.id == body.user_id, User.disabled_at.is_(None))):
        raise HTTPException(404, 'User not found')
    if await db.get(CommunityServerMember, (server_id, body.user_id)) is not None:
        return await _community_result(db, user_id, server_id)
    count = await db.scalar(select(func.count()).select_from(CommunityServerMember).where(CommunityServerMember.server_id == server_id))
    if count >= MAX_CONVERSATION_MEMBERS:
        raise HTTPException(409, 'Encrypted server member limit reached')
    db.add(CommunityServerMember(server_id=server_id, user_id=body.user_id, role='member'))
    channel_ids = await db.scalars(select(Conversation.id).where(Conversation.server_id == server_id))
    db.add_all([ConversationMember(conversation_id=room_id, user_id=body.user_id, role='member') for room_id in channel_ids])
    result = await _community_result(db, user_id, server_id)
    await db.commit()
    await _notify_community(server_id, {m.user_id for m in result.members}, legacy={body.user_id})
    return result


@router.patch('/servers/{server_id}/members/{target_user_id}/role', response_model=schemas.CommunityInfo)
async def update_server_member_role(server_id: str, target_user_id: str, body: schemas.CommunityRoleUpdate,
                                    current: tuple = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    require_control_plane()
    user_id = current[0].id
    await lock_community(db, server_id)
    actor = await _server_membership(db, server_id, user_id)
    if actor.role != 'owner':
        raise HTTPException(403, 'Only the server owner can change roles')
    target = await _server_membership(db, server_id, target_user_id)
    if target.role == 'owner':
        raise HTTPException(409, 'The owner role cannot be changed')
    target.role = body.role
    await db.execute(update(ConversationMember).where(ConversationMember.user_id == target_user_id,
        ConversationMember.conversation_id.in_(select(Conversation.id).where(Conversation.server_id == server_id))
    ).values(role=body.role))
    result = await _community_result(db, user_id, server_id)
    await db.commit()
    await _notify_community(server_id, {m.user_id for m in result.members}, legacy={target_user_id})
    return result


@router.delete('/servers/{server_id}/members/{target_user_id}', status_code=204)
async def remove_server_member(server_id: str, target_user_id: str, current: tuple = Depends(get_current_user),
                               db: AsyncSession = Depends(get_db)):
    require_control_plane()
    user_id = current[0].id
    await lock_community(db, server_id)
    actor = await _server_membership(db, server_id, user_id)
    target = await _server_membership(db, server_id, target_user_id)
    if target.role == 'owner':
        raise HTTPException(409, 'Cannot remove the server owner')
    if user_id != target_user_id:
        if actor.role == 'member' or (actor.role == 'admin' and target.role == 'admin'):
            raise HTTPException(403, 'You cannot remove this server member')
    recipients = set(await db.scalars(select(CommunityServerMember.user_id).where(CommunityServerMember.server_id == server_id)))
    await db.execute(delete(ConversationMember).where(ConversationMember.user_id == target_user_id,
        ConversationMember.conversation_id.in_(select(Conversation.id).where(Conversation.server_id == server_id))))
    await db.delete(target)
    await db.commit()
    await _notify_community(server_id, recipients, removed=target_user_id, legacy={target_user_id})


@router.post('/servers/{server_id}/channels', response_model=schemas.ConversationSummary, status_code=201)
async def create_server_channel(server_id: str, body: schemas.CommunityChannelCreate, current: tuple = Depends(get_current_user),
                                db: AsyncSession = Depends(get_db), request_id: uuid.UUID | None = None):
    require_control_plane()
    user_id = current[0].id
    await lock_community(db, server_id)
    await _server_membership(db, server_id, user_id, manage=True)
    channel_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f'akfes:channel:{server_id}:{user_id}:{request_id}')
                     if request_id else uuid.uuid4())
    previous = await db.get(Conversation, channel_id) if request_id else None
    if previous is not None and (previous.server_id != server_id or previous.type != 'channel'
                                 or previous.title != body.name or previous.requested_by_user_id != user_id):
        raise HTTPException(409, 'Request ID belongs to a different channel')
    members = (await db.execute(select(CommunityServerMember, User).join(User, User.id == CommunityServerMember.user_id)
        .where(CommunityServerMember.server_id == server_id).order_by(User.username))).all()
    public = [schemas.ConversationMemberPublic(user_id=user.id, username=user.username, nickname=user.nickname or user.username,
                                             role=member.role) for member, user in members]
    server_name = await db.scalar(select(CommunityServer.name).where(CommunityServer.id == server_id))
    if previous is not None:
        access = await require_conversation_access(db, previous.id, user_id, 'settings')
        return _channel_summary(previous, public, server_name=server_name, viewer=access.membership)
    count = await db.scalar(select(func.count()).select_from(Conversation).where(Conversation.server_id == server_id))
    if count >= 100:
        raise HTTPException(409, 'Channel limit reached')
    channel = Conversation(id=channel_id, type='channel', title=body.name, server_id=server_id,
                           status='accepted', requested_by_user_id=user_id)
    db.add(channel)
    await db.flush()
    db.add_all([ConversationMember(conversation_id=channel_id, user_id=m.user_id, role=m.role) for m in public])
    result = _channel_summary(channel, public, server_name=server_name)
    await db.commit()
    recipients = {m.user_id for m in public}
    await _notify_community(server_id, recipients, legacy=recipients - {user_id}, channel_id=channel_id)
    return result
