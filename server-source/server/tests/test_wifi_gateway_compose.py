"""Render both Mac sharing modes without starting a Docker engine."""
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[3]
DEPLOY = ROOT / "server-source/deploy/macos-local"
OWNER_ID = "00000000-0000-4000-8000-000000000001"


def services(extras, host, origin):
    docker = shutil.which("docker") or "/Applications/Docker.app/Contents/Resources/bin/docker"
    if not os.path.isfile(docker):
        pytest.skip("Docker Compose CLI is required for the offline config check")
    # Resolve interpolation from fixtures. No local project credential files are loaded.
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("AKFES_", "COMPOSE_", "DOCKER_"))}
    env.update(AKFES_LOCAL_DB_PASSWORD="fixture", AKFES_LOCAL_APP_SECRET="fixture",
               AKFES_LOCAL_ARDUINO_SECRET="fixture", AKFES_LOCAL_INVITE_SHA256="a" * 64,
               AKFES_LOCAL_ADMIN_USER_IDS=json.dumps([OWNER_ID]), AKFES_LOCAL_ADMIN_MFA_SECRET="fixture",
               AKFES_FRIEND_HOST=host, AKFES_FRIEND_ORIGIN=origin, AKFES_WIFI_BACKEND_PORT="18446")
    args = [docker, "compose", "-p", "akfes-mac-wifitest",
            "--env-file", str(ROOT / "server-source/release/docker-image-digests.env")]
    for filename in ["compose.yaml", *extras]:
        args.extend(["-f", str(DEPLOY / filename)])
    result = subprocess.run(args + ["config", "--format", "json"], env=env, text=True,
                            capture_output=True, check=True, timeout=20)
    return json.loads(result.stdout)["services"]


def test_wifi_and_tailscale_can_share_the_database_without_sharing_their_web_gateway():
    host = "192.168.1.23"
    origin = f"https://{host}:18445"
    wifi = services(["compose.wifi.yaml"], host, origin)
    tailhost = "akfes.example-tail.ts.net"
    tailscale = services(["compose.friend-node.yaml", "compose.friend.yaml", "compose.friend-serve.yaml"],
                         tailhost, f"https://{tailhost}")

    shared = {"app", "web", "db", "security-redis", "realtime-redis"}
    assert wifi.keys() - shared == {"wifi-api", "wifi-web"}
    assert tailscale.keys() - shared == {"friend-api", "friend-web", "friend-vpn"}
    for name in shared:
        assert wifi[name] == tailscale[name]

    api, web = wifi["wifi-api"], wifi["wifi-web"]
    assert api["restart"] == web["restart"] == "no"
    assert not api.get("ports")
    assert [(p["host_ip"], p["published"], p["target"]) for p in web["ports"]] == [("127.0.0.1", "18446", 8080)]
    assert set(web["networks"]) == {"wifi-edge"}
    assert set(web["depends_on"]) == {"wifi-api"}
    assert set(api["networks"]) == {"wifi-edge", "default"}
    assert api["networks"]["wifi-edge"]["aliases"] == ["friend-api"]
    assert "friend-api" not in api["networks"]["default"].get("aliases", [])
    assert api["volumes"] == tailscale["friend-api"]["volumes"]
    assert api["environment"]["ROUTE_PROFILE"] == "home-friend"
    assert json.loads(api["environment"]["FRIEND_LOCAL_ONLY_USER_IDS"]) == [OWNER_ID]
    assert json.loads(api["environment"]["TRUSTED_HOSTS"]) == [host]
    assert json.loads(api["environment"]["CORS_ORIGINS"]) == [origin]
    assert api["environment"]["CORS_ORIGINS"] == api["environment"]["WS_ALLOWED_ORIGINS"]
    assert web["environment"]["AKFES_FRIEND_ORIGIN"] == origin
    assert web["build"]["args"]["AKFES_WEB_SAME_ORIGIN"] == "true"
    assert tailscale["friend-web"]["environment"]["AKFES_FRIEND_HOST"] == tailhost
    assert not tailscale["friend-web"].get("ports")
    assert tailscale["friend-web"]["network_mode"] == "service:friend-vpn"
