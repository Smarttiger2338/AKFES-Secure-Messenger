from types import SimpleNamespace
import secrets
import uuid

from fastapi.testclient import TestClient
import pytest

from app.core import device_approval
from app.core.config import settings
from app.main import app
from app.models.device import Device
from test_recovery_pin_and_sync import _device_payload


@pytest.fixture
def pending_request(monkeypatch):
    async def allow_fixture_registration(_key):
        return True

    monkeypatch.setattr(settings, "REQUIRE_FIRST_DEVICE_ARDUINO", False)
    monkeypatch.setattr("app.routers.auth.allow_registration", allow_fixture_registration)
    password = secrets.token_urlsafe(24)
    with TestClient(app, base_url="http://localhost") as client:
        def register():
            payload = _device_payload(f"trust_{uuid.uuid4().hex[:10]}", password)
            response = client.post("/api/auth/register", json=payload)
            assert response.status_code == 201, response.text
            return payload, response.json()

        first_payload, first = register()
        _, other = register()
        next_payload = _device_payload(first_payload["username"], password, "New browser")
        login = client.post("/api/auth/login", json=next_payload)
        assert login.status_code == 200, login.text
        target = login.json()
        assert target["requires_approval"] and target["trusted_approval_available"]
        headers = lambda auth: {"Authorization": "Bearer " + auth["session_token"]}
        path = "/api/auth/devices/" + target["device_id"] + "/confirm"
        body = {key: next_payload[key] for key in ("identity_public_key", "device_public_key", "password")}
        body["approval_code"] = target["approval_code"]
        yield client, first, other, target, headers, path, body, next_payload


def test_ordinary_approval_requires_trusted_owner_and_fresh_confirmation(pending_request):
    client, first, other, target, headers, path, body, next_payload = pending_request
    owner_headers = headers(first)
    pending_headers = headers(target)
    devices = client.get("/api/devices", headers=owner_headers).json()["devices"]
    listed = next(row for row in devices if row["device_id"] == target["device_id"])
    assert listed["trusted_approval_available"] and listed["approval_code"] is None
    assert client.post(path, headers=pending_headers, json=body).status_code == 403
    assert client.post(path, headers=headers(other), json=body).status_code == 404
    assert client.post(path, headers=owner_headers, json={**body, "password": secrets.token_urlsafe(24)}).status_code == 403
    wrong_code = format(int(body["approval_code"], 16) ^ 1, "08X")
    assert client.post(path, headers=owner_headers, json={**body, "approval_code": wrong_code}).status_code == 409
    assert client.post(path, headers=owner_headers, json={**body, "device_public_key": body["identity_public_key"]}).status_code == 409
    assert client.get("/api/conversations", headers=pending_headers).status_code == 403
    assert client.post("/api/arduino/bootstrap-provisioning", headers=pending_headers, json={}).status_code == 403

    assert client.post(path.replace("/api/auth/", "/api/"), headers=owner_headers, json=body).status_code == 404
    accepted = client.post(path, headers=owner_headers, json=body)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["status"] == "approved"
    assert client.post(path, headers=owner_headers, json=body).status_code == 409
    assert client.get("/api/auth/device-status", headers=pending_headers).status_code == 401
    login = client.post("/api/auth/login", json={**next_payload, "device_id": target["device_id"]})
    assert login.status_code == 200, login.text
    assert not login.json()["requires_approval"] and login.json()["approval_code"] is None
    new_headers = headers(login.json())
    assert client.get("/api/conversations", headers=new_headers).status_code == 200
    gate = client.post("/api/keys/secret-gate", headers=new_headers, json={
        "public_key": body["device_public_key"], "signature": next_payload["device_key_signature"],
    })
    assert gate.status_code == 428, gate.text


