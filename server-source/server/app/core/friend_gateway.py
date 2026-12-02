import re
from urllib.parse import urlsplit

from app.core.config import Settings


def local_account_blocked(config: Settings, user_id: str) -> bool:
    return config.ROUTE_PROFILE == "home-friend" and user_id in (config.FRIEND_LOCAL_ONLY_USER_IDS or ())


def validate_friend_gateway(config: Settings) -> None:
    """The private Mac gateway uses the existing single-host Docker data network."""
    if (config.DEBUG or config.AUTO_CREATE_SCHEMA or config.ARDUINO_VERIFIER_ENABLED
            or config.SECURITY_STATE_LOCAL_FALLBACK or config.ADMIN_USER_IDS or config.ADMIN_USERNAMES
            or config.DB_LOG_SQL or config.APNS_ENABLED):
        raise RuntimeError("The friend gateway cannot run with local debug or management capabilities")
    if config.FRIEND_LOCAL_ONLY_USER_IDS is None or any(
            not re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", value)
            for value in config.FRIEND_LOCAL_ONLY_USER_IDS):
        raise RuntimeError("The friend gateway requires the Mac's list of local-only account IDs")
    if not (config.AUTH_ISSUER_ENABLED and config.JWT_PRIVATE_KEY_FILE and config.REQUIRE_DEVICE_POP
            and config.REDIS_REQUIRED_FOR_READY and config.REDIS_REALTIME_SUBSCRIBE_ENABLED
            and re.fullmatch(r"[0-9a-f]{64}", config.REGISTRATION_INVITE_SHA256)):
        raise RuntimeError("The friend gateway requires signed sessions, device proof, invited registration and Redis")
    if len(config.CORS_ORIGINS) != 1 or config.CORS_ORIGINS != config.WS_ALLOWED_ORIGINS:
        raise RuntimeError("The friend gateway requires a single shared HTTPS web and WebSocket origin")
    if len(config.TRUSTED_HOSTS) != 1:
        raise RuntimeError("The friend gateway must use its exact HTTPS hostname")
    host = config.TRUSTED_HOSTS[0]
    label = r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
    authority = re.fullmatch(rf"https://{re.escape(host)}(?::([1-9][0-9]{{0,4}}))?", config.CORS_ORIGINS[0])
    if (not re.fullmatch(rf"{label}(?:\.{label})+", host) or not authority
            or (authority[1] and int(authority[1]) > 65535)):
        raise RuntimeError("The friend gateway must use its exact HTTPS hostname and port")
    db = urlsplit(config.DATABASE_URL)
    if db.scheme != "postgresql+asyncpg" or db.hostname != "db" or db.port not in (None, 5432) or db.query or db.fragment:
        raise RuntimeError("The friend gateway database must be on the Mac Docker data network")
    if (config.REDIS_SECURITY_URL != "redis://security-redis:6379/0"
            or config.REDIS_REALTIME_URL != "redis://realtime-redis:6379/0"):
        raise RuntimeError("The friend gateway Redis services must be on the Mac Docker data network")
