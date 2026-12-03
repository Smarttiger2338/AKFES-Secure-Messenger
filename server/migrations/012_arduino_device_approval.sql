-- For a manual migration with enrolled devices, first SET
-- akfes.legacy_hardware_approval to the old REQUIRE_FIRST_DEVICE_ARDUINO value.
-- The normal application schema upgrade reads this from its own configuration.
BEGIN;
DO $$
DECLARE
    legacy_setting TEXT := current_setting('akfes.legacy_hardware_approval', TRUE);
BEGIN
    IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema=current_schema()
               AND table_name='users' AND column_name='arduino_device_approval') THEN
        RETURN;
    END IF;
    ALTER TABLE users ADD COLUMN arduino_device_approval BOOLEAN NOT NULL DEFAULT FALSE;
    IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema=current_schema()
               AND table_name='devices' AND column_name='arduino_pin_key_wrapped') THEN
        IF EXISTS (SELECT FROM devices WHERE status='approved' AND revoked_at IS NULL
                   AND arduino_pin_key_wrapped IS NOT NULL) THEN
            IF legacy_setting IS NULL OR lower(legacy_setting) NOT IN ('true','false') THEN
                RAISE EXCEPTION 'Set akfes.legacy_hardware_approval to the existing true/false hardware policy';
            END IF;
            IF lower(legacy_setting)='true' THEN
                UPDATE users SET arduino_device_approval=TRUE WHERE EXISTS (
                    SELECT FROM devices WHERE devices.user_id=users.id AND status='approved'
                        AND revoked_at IS NULL AND arduino_pin_key_wrapped IS NOT NULL);
            END IF;
        END IF;
    END IF;
END $$;
COMMIT;
