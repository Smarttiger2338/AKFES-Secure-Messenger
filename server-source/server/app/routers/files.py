import asyncio,hashlib,os,shutil,uuid
from datetime import datetime,timedelta,timezone
from pathlib import Path
from fastapi import APIRouter,Depends,File,HTTPException,Query,UploadFile
from fastapi.responses import StreamingResponse
from sqlalchemy import and_,case,delete,func,or_,select,update
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool
from app.core.config import settings
from app.core.database import get_db
from app.core.rate_limit import allow_file_download,allow_file_upload
from app.core.roles import require_control_plane
from app.core.security import get_current_user
from app.models.device import Device
from app.models.file import EncryptedFile
from app.models.user import User
from app.services.conversation_policy import require_conversation_access
router=APIRouter();_upload_slots=asyncio.Semaphore(2);_quota_admission_lock=asyncio.Lock()

async def _user_usage(db: AsyncSession, user_id: str) -> tuple[int, int]:
    since = datetime.now(timezone.utc) - timedelta(days=1)
    # A successful upload costs its actual byte size once for 24 hours. A
    # discarded file stops occupying storage when its blob has been removed.
    stored = EncryptedFile.storage_state.in_(('pending', 'ready', 'discarding'))
    recent = EncryptedFile.created_at >= since
    usage = select(
        func.coalesce(func.sum(case((stored, EncryptedFile.size_bytes), else_=0)), 0),
        func.coalesce(func.sum(case((recent, EncryptedFile.size_bytes), else_=0)), 0),
    ).join(Device, Device.device_id == EncryptedFile.sender_device_id).where(
        Device.user_id == user_id, or_(stored, recent)
    )
    total, daily = (await db.execute(usage)).one()
    return int(total), int(daily)


def _discard_path(row: EncryptedFile) -> Path | None:
    base = Path(settings.FILES_DIR).resolve()
    if row.stored_name != f'{row.id}.akfenc':
        return None
    path = (base / row.stored_name).resolve()
    return path if path.parent == base else None


async def _finish_discards(db: AsyncSession, rows: list[EncryptedFile]) -> None:
    for row in rows:
        path = _discard_path(row)
        if path is not None:
            await run_in_threadpool(path.unlink, missing_ok=True)
    ids = [row.id for row in rows]
    await db.execute(update(EncryptedFile).where(
        EncryptedFile.id.in_(ids), EncryptedFile.storage_state == 'discarding'
    ).values(storage_state='discarded', sha256_hex=None))
    await db.commit()


async def cleanup_stale_pending(db: AsyncSession) -> None:
    now = datetime.now(timezone.utc)
    expired = and_(EncryptedFile.storage_state == 'pending',
                   EncryptedFile.created_at < now - timedelta(hours=1))
    # A prior worker may have stopped after claiming the row or unlinking the
    # blob. Both operations below are safe to retry.
    needs_unlink = or_(expired, EncryptedFile.storage_state == 'discarding')
    candidates = select(EncryptedFile.id).where(needs_unlink).limit(100)
    rows = list((await db.scalars(update(EncryptedFile).where(
        EncryptedFile.id.in_(candidates), needs_unlink
    ).values(storage_state='discarding').returning(EncryptedFile))).all())
    await db.execute(delete(EncryptedFile).where(
        EncryptedFile.storage_state == 'discarded',
        EncryptedFile.created_at < now - timedelta(days=1),
    ).execution_options(synchronize_session='fetch'))
    await db.commit()
    if rows:
        await _finish_discards(db, rows)

