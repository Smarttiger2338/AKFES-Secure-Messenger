import asyncio
import hashlib
import logging
import time
from pathlib import Path

import httpx
import jwt
from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives.asymmetric.ec import EllipticCurvePrivateKey, SECP256R1
from cryptography.hazmat.primitives.serialization import load_pem_private_key
from sqlalchemy import and_, delete, select, tuple_

from app.core.config import settings
from app.core.database import AsyncSessionLocal
from app.models.conversation import ConversationMember
from app.models.device import Device
from app.models.push import PushRegistration

logger = logging.getLogger(__name__)
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
_background_tasks: set[asyncio.Task] = set()


def token_digest(token: str) -> str:
    return hashlib.sha256(token.lower().encode("ascii")).hexdigest()


def _fernet() -> Fernet:
    if not settings.APNS_TOKEN_ENCRYPTION_KEY:
        raise RuntimeError("APNS token encryption key is not configured")
    return Fernet(settings.APNS_TOKEN_ENCRYPTION_KEY.encode("ascii"))


def encrypt_device_token(token: str) -> str:
    return _fernet().encrypt(token.lower().encode("ascii")).decode("ascii")


def decrypt_device_token(ciphertext: str) -> str:
    try:
        return _fernet().decrypt(ciphertext.encode("ascii")).decode("ascii")
    except InvalidToken as exc:
        raise RuntimeError("Stored APNS token cannot be decrypted") from exc


def validate_push_configuration() -> None:
    _fernet()
    key = load_pem_private_key(Path(settings.APNS_KEY_FILE).read_bytes(), password=None)
    if not isinstance(key, EllipticCurvePrivateKey) or not isinstance(key.curve, SECP256R1):
        raise RuntimeError("APNS signing key must be a P-256 private key")


class APNSProvider:
    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None
        self._jwt: str | None = None
        self._jwt_created_at = 0
        self._lock = asyncio.Lock()

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def _authorization(self) -> str:
        now = int(time.time())
        async with self._lock:
            if self._jwt is not None and now - self._jwt_created_at < 50 * 60:
                return self._jwt
            key = Path(settings.APNS_KEY_FILE).read_text(encoding="utf-8")
            self._jwt = jwt.encode(
                {"iss": settings.APNS_TEAM_ID, "iat": now},
                key,
                algorithm="ES256",
                headers={"kid": settings.APNS_KEY_ID},
            )
            self._jwt_created_at = now
            return self._jwt

    async def send(
        self,
        registration: PushRegistration,
        payload: dict,
        collapse_id: str,
    ) -> tuple[bool, bool]:
        """Return (delivered, token_is_permanently_invalid)."""
        if not settings.APNS_ENABLED:
            return False, False
        if self._client is None:
            self._client = httpx.AsyncClient(
                http2=True,
                timeout=httpx.Timeout(settings.APNS_TIMEOUT_SECONDS),
                limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
            )
        token = decrypt_device_token(registration.token_ciphertext)
        host = "api.sandbox.push.apple.com" if registration.environment == "sandbox" else "api.push.apple.com"
        headers = {
            "authorization": f"bearer {await self._authorization()}",
            "apns-topic": settings.APNS_TOPIC,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "apns-expiration": str(int(time.time()) + 3600),
            "apns-collapse-id": collapse_id[:64],
        }
        response = await self._client.post(
            f"https://{host}/3/device/{token}",
            headers=headers,
            json=payload,
        )
        if response.status_code == 200:
            return True, False
        try:
            reason = response.json().get("reason", "Unknown")
        except Exception:
            reason = "Unknown"
        invalid = response.status_code == 410 or reason in {"BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"}
        logger.warning(
            "APNS rejected push token=%s status=%s reason=%s",
            registration.token_sha256[:12], response.status_code, reason,
        )
        return False, invalid


provider = APNSProvider()


async def _notify_users(
    user_ids: set[str],
    conversation_id: str,
    sender_device_id: str,
    kind: str,
) -> None:
    if not settings.APNS_ENABLED or not user_ids:
        return
    async with AsyncSessionLocal() as db:
        registrations = list((await db.execute(
            select(PushRegistration)
            .join(Device, Device.device_id == PushRegistration.device_id)
            .join(ConversationMember, and_(
                ConversationMember.conversation_id == conversation_id,
                ConversationMember.user_id == Device.user_id,
            ))
            .where(
                Device.user_id.in_(user_ids),
                Device.device_id != sender_device_id,
                Device.status == "approved",
                Device.revoked_at.is_(None),
                ConversationMember.muted.is_(False),
            )
        )).scalars().all())
        if kind == "request":
            body = "새 대화 요청이 도착했습니다."
            event = "conversation_request"
        else:
            body = "안전한 메시지가 도착했습니다."
            event = "new_message"
        payload = {
            "aps": {
                "alert": {"title": "AKFES", "body": body},
                "sound": "default",
                "thread-id": conversation_id,
            },
            "event": event,
            "conversation_id": conversation_id,
        }
        invalid_registrations: list[tuple[str, str]] = []
        for registration in registrations:
            try:
                _, invalid = await provider.send(registration, {**payload, "device_id": registration.device_id}, conversation_id)
                if invalid:
                    invalid_registrations.append((registration.device_id, registration.token_ciphertext))
            except Exception as exc:
                logger.warning(
                    "APNS delivery failed token=%s error_type=%s",
                    registration.token_sha256[:12], type(exc).__name__,
                )
        if invalid_registrations:
            await db.execute(delete(PushRegistration).where(
                tuple_(PushRegistration.device_id, PushRegistration.token_ciphertext).in_(invalid_registrations)))
            await db.commit()


def schedule_push(
    user_ids: set[str],
    conversation_id: str,
    sender_device_id: str,
    kind: str = "message",
) -> None:
    if not settings.APNS_ENABLED or not user_ids:
        return
    task = asyncio.create_task(_notify_users(user_ids, conversation_id, sender_device_id, kind))
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


async def shutdown_push_delivery() -> None:
    tasks = list(_background_tasks)
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    await provider.close()