def test_hardware_policy_and_rate_limit_apply_before_approval(pending_request, monkeypatch):
    client, first, _, target, headers, path, body, _ = pending_request
    monkeypatch.setattr(settings, "REQUIRE_FIRST_DEVICE_ARDUINO", True)
    untouched = client.post(path, headers=headers(first), json=body)
    assert untouched.status_code == 403
    status = client.get("/api/auth/device-status", headers=headers(target)).json()
    assert not status["trusted_approval_available"] and status["requires_approval"]
    legacy = client.post(path.replace("/api/auth/", "/api/").replace("/confirm", "/approve"), headers=headers(first))
    assert legacy.status_code == 428
    monkeypatch.setattr(settings, "REQUIRE_FIRST_DEVICE_ARDUINO", False)
    monkeypatch.setattr(settings, "RATE_LIMIT_LOGIN", 1)
    wrong = client.post(path, headers=headers(first), json={**body, "password": secrets.token_urlsafe(24)})
    assert wrong.status_code == 403
    limited = client.post(path, headers=headers(first), json=body)
    assert limited.status_code == 429
    assert client.get("/api/conversations", headers=headers(target)).status_code == 403


def test_code_is_bound_to_the_request_and_expires(monkeypatch):
    monkeypatch.setattr(settings, "REQUIRE_FIRST_DEVICE_ARDUINO", False)
    now = [3000]
    monkeypatch.setattr(device_approval, "time", SimpleNamespace(time=lambda: now[0]))
    device = Device(device_id=str(uuid.uuid4()), user_id=str(uuid.uuid4()), session_version=1,
                    status="pending", identity_public_key="initial-identity", device_public_key="initial-encryption")
    password_hash = secrets.token_hex(32)
    code = device_approval.approval_code(device, password_hash)
    assert device_approval.approval_code(device) is None
    for attribute, replacement in [
        ("device_id", str(uuid.uuid4())), ("user_id", str(uuid.uuid4())), ("session_version", 2),
        ("pending_identity_public_key", "changed-identity"), ("pending_device_public_key", "changed-encryption"),
    ]:
        old = getattr(device, attribute)
        setattr(device, attribute, replacement)
        assert not device_approval.matches_approval_code(device, code, password_hash)
        setattr(device, attribute, old)
    now[0] += device_approval.CODE_WINDOW_SECONDS
    assert device_approval.matches_approval_code(device, code, password_hash)
    now[0] += device_approval.CODE_WINDOW_SECONDS
    assert not device_approval.matches_approval_code(device, code, password_hash)


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", ["actor", "target", "password"])
async def test_activation_rechecks_the_snapshot_at_the_write(changed):
    from fastapi import HTTPException
    from sqlalchemy import select, update

    from app.core.database import AsyncSessionLocal, init_db
    from app.models.user import User

    await init_db()
    async with AsyncSessionLocal() as db:
        password_hash = secrets.token_hex(32)
        user = User(id=str(uuid.uuid4()), username="race_" + uuid.uuid4().hex[:10], password_hash=password_hash)
        binding = _device_payload(user.username, secrets.token_urlsafe(24))
        keys = {name: binding[name] for name in ("identity_public_key", "device_public_key", "device_key_signature")}
        actor = Device(user_id=user.id, device_name="Trusted", status="approved", **keys)
        target = Device(user_id=user.id, device_name="Waiting", status="pending", **keys)
        db.add_all([user, actor, target])
        await db.flush()
        if changed == "password":
            change = update(User).where(User.id == user.id).values(password_hash=secrets.token_hex(32))
        else:
            changed_id = actor.device_id if changed == "actor" else target.device_id
            change = update(Device).where(Device.device_id == changed_id).values(session_version=Device.session_version + 1)
        # The approval handler still holds the snapshot from before this change.
        await db.execute(change.execution_options(synchronize_session=False))
        with pytest.raises(HTTPException) as refused:
            await device_approval.activate_pending_device(db, target, actor, "trusted_device", password_hash)
        assert refused.value.status_code == 409
        assert await db.scalar(select(Device.status).where(Device.device_id == target.device_id)) == "pending"
