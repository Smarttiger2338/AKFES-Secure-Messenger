"""Start or stop the Mac's persistent, loopback-only AKFES installation."""

import argparse
from contextlib import closing
import fcntl
import hashlib
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import uuid


ROOT = Path(__file__).resolve().parents[1]
STATE_ROOT = ROOT / ".akfes-docker"
DEFAULT_PROJECT = "akfes-mac-local"
COMPOSE = ROOT / "server-source/deploy/macos-local/compose.yaml"
DIGESTS = ROOT / "server-source/release/docker-image-digests.env"
FRIEND_NODE = COMPOSE.with_name("compose.friend-node.yaml")
FRIEND_API = COMPOSE.with_name("compose.friend.yaml")
FRIEND_SERVE = COMPOSE.with_name("compose.friend-serve.yaml")
CHECK_COMPOSE = COMPOSE.with_name("compose.check.yaml")
CHECK_PROJECT = re.compile(r"akfes-mac-check-[0-9a-f]{32}")


def docker_environment():
    return {k: v for k, v in os.environ.items() if not k.startswith(("AKFES_LOCAL_", "COMPOSE_"))
            and k not in {"DOCKER_HOST", "DOCKER_CONTEXT", "POSTGRES_IMAGE", "REDIS_IMAGE", "PYTHON_BASE_IMAGE"}}


def compose_command(docker, project, config, isolated_check=False):
    command = docker + ["compose", "-p", project, "-f", str(COMPOSE),
                        "--env-file", str(DIGESTS), "--env-file", str(config)]
    if isolated_check:
        if not CHECK_PROJECT.fullmatch(project):
            raise ValueError("검사 전용 프로젝트 이름을 확인할 수 없습니다.")
        command.extend(["-f", str(CHECK_COMPOSE)])
    return command


def check_images(project):
    return [f"{project}-server:check", f"{project}-web:check"]


def friend_environment(host):
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    if len(host) > 253 or not re.fullmatch(rf"{label}\.{label}\.ts\.net", host):
        raise ValueError("Tailscale 전용 장치의 HTTPS 이름을 확인할 수 없습니다.")
    return {"AKFES_FRIEND_HOST": host, "AKFES_FRIEND_ORIGIN": f"https://{host}"}


def friend_overlays():
    return ["-f", str(FRIEND_NODE), "-f", str(FRIEND_API), "-f", str(FRIEND_SERVE)]


def friend_host_file(state):
    # Only this subdirectory is mounted by the API. The parent also holds
    # operator credentials and remains private to the Mac user.
    directory = state / "friend-share"
    if directory.is_symlink():
        raise ValueError("친구 주소 전용 폴더는 실제 디렉터리여야 합니다.")
    directory.mkdir(exist_ok=True)
    directory.chmod(0o755)
    marker = directory / "host"
    legacy = state / "friend-host"
    if marker.is_symlink() or legacy.is_symlink():
        raise ValueError("친구 주소 설정에는 일반 파일을 사용해 주세요.")
    if legacy.exists():
        save_friend_host(marker, legacy.read_text().strip())
        legacy.unlink()
    return marker


def save_friend_host(marker, host):
    friend_environment(host)
    # Readers on an existing directory mount see either complete hostname.
    with tempfile.NamedTemporaryFile(mode="w", dir=marker.parent, delete=False) as tmp:
        pending = Path(tmp.name)
        try:
            tmp.write(host + "\n")
            tmp.flush()
            os.fchmod(tmp.fileno(), 0o644)
            pending.replace(marker)
        finally:
            pending.unlink(missing_ok=True)


def docker_cli():
    candidates = [shutil.which("docker"), Path.home() / ".docker/bin/docker",
                  "/Applications/Docker.app/Contents/Resources/bin/docker"]
    for candidate in candidates:
        if candidate and os.access(candidate, os.X_OK):
            return [str(candidate), "--context", "desktop-linux"]
    raise ValueError("Docker Desktop을 설치한 뒤 다시 실행해 주세요.")


def new_installation(state, port):
    # Rename the whole directory so a crash cannot publish half a credential set.
    temp = Path(tempfile.mkdtemp(dir=STATE_ROOT))
    try:
        owner = {"username": "local-admin", "user_id": str(uuid.uuid4()),
                 "password": secrets.token_urlsafe(32)}
        invite = secrets.token_urlsafe(24)
        settings = {
            "AKFES_LOCAL_WEB_PORT": port,
            "AKFES_LOCAL_DB_PASSWORD": secrets.token_hex(32),
            "AKFES_LOCAL_APP_SECRET": secrets.token_hex(32),
            "AKFES_LOCAL_ARDUINO_SECRET": secrets.token_hex(32),
            "AKFES_LOCAL_INVITE_SHA256": hashlib.sha256(invite.encode()).hexdigest(),
            "AKFES_LOCAL_ADMIN_USER_IDS": "'" + json.dumps([owner["user_id"]]) + "'",
            "AKFES_LOCAL_ADMIN_MFA_SECRET": secrets.token_hex(32),
        }
        (temp / "compose.env").write_text("".join(f"{k}={v}\n" for k, v in settings.items()))
        (temp / "owner.json").write_text(json.dumps(owner, indent=2) + "\n")
        (temp / "invite-code.txt").write_text(invite + "\n")
        temp.rename(state)
    finally:
        if temp.exists():
            shutil.rmtree(temp)


