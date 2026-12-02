import base64
import json
import uuid
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi.testclient import TestClient

from app.core.config import settings
from app.main import app
from test_recovery_pin_and_sync import _device_payload


def test_valid_new_signature_for_same_keys_does_not_revoke_device_trust(monkeypatch):
    async def allow_test_registration(_key):
        return True

    monkeypatch.setattr("app.routers.auth.allow_registration", allow_test_registration)
    # Public-only samples captured from two real CryptoKit signing operations
    # on the iOS simulator. Both bind exactly the same device key and identity.
    vector = json.loads((Path(__file__).parent / "fixtures/ios_resigned_device.json").read_text())
    public = Ed25519PublicKey.from_public_bytes(base64.b64decode(vector["identity_public_key"]))
    message = f"AKFES-DEVICE-KEY-v1|{vector['device_public_key']}".encode()
    assert vector["signature_first"] != vector["signature_second"]
    for name in ("signature_first", "signature_second"):
        public.verify(base64.b64decode(vector[name]), message)

    monkeypatch.setattr(settings, "REQUIRE_FIRST_DEVICE_ARDUINO", False)
    monkeypatch.setattr(settings, "REQUIRE_DEVICE_POP", False)
    payload = {
        "username": f"resigned_{uuid.uuid4().hex[:10]}", "password": "correct horse battery staple",
        "device_name": "iOS CryptoKit device", "identity_public_key": vector["identity_public_key"],
        "device_public_key": vector["device_public_key"], "device_key_signature": vector["signature_first"],
    }
    with TestClient(app, base_url="http://localhost") as client:
        created = client.post("/api/auth/register", json=payload)
        assert created.status_code == 201, created.text
        device_id = created.json()["device_id"]
        login = {**payload, "device_id": device_id, "device_key_signature": vector["signature_second"]}
        returned = client.post("/api/auth/login", json=login)
        assert returned.status_code == 200, returned.text
        assert returned.json()["device_id"] == device_id
        assert returned.json()["requires_approval"] is False
        assert returned.json()["key_changed"] is False

        invalid = client.post("/api/auth/login", json={**login, "device_key_signature": base64.b64encode(bytes(64)).decode()})
        assert invalid.status_code == 400
        still_approved = client.get("/api/auth/device-status", headers={"Authorization": f"Bearer {returned.json()['session_token']}"})
        assert still_approved.json()["requires_approval"] is False

        changed_keys = _device_payload(payload["username"], payload["password"])
        changed = client.post("/api/auth/login", json={**changed_keys, "device_id": device_id})
        assert changed.status_code == 409, changed.text
        assert client.get("/api/devices", headers={"Authorization": f"Bearer {returned.json()['session_token']}"}).status_code == 200
