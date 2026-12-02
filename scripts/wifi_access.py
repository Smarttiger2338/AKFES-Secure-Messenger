"""Open the friend web gateway on the active Mac Wi-Fi address for this session."""
import fcntl
from http.client import HTTPSConnection
import ipaddress
import os
import re
import shutil
import signal
import ssl
import subprocess
import sys
from contextlib import closing

import local_docker
from wifi_tls import LOCAL_NETWORKS, prepare_tls


PORT = 18445
BACKEND_PORT = 18446


def wifi_address():
    ports = subprocess.check_output(["/usr/sbin/networksetup", "-listallhardwareports"], text=True)
    for device in re.findall(r"Hardware Port: (?:Wi-Fi|AirPort)\s+Device: (en[0-9]+)", ports):
        info = subprocess.check_output(["/sbin/ifconfig", device], text=True)
        for host, mask in re.findall(r"\binet (\d+(?:\.\d+){3}) netmask (0x[0-9a-fA-F]+)", info):
            if "status: active" in info and any(ipaddress.IPv4Address(host) in network for network in LOCAL_NETWORKS):
                return host, str(ipaddress.IPv4Address(int(mask, 16)))
    raise ValueError("Mac을 친구와 같은 Wi-Fi에 연결한 뒤 다시 실행해 주세요.")


def serve():
    host, mask = wifi_address()
    origin = f"https://{host}:{PORT}"
    project = local_docker.DEFAULT_PROJECT
    state = local_docker.STATE_ROOT / project
    node = local_docker.ROOT / ".local-test/toolchains/node22/bin/node"
    if not node.is_file():
        node = shutil.which("node")
    if not node:
        raise ValueError("Wi-Fi 접속을 열려면 이 Mac에 Node.js가 필요합니다.")
    local_docker.STATE_ROOT.mkdir(mode=0o700, exist_ok=True)
    with (local_docker.STATE_ROOT / ".wifi-session.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("Wi-Fi 친구 접속 창이 이미 열려 있습니다. 그 창에 표시된 주소를 사용하세요.") from None
        subprocess.run([sys.executable, local_docker.__file__, "start", "--local-only", "--no-browser"], check=True)
        tls = state / "wifi-tls" / host
        public_cert, _ = prepare_tls(tls, host)
        env = local_docker.docker_environment()
        env.update(AKFES_FRIEND_HOST=host, AKFES_FRIEND_ORIGIN=origin, AKFES_WIFI_BACKEND_PORT=str(BACKEND_PORT),
                   COMPOSE_IGNORE_ORPHANS="true")
        compose = local_docker.compose_command(local_docker.docker_cli(), project, state / "compose.env")
        compose += ["-f", str(local_docker.COMPOSE.with_name("compose.wifi.yaml"))]
        proxy = None
        try:
            subprocess.run(compose + ["up", "-d", "--no-deps", "--build", "--wait", "--wait-timeout", "180",
                                      "wifi-api", "wifi-web"], env=env, check=True)
            proxy = subprocess.Popen([node, local_docker.ROOT / "scripts/wifi_web_proxy.mjs", host, mask,
                                      str(PORT), str(BACKEND_PORT), tls], stdout=subprocess.PIPE, text=True)
            if proxy.stdout.readline().strip() != "READY":
                raise ValueError("Wi-Fi 접속 포트를 열지 못했습니다.")
            trust = ssl.create_default_context(cadata=ssl.DER_cert_to_PEM_cert(public_cert.read_bytes()))
            with closing(HTTPSConnection(host, PORT, context=trust, timeout=5)) as web:
                web.request("GET", "/")
                page = web.getresponse()
                if page.status != 200 or b'id="root"' not in page.read(256 * 1024):
                    raise ValueError("친구용 메신저 화면이 아직 준비되지 않았습니다.")
            print(f"\n친구 접속 주소  {origin}/\n처음 접속할 때 친구에게 보낼 공개 인증서  {public_cert}"
                  "\n친구 접속을 닫으려면 이 창에서 Ctrl+C를 누르세요.", flush=True)
            if proxy.wait() != 0:
                raise ValueError("Wi-Fi 연결이 종료됐습니다.")
        finally:
            if proxy is not None:
                if proxy.poll() is None:
                    proxy.terminate()
                proxy.wait()
            subprocess.run(compose + ["stop", "wifi-web", "wifi-api"], env=env, check=True)


def stop(_number, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    os.umask(0o077)
    signal.signal(signal.SIGHUP, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        serve()
    except KeyboardInterrupt:
        print("Wi-Fi 친구 접속을 닫았습니다.")
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f"Wi-Fi 접속 안내 — {exc}")