@router.post('',status_code=201)
async def upload_encrypted_file(conversation_id:str=Query(...,min_length=36,max_length=36),upload:UploadFile=File(...),current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane()
    if not settings.FILES_ENABLED:raise HTTPException(503,'File service is not enabled on this node')
    user,device=current
    if not await allow_file_upload(device.device_id):raise HTTPException(429,'Too many uploads; try again later')
    await require_conversation_access(db,conversation_id,user.id,'file')
    await cleanup_stale_pending(db)
    current_total,current_daily=await _user_usage(db,user.id)
    if current_total>=settings.FILE_USER_QUOTA_BYTES or current_daily>=settings.FILE_DAILY_UPLOAD_BYTES:raise HTTPException(429,'Encrypted file quota exceeded')
    free=await run_in_threadpool(lambda:shutil.disk_usage(settings.FILES_DIR).free)
    if free<settings.FILE_MIN_FREE_BYTES+settings.MAX_FILE_BYTES:raise HTTPException(507,'File storage is temporarily unavailable')
    file_id=str(uuid.uuid4());stored=f'{file_id}.akfenc';dest=Path(settings.FILES_DIR)/stored;temp=Path(settings.FILES_DIR)/f'.{file_id}.uploading'
    total=0;digest=hashlib.sha256()
    try:
        async with _upload_slots:
            output=await run_in_threadpool(lambda:temp.open('xb'))
            try:
                while True:
                    chunk=await upload.read(settings.FILE_STREAM_CHUNK_BYTES)
                    if not chunk:break
                    total+=len(chunk)
                    if total>settings.MAX_FILE_BYTES or current_total+total>settings.FILE_USER_QUOTA_BYTES or current_daily+total>settings.FILE_DAILY_UPLOAD_BYTES:
                        raise HTTPException(413,'Encrypted file exceeds configured quota')
                    digest.update(chunk);await run_in_threadpool(output.write,chunk)
                await run_in_threadpool(output.flush);await run_in_threadpool(os.fsync,output.fileno())
            finally:await run_in_threadpool(output.close)
        async with _quota_admission_lock:
            if db.get_bind().dialect.name == 'sqlite':
                # SQLite reserves writes database-wide. Take the reservation
                # before reading usage so another worker cannot admit the same bytes.
                await db.execute(update(User).where(User.id == user.id).values(id=User.id))
            else:
                await db.execute(select(User.id).where(User.id == user.id).with_for_update())
            current_total,current_daily=await _user_usage(db,user.id)
            if current_total+total>settings.FILE_USER_QUOTA_BYTES or current_daily+total>settings.FILE_DAILY_UPLOAD_BYTES:
                raise HTTPException(413,'Encrypted file exceeds configured quota')
            free=await run_in_threadpool(lambda:shutil.disk_usage(settings.FILES_DIR).free)
            if free<settings.FILE_MIN_FREE_BYTES+total:raise HTTPException(507,'File storage is temporarily unavailable')
            row=EncryptedFile(id=file_id,conversation_id=conversation_id,sender_device_id=device.device_id,stored_name=stored,size_bytes=total,sha256_hex=digest.hexdigest(),storage_state='pending',created_at=datetime.now(timezone.utc))
            db.add(row);await db.flush();await run_in_threadpool(os.replace,temp,dest);await db.commit()
        return {'file_id':file_id,'size_bytes':total,'sha256':row.sha256_hex}
    except Exception:
        await run_in_threadpool(lambda:temp.unlink(missing_ok=True))
        try:
            await db.rollback()
            existing=(await db.execute(update(EncryptedFile).where(
                EncryptedFile.id==file_id,EncryptedFile.storage_state=='pending'
            ).values(storage_state='discarding').returning(EncryptedFile))).scalar_one_or_none()
            if existing is not None:
                await db.commit()
                await _finish_discards(db, [existing])
            else:
                preserved=(await db.execute(select(EncryptedFile.id).where(EncryptedFile.id==file_id))).scalar_one_or_none()
                if preserved is None:await run_in_threadpool(lambda:dest.unlink(missing_ok=True))
        except Exception:
            # Preserve the blob when the database outcome is ambiguous. An
            # orphan is recoverable; a committed message with no blob is not.
            await db.rollback()
        raise
    finally:await upload.close()

@router.post('/{file_id}/discard',status_code=204)
async def discard_pending_file(file_id:str,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    """Remove only an upload that was never attached to a committed message.

    A retry after an ambiguous network response is safe: message commit changes
    the row to ``ready`` in the same transaction, and ready files are never
    deleted by this endpoint.
    """
    require_control_plane()
    if not settings.FILES_ENABLED:raise HTTPException(503,'File service is not enabled on this node')
    _,device=current
    row=(await db.execute(update(EncryptedFile).where(
        EncryptedFile.id==file_id,EncryptedFile.sender_device_id==device.device_id,EncryptedFile.storage_state=='pending'
    ).values(storage_state='discarding').returning(EncryptedFile))).scalar_one_or_none()
    if row is None:
        existing = (await db.execute(select(EncryptedFile).where(
            EncryptedFile.id == file_id, EncryptedFile.sender_device_id == device.device_id
        ))).scalar_one_or_none()
        if existing is None or existing.storage_state == 'discarded':return None
        if existing.storage_state != 'discarding':
            raise HTTPException(409,'Committed encrypted files cannot be discarded')
        row = existing
    if _discard_path(row) is None:
        raise HTTPException(409, 'Encrypted file metadata is invalid')
    await db.commit()
    await _finish_discards(db, [row])
    return None

@router.get('/{file_id}')
async def download_encrypted_file(file_id:str,current:tuple=Depends(get_current_user),db:AsyncSession=Depends(get_db)):
    require_control_plane()
    if not settings.FILES_ENABLED:raise HTTPException(503,'File service is not enabled on this node')
    user,device=current
    if not await allow_file_download(device.device_id):raise HTTPException(429,'Too many downloads; try again later')
    row=(await db.execute(select(EncryptedFile).where(EncryptedFile.id==file_id))).scalar_one_or_none()
    if row is None or row.storage_state!='ready':raise HTTPException(404,'File not found')
    await require_conversation_access(db,row.conversation_id,user.id,'file')
    base=Path(settings.FILES_DIR).resolve()
    if row.stored_name!=f'{row.id}.akfenc':raise HTTPException(404,'Encrypted file metadata is invalid')
    path=(base/row.stored_name).resolve()
    if path.parent!=base:raise HTTPException(404,'Encrypted file path is invalid')
    if not path.is_file():raise HTTPException(404,'Encrypted file data is missing')
    async def stream():
        f=await run_in_threadpool(lambda:path.open('rb'))
        try:
            while True:
                chunk=await run_in_threadpool(f.read,settings.FILE_STREAM_CHUNK_BYTES)
                if not chunk:break
                yield chunk
        finally:await run_in_threadpool(f.close)
    headers={'Cache-Control':'no-store','X-AKFES-SHA256':row.sha256_hex or '', 'Content-Disposition':f'attachment; filename="{row.stored_name}"','Content-Length':str(row.size_bytes)}
    return StreamingResponse(stream(),media_type='application/octet-stream',headers=headers)
