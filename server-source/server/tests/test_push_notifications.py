import json
import os

os.environ.setdefault("DEBUG", "true")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("AUTO_CREATE_SCHEMA", "true")

import httpx
import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from app.core.database import Base
from app.models import schemas
from app.models.device import Device
from app.models.push import PushRegistration
from app.models.user import User
from app.push import APNSProvider, decrypt_device_token, encrypt_device_token, token_digest, validate_push_configuration
from app.routers import notifications


@pytest.mark.asyncio
async def test_push_registration_is_encrypted_reassigned_and_removed(monkeypatch):
    key = Fernet.generate_key().decode("ascii")
    monkeypatch.setattr(settings, "APNS_ENABLED", True)
    monkeypatch.setattr(settings, "APNS_TOKEN_ENCRYPTION_KEY", key)

    async def allow(_):
        return True

    monkeypatch.setattr(notifications, "allow_push_register", allow)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with sessions() as db:
            user = User(id="user", username="push_user", password_hash="unused")
            first = Device(device_id="device-1", user_id=user.id, identity_public_key="identity", device_name="iPhone", status="approved")
            second = Device(device_id="device-2", user_id=user.id, identity_public_key="identity2", device_name="iPad", status="approved")
            db.add_all([user, first, second])
            await db.commit()
            token = "ab" * 32
            body = schemas.APNSRegistrationRequest(token=token, environment="sandbox")
            response = await notifications.register_apns(body, current=(user, first), db=db)
            await db.commit()
            assert response.device_id == first.device_id
            row = await db.get(PushRegistration, first.device_id)
            assert row is not None and token not in row.token_ciphertext
            assert decrypt_device_token(row.token_ciphertext) == token
            assert row.token_sha256 == token_digest(token)

            await notifications.register_apns(body, current=(user, second), db=db)
            await db.commit()
            rows = list((await db.execute(select(PushRegistration))).scalars().all())
            assert [row.device_id for row in rows] == [second.device_id]

            await notifications.unregister_apns(current=(user, second), db=db)
            await db.commit()
            assert (await db.execute(select(PushRegistration))).scalar_one_or_none() is None
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_unapproved_device_cannot_register_push(monkeypatch):
    monkeypatch.setattr(settings, "APNS_ENABLED", True)
    monkeypatch.setattr(settings, "APNS_TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode("ascii"))
    user = User(id="user", username="pending_push", password_hash="unused")
    device = Device(device_id="device", user_id=user.id, identity_public_key="identity", device_name="iPhone", status="pending")
    with pytest.raises(HTTPException) as denied:
        await notifications.register_apns(
            schemas.APNSRegistrationRequest(token="cd" * 32, environment="sandbox"),
            current=(user, device),
            db=None,
        )
    assert denied.value.status_code == 403


@pytest.mark.asyncio
async def test_apns_request_uses_privacy_payload_and_invalidates_unregistered(monkeypatch):
    monkeypatch.setattr(settings, "APNS_ENABLED", True)
    monkeypatch.setattr(settings, "APNS_TOPIC", "io.example.akfes")
    monkeypatch.setattr(settings, "APNS_TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode("ascii"))
    token = "ef" * 32
    registration = PushRegistration(
        device_id="device",
        token_sha256=token_digest(token),
        token_ciphertext=encrypt_device_token(token),
        environment="sandbox",
    )
    payload = {
        "aps": {"alert": {"title": "AKFES", "body": "안전한 메시지가 도착했습니다."}},
        "event": "new_message",
        "conversation_id": "conversation",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "api.sandbox.push.apple.com"
        assert request.url.path.endswith(token)
        assert request.headers["apns-topic"] == "io.example.akfes"
        assert request.headers["apns-push-type"] == "alert"
        sent = json.loads(request.content)
        assert "ciphertext" not in json.dumps(sent)
        assert "sender" not in json.dumps(sent)
        return httpx.Response(410, json={"reason": "Unregistered"})

    provider = APNSProvider()
    provider._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    async def authorization():
        return "provider-token"

    monkeypatch.setattr(provider, "_authorization", authorization)
    try:
        delivered, invalid = await provider.send(registration, payload, "conversation")
        assert delivered is False and invalid is True
    finally:
        await provider.close()


def test_push_configuration_requires_p256_signing_key(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "APNS_TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode("ascii"))
    key_file = tmp_path / "AuthKey_TEST.p8"
    p256 = ec.generate_private_key(ec.SECP256R1())
    key_file.write_bytes(p256.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ))
    monkeypatch.setattr(settings, "APNS_KEY_FILE", str(key_file))
    validate_push_configuration()

    rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    key_file.write_bytes(rsa_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ))
    with pytest.raises(RuntimeError, match="P-256"):
        validate_push_configuration()


def test_push_token_requires_complete_hex_bytes_and_is_normalized():
    body = schemas.APNSRegistrationRequest(token="AB" * 16, environment="sandbox")
    assert body.token == "ab" * 16
    with pytest.raises(ValueError, match="complete bytes"):
        schemas.APNSRegistrationRequest(token="a" * 33, environment="sandbox")
