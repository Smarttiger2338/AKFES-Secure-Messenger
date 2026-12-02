"""Build-time HTTPS settings for the installable local Android app."""

import json
from shutil import copyfile
from urllib.parse import urlsplit

from prepare_iphone_test import STATE


def prepare_android_local():
    config = json.loads((STATE / "connection.json").read_text())
    origin = config["origin"]
    parsed = urlsplit(origin)
    if parsed.scheme != "https" or parsed.hostname != config["host"] or parsed.port != config["port"]:
        raise ValueError("Invalid Android local HTTPS origin")
    if parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path:
        raise ValueError("Android local endpoint must be an origin")

    websocket_origin = f"wss://{parsed.netloc}"
    csp = (
        "default-src 'self'; "
        f"connect-src 'self' ipc: https://ipc.localhost {origin} {websocket_origin}; "
        "style-src 'self' 'unsafe-inline'; img-src 'self' data: asset: blob:; "
        "object-src 'none'; frame-src blob:; base-uri 'none'; form-action 'none'"
    )
    (STATE / "tauri.local-android.conf.json").write_text(json.dumps({"app": {"security": {"csp": csp}}}))
    resources = STATE / "debug-resources"
    (resources / "raw").mkdir(parents=True, exist_ok=True)
    (resources / "xml").mkdir(parents=True, exist_ok=True)
    copyfile(STATE / "ca.cer", resources / "raw" / "akfes_local_ca.cer")
    (resources / "xml" / "akfes_network_security.xml").write_text(
        """<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <debug-overrides>
        <trust-anchors>
            <certificates src="@raw/akfes_local_ca" overridePins="false" />
        </trust-anchors>
    </debug-overrides>
</network-security-config>
"""
    )
    print(origin)


if __name__ == "__main__":
    prepare_android_local()
