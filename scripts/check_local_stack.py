"""Exercise the Mac Docker launcher in a private, disposable Compose project."""
from contextlib import suppress
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import uuid

import local_docker


def command(argv, env, message, *, stdin=None, timeout=180):
    # The Python launcher can itself be running Compose or BuildKit. Stop the whole
    # command before cleanup, including on Ctrl+C or a timeout during a build.
    with subprocess.Popen(argv, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, start_new_session=True) as child:
        try:
            stdout, stderr = child.communicate(stdin, timeout=timeout)
        except BaseException as exc:
            with suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGTERM)
            try:
                child.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)
                child.communicate()
            if isinstance(exc, subprocess.TimeoutExpired):
                raise RuntimeError(f"{message} 제한 시간을 넘겼습니다.") from None
            raise
        if child.returncode:
            detail = stderr.lower()
            if "manually paused" in detail or "docker desktop이 일시정지" in detail:
                raise RuntimeError("Docker가 일시정지되어 있습니다. 고래 메뉴에서 Resume을 누른 뒤 다시 검사해 주세요.")
            if "port is already allocated" in detail or "address already in use" in detail:
                raise RuntimeError("다른 프로그램이 검사 포트를 먼저 사용했습니다. 다시 검사하면 새 포트를 선택합니다.")
            if "no space left on device" in detail:
                raise RuntimeError("Docker의 디스크 공간이 부족합니다. 여유 공간을 확보한 뒤 다시 검사해 주세요.")
            if any(reason in detail for reason in ("failed to resolve source metadata", "could not resolve host", "no such host")):
                raise RuntimeError("검사 이미지의 빌드 자료를 받을 수 없습니다. Docker의 인터넷 연결을 확인해 주세요.")
            raise RuntimeError(message)
        return stdout.strip()


def run_stack_check(report):
    project = "akfes-mac-check-" + uuid.uuid4().hex
    state = local_docker.STATE_ROOT / project
    lock = state.parent / f".{project}.lock"
    env = local_docker.docker_environment()

    def inspect_engine():
        docker = local_docker.docker_cli()
        volumes = local_docker.check_engine(docker, project, env, "check")
        if volumes or state.exists() or lock.exists():
            raise RuntimeError("다른 검사가 같은 공간을 사용 중입니다. 다시 실행해 주세요.")
        return docker

    docker = report("Docker 준비 상태 확인", inspect_engine)
    compose = local_docker.compose_command(docker, project, state / "compose.env", isolated_check=True)
    label = f"label=com.docker.compose.project={project}"
    images = local_docker.check_images(project)

    def containers(running=False):
        return command(docker + ["ps", "-q" if running else "-aq", "--filter", label], env,
                       "검사 컨테이너 상태를 확인할 수 없습니다.").splitlines()

    def tags():
        output = command(docker + ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", "--filter",
                                   f"reference={project}-*:check"], env, "검사 이미지를 확인할 수 없습니다.")
        return [name for name in images if name in output.splitlines()]

    def networks():
        return command(docker + ["network", "ls", "-q", "--filter", label], env, "검사 네트워크를 확인할 수 없습니다.")

    def allocate():
        if containers() or networks() or tags():
            raise RuntimeError("이미 사용 중인 검사 공간입니다. 다시 실행해 주세요.")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            return sock.getsockname()[1]

    port = report("검사 전용 공간과 포트 확인", allocate)
    launcher = str(Path(local_docker.__file__).resolve())

    def launch(action, destination="messenger"):
        command([sys.executable, launcher, action, "--project", project, "--port", str(port),
                 "--isolated-check", "--no-browser", "--open", destination], env,
                "검사 서버를 시작하지 못했습니다. Docker의 디스크 공간과 빌드 연결을 확인해 주세요."
                if action == "start" else "검사 서버를 종료하지 못했습니다.", timeout=900)

    def read_owner_event():
        owner = json.loads((state / "owner.json").read_bytes())
        sql = """
            SELECT u.id, e.event_id, md5(row_to_json(u)::text), md5(row_to_json(e)::text)
            FROM users u JOIN security_audit_events e ON e.user_id = u.id
            WHERE u.id = :'owner_id' AND u.username = :'owner_name' AND u.disabled_at IS NULL
              AND e.action = 'admin.local_owner_created' AND e.result = 'allowed';
        """
        record = command(compose + ["exec", "-T", "db", "psql", "-XAtq", "-U", "akfes", "-d", "akfes",
            "-v", "ON_ERROR_STOP=1", "-v", "owner_id=" + owner["user_id"], "-v", "owner_name=" + owner["username"]],
            env, "PostgreSQL에서 관리자와 감사 기록을 읽을 수 없습니다.", stdin=sql)
        if len(record.splitlines()) != 1 or len(record.split("|")) != 4:
            raise RuntimeError("첫 관리자와 해당 계정의 생성 감사 기록을 확인할 수 없습니다.")
        return record

    def inspect_first_start():
        local_docker.verify_destination(port, "/")
        local_docker.verify_destination(port, "/admin")
        ids = set(containers(running=True))
        if len(ids) != 5:
            raise RuntimeError("검사 서버의 기본 서비스 5개가 모두 실행되지 않았습니다.")
        return read_owner_event(), ids

    def reopen():
        launch("start", "admin")
        if set(containers(running=True)) != original_containers:
            raise RuntimeError("다시 여는 동안 기존 검사 컨테이너가 교체되었습니다.")

    def restart():
        launch("stop")
        if containers(running=True):
            raise RuntimeError("검사 서버 종료 후에도 실행 중인 서비스가 있습니다.")
        launch("start")

    def verify_records():
        if read_owner_event() != original_record:
            raise RuntimeError("재시작 후 관리자 계정 또는 최초 감사 기록이 변경되었습니다.")

    def cleanup():
        # This project and port were generated here. Only delete its settings once
        # both the container and storage inventories confirm that it is gone.
        if (state / "compose.env").is_file():
            command(compose + ["down", "--volumes"], env, f"검사 프로젝트 {project}의 Docker 자원을 정리하지 못했습니다.")
        if containers() or local_docker.volume_names(docker, project, env, timeout=10) or networks():
            raise RuntimeError(f"검사 프로젝트 {project}의 Docker 자원이 남아 있습니다.")
        remaining = tags()
        if remaining:
            command(docker + ["image", "rm", *remaining], env, f"검사 프로젝트 {project}의 이미지를 정리하지 못했습니다.")
            if tags():
                raise RuntimeError("검사 이미지가 아직 남아 있습니다.")
        if state.is_dir():
            shutil.rmtree(state)
        lock.unlink(missing_ok=True)

    def finish():
        try:
            cleanup()
        except (RuntimeError, OSError, subprocess.SubprocessError):
            raise RuntimeError(f"검사 공간 {project} 정리를 완료하지 못했습니다. Docker Desktop을 켜고 "
                               "이 이름의 컨테이너·볼륨·이미지를 정리한 뒤 다시 검사해 주세요.") from None

    try:
        report("새 검사 서버 시작", lambda: launch("start"))
        original_record, original_containers = report("메신저·관리자 화면과 PostgreSQL·Redis 확인", inspect_first_start)
        report("실행 중인 서버 다시 열기", reopen)
        report("검사 서버 종료 후 다시 시작", restart)
        report("재시작 전후 관리자·감사 기록 비교", verify_records)
    finally:
        report("검사 환경 정리", finish)
