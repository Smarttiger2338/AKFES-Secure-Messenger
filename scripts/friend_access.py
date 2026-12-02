"""Manage the private AKFES endpoint and prepare an invitation on the owner's Mac."""

import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import time
from urllib.parse import urlencode

from local_docker import (COMPOSE, DEFAULT_PROJECT, DIGESTS, FRIEND_NODE, ROOT,
                          STATE_ROOT, docker_cli, friend_environment, friend_host_file,
                          friend_overlays, save_friend_host)


def private_service(config, host):
    name = host + ":443"
    return (set(config.get("TCP", {})) == {"443"}
            and config["TCP"]["443"].get("HTTPS") is True
            and set(config.get("Web", {})) == {name}
            and config["Web"][name].get("Handlers") == {"/": {"Proxy": "http://127.0.0.1:8080"}}
            and not any(config.get("AllowFunnel", {}).values()))


def run(action, handle):
    state = STATE_ROOT / DEFAULT_PROJECT
    if action == "start":
        subprocess.run([sys.executable, str(ROOT / "scripts/local_docker.py"), "start", "--no-browser"], check=True)
    if not (state / "compose.env").is_file():
        raise ValueError("먼저 START_AKFES_DOCKER.command로 Mac 서버를 시작해 주세요.")
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("AKFES_LOCAL_", "AKFES_FRIEND_", "COMPOSE_"))
           and k not in {"DOCKER_HOST", "DOCKER_CONTEXT", "POSTGRES_IMAGE", "REDIS_IMAGE", "PYTHON_BASE_IMAGE"}}
    base = docker_cli() + ["compose", "-p", DEFAULT_PROJECT, "-f", str(COMPOSE),
                           "--env-file", str(DIGESTS), "--env-file", str(state / "compose.env")]
    node = base + ["-f", str(FRIEND_NODE)]
    cli = node + ["exec", "-T", "friend-vpn", "tailscale"]
    stack = base + friend_overlays()
    if action == "invite":
        # The existing credentials launcher also prints the administrator password.
        print("친구에게 별도로 전달할 AKFES 가입 코드")
        print((state / "invite-code.txt").read_text().strip())
        return
    if action == "link":
        name = handle if handle is not None else input("이 Mac에서 사용하는 본인의 AKFES 아이디  ")
        name = name.strip().removeprefix("@").lower()
        if not re.fullmatch(r"[a-z0-9_.-]{3,64}", name):
            raise ValueError("AKFES 아이디는 영문·숫자·점·밑줄·하이픈으로 3~64자입니다.")
    with (STATE_ROOT / f".{DEFAULT_PROJECT}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        marker = friend_host_file(state)
        if action == "stop":
            if marker.exists():
                env.update(friend_environment(marker.read_text().strip()))
                subprocess.run(stack + ["stop", "friend-web", "friend-api", "friend-vpn"], env=env, check=True)
                marker.unlink()
            else:
                subprocess.run(node + ["stop", "friend-vpn"], env=env, check=True)
            print("친구 접속을 껐습니다. Mac 안에서는 기존 주소를 사용할 수 있습니다.")
            return
        if action == "start":
            subprocess.run(node + ["up", "-d", "--no-deps", "friend-vpn"], env=env, check=True)
        status_cmd = cli + ["status", "--json"]
        deadline = time.monotonic() + 20
        while True:
            result = subprocess.run(status_cmd, env=env, capture_output=True, text=True)
            if result.stdout.strip():
                status = json.loads(result.stdout)
                if status.get("BackendState") not in {None, "NoState", "Starting"}:
                    break
            if action != "start" or time.monotonic() >= deadline:
                raise ValueError("친구 접속 장치가 준비되지 않았습니다. 친구 접속 메뉴에서 켜 주세요.")
            time.sleep(.4)
        if action == "start" and status.get("BackendState") != "Running":
            print("표시되는 Tailscale 공식 주소에서 전용 장치 등록을 완료해 주세요.", flush=True)
            subprocess.run(cli + ["up", "--hostname=akfes-messenger", "--accept-dns=false",
                                  "--accept-routes=false", "--timeout=5m"], env=env, check=True)
            status = json.loads(subprocess.check_output(status_cmd, env=env))
        if status.get("BackendState") != "Running":
            raise ValueError("전용 장치가 Tailscale에 연결되지 않았습니다. 친구 접속 메뉴에서 다시 켜 주세요.")
        host = status["Self"]["DNSName"].removesuffix(".")
        env.update(friend_environment(host))
        if action == "start":
            # Keep the ordinary app and database in place during a friend-only build.
            subprocess.run(stack + ["build", "friend-api", "friend-web"], env=env, check=True)
            subprocess.run(stack + ["up", "-d", "--no-deps", "--wait", "friend-api"], env=env, check=True)
            subprocess.run(stack + ["up", "-d", "--no-deps", "--wait", "friend-web"], env=env, check=True)
            subprocess.run(cli + ["serve", "--bg", "--https=443", "http://127.0.0.1:8080"], env=env, check=True)
        routing = json.loads(subprocess.check_output(cli + ["serve", "status", "--json"], env=env))
        if not private_service(routing, host):
            raise ValueError("메신저 전용 비공개 HTTPS 설정을 확인할 수 없습니다.")
        rows = subprocess.check_output(stack + ["ps", "--format", "json", "friend-web", "friend-api"], env=env, text=True)
        healthy = {row.get("Service") for row in map(json.loads, rows.splitlines()) if row.get("Health") == "healthy"}
        if healthy != {"friend-api", "friend-web"}:
            raise ValueError("친구용 메신저가 준비되지 않았습니다. 친구 접속 메뉴에서 다시 켜 주세요.")
        if action == "start":
            save_friend_host(marker, host)
        elif not marker.exists() or marker.read_text().strip() != host:
            raise ValueError("현재 장치 주소를 저장하려면 친구 접속 메뉴에서 켜기를 실행해 주세요.")
        print(f"친구 전용 메신저  https://{host}/")
        if action == "link":
            result = subprocess.run(base + ["exec", "-T", "db", "psql", "-XAtq", "-U", "akfes", "-d", "akfes",
                                            "-v", "ON_ERROR_STOP=1", "-v", "handle=" + name], env=env,
                                    input="SELECT discoverable_by_username FROM users WHERE username=:'handle' AND disabled_at IS NULL;\n",
                                    capture_output=True, text=True, check=True).stdout.strip()
            if result == "f":
                raise ValueError("먼저 AKFES 프로필에서 ‘아이디 검색 허용’을 켜야 친구가 찾을 수 있습니다.")
            if result != "t":
                raise ValueError("이 Mac의 메신저에서 해당 아이디를 찾을 수 없습니다. 대화 목록 위쪽의 아이디를 확인해 주세요.")
            print(f"친구에게 보낼 대화 링크  https://{host}/#{urlencode({'contact': name})}")
            print("처음 연결하는 친구는 Tailscale 장치 공유를 먼저 수락해야 합니다.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("start", "stop", "status", "link", "invite"))
    parser.add_argument("--handle", help="owner's existing AKFES handle for a contact link")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        run(args.action, args.handle)
    except (OSError, ValueError, KeyError, EOFError, subprocess.CalledProcessError) as exc:
        sys.exit(f"AKFES 친구 접속 안내 — {exc}")