def volume_names(docker, project, env, *, timeout=None):
    result = subprocess.check_output(docker + ["volume", "ls", "--filter",
        f"label=com.docker.compose.project={project}", "--format", "{{.Name}}"],
        stderr=subprocess.PIPE, env=env, text=True, timeout=timeout)
    return set(result.splitlines())


def check_engine(docker, project, env, action):
    try:
        return volume_names(docker, project, env, timeout=10 if action == "check" else None)
    except subprocess.TimeoutExpired:
        raise ValueError("Docker가 응답하지 않습니다. Docker Desktop에서 엔진 상태를 확인한 뒤 다시 검사해 주세요.") from None
    except subprocess.CalledProcessError as exc:
        if "manually paused" in (exc.stderr or "").lower():
            raise ValueError("Docker Desktop이 일시정지되어 있습니다. Mac 메뉴 막대의 고래 아이콘에서 "
                             "Resume을 누른 뒤 다시 열어 주세요.") from None
        if action == "check":
            raise ValueError("Docker Desktop을 열고 엔진이 준비된 뒤 다시 검사해 주세요.") from None
        if action == "stop":
            raise ValueError("Docker Desktop에 연결할 수 없습니다. 실행 상태를 확인해 주세요.") from None
    print("Docker Desktop을 시작합니다.", flush=True)
    subprocess.run(docker + ["desktop", "start", "--timeout", "180"], env=env, check=True)
    return volume_names(docker, project, env)


def ensure_owner(compose, env, state):
    owner_data = (state / "owner.json").read_bytes()
    # A replaced app may have different admin settings, and a replaced database may be empty.
    containers = subprocess.check_output(compose + ["ps", "-q", "app", "db"], env=env).splitlines()
    receipt = state / "owner-verified.sha256"
    signature = hashlib.sha256(b"\0".join([*sorted(containers), owner_data])).hexdigest()
    can_cache = len(containers) == 2 and len(set(containers)) == 2
    if can_cache and receipt.is_file() and receipt.read_bytes().strip() == signature.encode():
        owner = json.loads(owner_data)
        check = subprocess.run(compose + ["exec", "-T", "db", "psql", "-XAtq", "-v", "ON_ERROR_STOP=1",
            "-U", "akfes", "-d", "akfes", "-v", "owner_id=" + owner["user_id"],
            "-v", "owner_name=" + owner["username"]],
            input="SELECT 1 FROM users WHERE id = :'owner_id' AND username = :'owner_name' AND disabled_at IS NULL;\n",
            env=env, text=True, capture_output=True)
        if check.returncode == 0 and check.stdout.strip() == "1":
            return
    # New or changed installations still use the authoritative transactional bootstrap.
    subprocess.run(compose + ["exec", "-T", "app", "python", "-m", "app.bootstrap_local_owner"],
                   input=owner_data, env=env, check=True)
    if can_cache:
        pending = receipt.with_suffix(".tmp")
        pending.write_text(signature + "\n")
        pending.replace(receipt)


def verify_destination(port, path):
    expected = {"status": "ready", "profile": "all", "database": "ok", "security_redis": "ok", "realtime_redis": "ok"}
    # Connect directly to this installation's loopback port, without proxies or redirects.
    with closing(HTTPConnection("127.0.0.1", port, timeout=10)) as web:
        web.request("GET", "/health/ready")
        response = web.getresponse()
        if response.status != 200:
            raise ValueError("로컬 서버가 아직 준비되지 않았습니다.")
        try:
            ready = json.loads(response.read(16 * 1024))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ValueError("이 포트에서 AKFES 서버의 상태를 읽을 수 없습니다.") from None
        if not isinstance(ready, dict) or any(ready.get(key) != value for key, value in expected.items()):
            raise ValueError("로컬 데이터베이스와 메신저 연결 상태를 확인할 수 없습니다.")
        web.request("GET", path)
        page = web.getresponse()
        if page.status != 200 or b'id="root"' not in page.read(256 * 1024):
            raise ValueError("선택한 메신저 화면을 불러오지 못했습니다.")


