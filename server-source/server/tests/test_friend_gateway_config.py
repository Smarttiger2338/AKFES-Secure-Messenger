from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from app.core.config import Settings
from app.core.friend_gateway import local_account_blocked, validate_friend_gateway


def gateway_settings():
    return Settings(
        DEBUG=False, AUTO_CREATE_SCHEMA=False, ARDUINO_VERIFIER_ENABLED=False,
        DATABASE_URL="postgresql+asyncpg://akfes:sample@db:5432/akfes",
        REDIS_SECURITY_URL="redis://security-redis:6379/0", REDIS_REALTIME_URL="redis://realtime-redis:6379/0",
        REDIS_REQUIRED_FOR_READY=True, REQUIRE_DEVICE_POP=True, JWT_PRIVATE_KEY_FILE="/keys/private.pem",
        REGISTRATION_INVITE_SHA256="a" * 64, TRUSTED_HOSTS=["akfes.example.test"],
        FRIEND_LOCAL_ONLY_USER_IDS=[],
        CORS_ORIGINS=["https://akfes.example.test:8443"], WS_ALLOWED_ORIGINS=["https://akfes.example.test:8443"],
    )


def test_home_friend_settings_accept_same_host_docker_and_exact_browser_origin():
    validate_friend_gateway(gateway_settings())


@pytest.mark.parametrize("changes", [
    {"DEBUG": True}, {"ADMIN_USER_IDS": ["admin"]}, {"ARDUINO_VERIFIER_ENABLED": True},
    {"REQUIRE_DEVICE_POP": False}, {"REGISTRATION_INVITE_SHA256": ""},
    {"SECURITY_STATE_LOCAL_FALLBACK": True}, {"TRUSTED_HOSTS": ["*"]},
    {"FRIEND_LOCAL_ONLY_USER_IDS": None}, {"FRIEND_LOCAL_ONLY_USER_IDS": ["*"]},
    {"WS_ALLOWED_ORIGINS": ["*"]}, {"REDIS_SECURITY_URL": "redis://remote.example:6379"},
    {"DATABASE_URL": "postgresql+asyncpg://akfes:sample@remote.example/akfes"},
    {"CORS_ORIGINS": ["http://akfes.example.test"], "WS_ALLOWED_ORIGINS": ["http://akfes.example.test"]},
    {"CORS_ORIGINS": ["https://akfes.example.test:8443:443"], "WS_ALLOWED_ORIGINS": ["https://akfes.example.test:8443:443"]},
])
def test_home_friend_gateway_rejects_unsafe_configuration(changes):
    with pytest.raises(RuntimeError):
        validate_friend_gateway(gateway_settings().model_copy(update=changes))


def test_only_management_subjects_are_local_only_on_the_friend_gateway():
    owner = "00000000-0000-4000-8000-000000000001"
    config = gateway_settings().model_copy(update={"ROUTE_PROFILE": "home-friend", "FRIEND_LOCAL_ONLY_USER_IDS": [owner]})
    validate_friend_gateway(config)
    assert local_account_blocked(config, owner)
    assert not local_account_blocked(config, "00000000-0000-4000-8000-000000000002")
    assert not local_account_blocked(config.model_copy(update={"ROUTE_PROFILE": "all"}), owner)


@pytest.mark.asyncio
async def test_owner_cannot_resume_enrollment_sign_in_or_use_a_local_session_at_the_friend_api(monkeypatch):
    from app.core import security
    from app.routers import auth

    owner = "00000000-0000-4000-8000-000000000001"
    monkeypatch.setattr(auth.settings, "ROUTE_PROFILE", "home-friend")
    monkeypatch.setattr(auth.settings, "FRIEND_LOCAL_ONLY_USER_IDS", [owner])
    monkeypatch.setattr(auth, "allow_login", AsyncMock(return_value=True))
    monkeypatch.setattr(auth, "allow_registration", AsyncMock(return_value=True))
    monkeypatch.setattr(auth, "_verify_invite", lambda _: True)
    monkeypatch.setattr(auth, "verify_password_async", AsyncMock(return_value=True))
    user = SimpleNamespace(id=owner, password_hash="fixture")
    db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(scalar_one_or_none=lambda: user)))
    request = SimpleNamespace(client=SimpleNamespace(host="test-client"))
    body = SimpleNamespace(username="local-owner", password="test-password", invite_code="fixture")
    for operation, status in [(auth.register, 403), (auth.login, 401)]:
        with pytest.raises(HTTPException) as exc:
            await operation(body, request, db)
        assert exc.value.status_code == status
    with pytest.raises(HTTPException) as issue:
        security.create_access_token(owner, "fixture-device")
    assert issue.value.status_code == 401
    monkeypatch.setattr(security, "decode_access_token", lambda _: (owner, "fixture-device", 1))
    with pytest.raises(HTTPException) as session:
        await security.resolve_session_token("fixture-token", db, allow_pending=True)
    assert session.value.status_code == 401
