ALTER TABLE push_registrations ADD COLUMN IF NOT EXISTS removal_digest VARCHAR(64);