def run(args):
    if args.isolated_check and not CHECK_PROJECT.fullmatch(args.project):
        raise ValueError("검사는 전용 프로젝트에서만 실행할 수 있습니다.")
    state = STATE_ROOT / args.project
    if args.action == "login":
        if not (state / "owner.json").is_file():
            raise ValueError("먼저 START_AKFES_DOCKER.command를 실행해 주세요.")
        owner = json.loads((state / "owner.json").read_text())
        print(f"관리자 아이디  {owner['username']}\n최초 비밀번호  {owner['password']}")
        print(f"회원가입 초대 코드  {(state / 'invite-code.txt').read_text().strip()}")
        return

    docker = docker_cli()
    # A Finder launch and a terminal launch must resolve the same local engine and secrets.
    env = docker_environment()
    current = check_engine(docker, args.project, env, "check" if args.isolated_check else args.action)
    if not state.exists():
        if args.action == "stop":
            raise ValueError("이 프로젝트의 Docker 실행 설정이 없습니다.")
        if current:
            raise ValueError(f"기존 데이터 볼륨을 발견했습니다. 이 Mac의 설정 폴더를 복구해 주세요. {state}")
        new_installation(state, args.port or 1425)

    config = state / "compose.env"
    if not all(p.is_file() for p in (config, state / "owner.json", state / "invite-code.txt")):
        raise ValueError(f"로컬 설정 파일이 누락되었습니다. 기존 설정을 복구해 주세요. {state}")
    port = int(dict(line.split("=", 1) for line in config.read_text().splitlines())["AKFES_LOCAL_WEB_PORT"])
    if args.port is not None and args.port != port:
        raise ValueError(f"이 설치의 브라우저 장치 키는 기존 포트 {port}에 연결되어 있습니다.")
    compose = compose_command(docker, args.project, config, args.isolated_check)
    friend_config = friend_host_file(state)
    if friend_config.exists() and not args.isolated_check and not args.local_only:
        env.update(friend_environment(friend_config.read_text().strip()))
        compose += friend_overlays()
    if args.action == "stop":
        subprocess.run(compose + ["stop"], check=True, env=env)
        print("로컬 서버를 종료했습니다. Docker 볼륨과 계정 설정은 보관됩니다.")
        return

    manifest = state / "volumes.json"
    if manifest.exists() and not set(json.loads(manifest.read_text())).issubset(current):
        raise ValueError("기존 Docker 볼륨이 누락되었습니다. 해당 볼륨을 복구한 뒤 다시 시작해 주세요.")
    images = check_images(args.project) if args.isolated_check else ["akfes-mac-server:local", "akfes-mac-web:local"]
    images_ready = subprocess.run(docker + ["image", "inspect", *images],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env).returncode == 0
    build = ["--build"] if args.build or not images_ready else []
    print("로컬 서버와 저장소를 확인합니다." if not build else "서버 이미지를 빌드하고 저장소를 확인합니다.", flush=True)
    subprocess.run(compose + ["up", "-d", "--wait", "--wait-timeout", "180", *build],
                   env=env, check=True)
    ensure_owner(compose, env, state)
    base = f"http://127.0.0.1:{port}"
    path = "/" if args.open == "messenger" else "/admin"
    verify_destination(port, path)
    if not manifest.exists():
        names = volume_names(docker, args.project, env)
        if not names:
            raise ValueError("영구 저장용 Docker 볼륨을 확인할 수 없습니다.")
        pending = manifest.with_suffix(".tmp")
        pending.write_text(json.dumps(sorted(names)) + "\n")
        pending.replace(manifest)
    print(f"관리자 패널  {base}/admin\n메신저  {base}/\n로그인 정보  AKFES_DOCKER_LOGIN.command", flush=True)
    if not args.no_browser:
        subprocess.run(["open", base + path], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("start", "stop", "login"))
    parser.add_argument("--open", choices=("messenger", "admin"), default="admin", help="시작 후 열 화면")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--build", action="store_true", help="rebuild application images from current source")
    parser.add_argument("--isolated-check", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--local-only", action="store_true", help="기본 Mac 서비스만 시작하거나 종료")
    parser.add_argument("--project", default=DEFAULT_PROJECT, help="use independent configuration and Docker volumes")
    parser.add_argument("--port", type=int, help="loopback port for a new installation (default 1425)")
    args = parser.parse_args()
    if not re.fullmatch(r"akfes-mac-[a-z0-9][a-z0-9-]{0,47}", args.project):
        parser.error("프로젝트 이름은 akfes-mac-으로 시작하는 영문 소문자·숫자·하이픈이어야 합니다.")
    if args.port is not None and not 1024 <= args.port <= 65535:
        parser.error("1024~65535 사이 포트를 지정해 주세요.")
    os.umask(0o077)
    STATE_ROOT.mkdir(mode=0o700, exist_ok=True)
    with (STATE_ROOT / f".{args.project}.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("먼저 실행한 서버 작업이 끝나기를 기다립니다.", flush=True)
            fcntl.flock(lock, fcntl.LOCK_EX)
        run(args)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, HTTPException, subprocess.CalledProcessError) as exc:
        sys.exit(f"AKFES Docker 실행 안내 — {exc}")
