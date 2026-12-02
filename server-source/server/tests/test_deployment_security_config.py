from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]


def test_api_security_redis_acl_matches_owned_workflows():
    acl = (ROOT / "server-source/deploy/components/redis/start-security-redis.sh").read_text()
    api = acl.split("user akfes_api_sec", 1)[1].split("user akfes_node2_sec", 1)[0]
    for pattern in (
        "~akfes:ratelimit:conversation-request:*",
        "~akfes:ratelimit:conversation-target:*",
        "~akfes:ratelimit:message-send:*",
        "~akfes:ratelimit:push-register:*",
        "~akfes:ratelimit:contact-verify:*",
        "~akfes:ratelimit:admin-mfa-setup:*",
        "~akfes:ratelimit:admin-step-up:*",
        "~akfes:ratelimit:admin-passkey-options:*",
        "~akfes:contact:*",
        "~akfes:admin:*",
    ):
        assert pattern in api
    for command in ("+del", "+watch", "+unwatch", "+multi", "+exec"):
        assert command in api.split()
    for other_role in (acl.split("user akfes_auth_sec", 1)[1].split("user akfes_api_sec", 1)[0],
                       acl.split("user akfes_node2_sec", 1)[1]):
        assert "+watch" not in other_role.split()
    auth = acl.split("user akfes_auth_sec", 1)[1].split("user akfes_api_sec", 1)[0]
    assert "~akfes:ratelimit:device-confirm:*" in auth
    assert "device-confirm" not in api + acl.split("user akfes_node2_sec", 1)[1]
    assert "ws-message" not in api
    assert "ws-connect" not in api


def test_auth_can_delete_push_token_without_reading_token_material():
    grants = (ROOT / "server-source/deploy/components/postgres/apply-runtime-grants.sql").read_text()
    assert "GRANT DELETE ON TABLE push_registrations TO akfes_auth;" in grants
    assert "GRANT SELECT (device_id) ON TABLE push_registrations TO akfes_auth;" in grants
    assert "GRANT SELECT ON TABLE push_registrations" not in grants


def test_upgrade_preserves_the_installed_device_approval_policy():
    deploy_dir = ROOT / "server-source/deploy/vultr-production"
    installer = (deploy_dir / "first-install.sh").read_text()
    defaults = (deploy_dir / ".env.production.example").read_text()
    assert "REQUIRE_FIRST_DEVICE_ARDUINO=false" in defaults
    assert '"arduino.connect"' in defaults
    assert "if [[ ! -f .env.production ]]; then" in installer
    assert "REQUIRE_FIRST_DEVICE_ARDUINO" not in installer
    assert "ARDUINO_ACTIONS" not in installer


def test_redeploy_applies_bind_mounted_acl_and_database_grant_changes():
    deploy = (ROOT / "server-source/deploy/vultr-production/deploy.sh").read_text()
    assert "docker compose up -d --force-recreate security-redis" in deploy
    assert "docker compose up -d --force-recreate grants" in deploy


def test_realtime_certificate_identity_matches_database_role():
    for relative in (
        "server-source/deploy/vultr-production/generate-production-secrets.sh",
        "server-source/deploy/vultr-production/repair-internal-pki.sh",
    ):
        script = (ROOT / relative).read_text()
        assert "make_cert node2-api akfes_node2 'DNS:akfes-realtime-health' clientAuth" in script
        assert "make_cert node2-api akfes_realtime_health" not in script


def test_app_profiles_do_not_load_the_shared_secret_bundle():
    compose = (ROOT / "server-source/deploy/vultr-production/docker-compose.yml").read_text()
    assert "AKFES_SECRET_ENV" not in compose
    api = compose.split("  api:", 1)[1].split("  realtime:", 1)[0]
    realtime = compose.split("  realtime:", 1)[1].split("  grants:", 1)[0]
    auth = compose.split("  auth:", 1)[1]
    assert "REDIS_SECURITY_AUTH_PASSWORD" not in api
    assert "REDIS_SECURITY_NODE2_PASSWORD" not in api
    assert "REDIS_SECURITY_API_PASSWORD" not in realtime
    assert "REDIS_SECURITY_AUTH_PASSWORD" not in realtime
    assert "REDIS_SECURITY_API_PASSWORD" not in auth
    assert "REDIS_SECURITY_NODE2_PASSWORD" not in auth
    assert "ADMIN_USER_IDS: '${ADMIN_USER_IDS:-[]}'" in api
    assert "ADMIN_USERNAMES: '[]'" in api
    assert "ADMIN_USER_IDS: '[]'" in auth and "ADMIN_USER_IDS: '[]'" in realtime
    assert "ADMIN_MFA_ENCRYPTION_KEY" in api
    assert "ADMIN_MFA_ENCRYPTION_KEY: NOT-PROVISIONED-IN-REALTIME" in realtime
    assert "ARDUINO_MASTER_SECRET: ${ARDUINO_MASTER_SECRET" in auth


def test_backup_is_noninteractive_consistent_and_resumes_services():
    backup = (ROOT / "server-source/deploy/vultr-production/backup.sh").read_text()
    assert "docker compose stop auth api" in backup
    assert 'export PGPASSWORD="$POSTGRES_API_PASSWORD"' in backup
    assert "tar --numeric-owner --one-file-system" in backup
    assert "trap on_exit EXIT" in backup
    assert "docker compose up -d api grants auth" in backup
    assert "http://127.0.0.1:18001/health/ready" in backup
    assert "http://127.0.0.1:18003/health/ready" in backup


def test_test_data_cleanup_recognizes_push_registration_table():
    cleanup = (ROOT / "server-source/deploy/vultr-production/clean-all-test-data.sh").read_text()
    allowed = cleanup.split('allowed_tables_sql="', 1)[1].split('"', 1)[0]
    assert "'push_registrations'" in allowed


def test_production_lock_contains_apns_http2_stack():
    lock = (ROOT / "server-source/server/requirements.lock").read_text()
    for package in ("h2==4.4.1", "hpack==4.2.0", "hyperframe==6.1.0"):
        assert package in lock


def test_windows_local_admin_requires_explicit_account_ids():
    docker = (ROOT / "START_LOCAL_TEST.ps1").read_text()
    standalone = (ROOT / "START_LOCAL_TEST_NO_DOCKER.ps1").read_text()
    compose = (ROOT / "server-source/deploy/windows-local/compose.yaml").read_text()
    assert "AKFES_LOCAL_ADMIN_USER_IDS=[]" in docker
    assert "AKFES_LOCAL_ADMIN_USERNAMES" not in docker + compose
    assert "ADMIN_USERNAMES: '[]'" in compose
    assert "ADMIN_USER_IDS: '${AKFES_LOCAL_ADMIN_USER_IDS:-[]}'" in compose
    assert "$env:ADMIN_USERNAMES = '[]'" in standalone
    assert "$env:ADMIN_USER_IDS = if ($env:AKFES_LOCAL_ADMIN_USER_IDS) { $env:AKFES_LOCAL_ADMIN_USER_IDS } else { '[]' }" in standalone
