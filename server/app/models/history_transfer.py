from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Integer, LargeBinary, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class HistoryTransfer(Base):
    __tablename__ = 'history_transfers'

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey('users.id', ondelete='CASCADE'), index=True)
    target_device_id: Mapped[str] = mapped_column(ForeignKey('devices.device_id', ondelete='CASCADE'))
    key_tag: Mapped[str] = mapped_column(String(64))
    # A retired source must not free the slot for a different writer.
    source_device_id: Mapped[str | None] = mapped_column(String(36))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    item_count: Mapped[int] = mapped_column(Integer, default=0)
    stored_bytes: Mapped[int] = mapped_column(Integer, default=0)


class HistoryTransferItem(Base):
    __tablename__ = 'history_transfer_items'
    __table_args__ = (
        UniqueConstraint('transfer_id', 'conversation_id', 'sender_device_id', 'logical_message_id',
                         name='uq_history_transfer_logical'),
        UniqueConstraint('transfer_id', 'nonce', name='uq_history_transfer_nonce'),
        Index('ix_history_transfer_page', 'transfer_id', 'conversation_id', 'sequence'),
        Index('ix_history_transfer_original', 'message_id'),
    )

    sequence: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    transfer_id: Mapped[str] = mapped_column(ForeignKey('history_transfers.id', ondelete='CASCADE'))
    message_id: Mapped[str] = mapped_column(ForeignKey('messages.id', ondelete='CASCADE'))
    conversation_id: Mapped[str] = mapped_column(ForeignKey('conversations.id', ondelete='CASCADE'))
    sender_device_id: Mapped[str] = mapped_column(String(36))
    logical_message_id: Mapped[str] = mapped_column(String(36))
    nonce: Mapped[bytes] = mapped_column(LargeBinary(12))
    ciphertext: Mapped[bytes] = mapped_column(LargeBinary)
