import re
from urllib.parse import urlsplit

from app.core.config import Settings


DNS_LABEL = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'


def friend_invite_origins(config: Settings) -> list[str]:
    """Only an explicitly configured HTTPS origin can receive a registration credential."""
    raw = config.FRIEND_INVITE_PUBLIC_ORIGIN
    if not raw.isascii() or not re.fullmatch(r'https://[a-zA-Z0-9.\-]+(?::[0-9]{1,5})?', raw):
        return []
    parsed = urlsplit(raw)
    host = parsed.hostname
    if not host or len(host) > 253 or not all(re.fullmatch(DNS_LABEL, label) for label in host.split('.')):
        return []
    try:
        port = parsed.port
    except ValueError:
        return []
    if port == 0:
        return []
    return ['https://' + host + (f':{port}' if port and port != 443 else '')]
