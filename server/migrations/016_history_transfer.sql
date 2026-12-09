BEGIN;
CREATE TABLE IF NOT EXISTS history_transfers (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_device_id VARCHAR(36) NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
    key_tag VARCHAR(64) NOT NULL,
    source_device_id VARCHAR(36),
    expires_at TIMESTAMPTZ NOT NULL,
    item_count INTEGER NOT NULL,
    stored_bytes INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_history_transfers_user_id ON history_transfers (user_id);

CREATE TABLE IF NOT EXISTS history_transfer_items (
    sequence SERIAL PRIMARY KEY,
    transfer_id VARCHAR(36) NOT NULL REFERENCES history_transfers(id) ON DELETE CASCADE,
    message_id VARCHAR(36) NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    conversation_id VARCHAR(36) NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_device_id VARCHAR(36) NOT NULL,
    logical_message_id VARCHAR(36) NOT NULL,
    nonce BYTEA NOT NULL,
    ciphertext BYTEA NOT NULL,
    CONSTRAINT uq_history_transfer_logical UNIQUE (transfer_id, conversation_id, sender_device_id, logical_message_id),
    CONSTRAINT uq_history_transfer_nonce UNIQUE (transfer_id, nonce)
);
CREATE INDEX IF NOT EXISTS ix_history_transfer_page ON history_transfer_items (transfer_id, conversation_id, sequence);
CREATE INDEX IF NOT EXISTS ix_history_transfer_original ON history_transfer_items (message_id);
COMMIT;
