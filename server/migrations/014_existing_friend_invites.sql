BEGIN;
ALTER TABLE friend_invites DROP CONSTRAINT IF EXISTS friend_invites_claimed_user_id_key;
CREATE INDEX IF NOT EXISTS ix_friend_invites_claimed_user_id ON friend_invites (claimed_user_id);
COMMIT;
