BEGIN;
CREATE TABLE IF NOT EXISTS friend_invites (
    invite_id VARCHAR(36) PRIMARY KEY,
    token_digest VARCHAR(64) NOT NULL UNIQUE,
    inviter_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    claimed_user_id VARCHAR(36) UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    conversation_id VARCHAR(36) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_friend_invites_issuer_created ON friend_invites (inviter_id, created_at);
COMMIT;
