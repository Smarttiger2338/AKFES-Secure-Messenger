"""Check registration, devices, profiles, and chat navigation against disposable local data."""

from contextlib import ExitStack, contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[1]
CLIENT = ROOT / "client-source/client"
SERVER = ROOT / "server-source/server"
SMOKE_TESTS = (
    ("registration.spec.ts", "registration checks fields"),
    ("messaging.spec.ts", "verified own devices"),
    ("messaging.spec.ts", "optional Arduino login checks"),
    ("messaging.spec.ts", "accepted friends open a peer profile"),
    ("messaging.spec.ts", "server rail keeps channels"),
)


def reserve_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    return sock


@contextmanager
def child(command, cwd, env):
    process = subprocess.Popen(command, cwd=cwd, env=env, start_new_session=os.name == "posix")
    try:
        yield process
    finally:
        if process.poll() is None:
            if os.name == "posix":
                os.killpg(process.pid, signal.SIGTERM)
            else:
                process.terminate()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                if os.name == "posix":
                    os.killpg(process.pid, signal.SIGKILL)
                else:
                    process.kill()
                process.wait()


def wait_ready(process, url):
    deadline = time.monotonic() + 30
    last_error = None
    while process.poll() is None and time.monotonic() < deadline:
        try:
            with urlopen(url, timeout=1) as response:
                if response.status == 200:
                    return
        except OSError as error:
            last_error = str(error)
            time.sleep(0.1)
    raise RuntimeError(f"Test service failed to start on {url} (exit={process.poll()}; {last_error})")


def run(state):
    node = shutil.which("node")
    modules = CLIENT / "node_modules"
    playwright = modules / "@playwright/test/cli.js"
    if not node or not playwright.is_file():
        raise RuntimeError("Install Node 22 and run npm ci in client-source/client before testing.")

    # Only inherit OS/tool settings. Both services start without personal server settings or credentials.
    keep = ("HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PATH", "SYSTEMROOT", "WINDIR",
            "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "CI", "PLAYWRIGHT_BROWSERS_PATH",
            "AKFES_PLAYWRIGHT_CHANNEL")
    env = {name: os.environ[name] for name in keep if name in os.environ}
    with ExitStack() as stack:
        api_socket, web_socket = (stack.enter_context(reserve_port()) for _ in range(2))
        api_port = api_socket.getsockname()[1]
        web_port = web_socket.getsockname()[1]
        api = f"http://127.0.0.1:{api_port}"
        web = f"http://127.0.0.1:{web_port}"
        # No Redis lives in this private directory. Only the in-memory debug fallback is exercised.
        redis = (state / "offline.sock").as_uri().replace("file:", "unix:", 1)
        invite = secrets.token_urlsafe(24)
        env.update(
            PYTHONDONTWRITEBYTECODE="1", DEBUG="true", AUTO_CREATE_SCHEMA="true",
            FILES_DIR=str(state / "files"), DATABASE_URL="sqlite+aiosqlite:///" + (state / "data.db").as_posix(),
            SECRET_KEY=secrets.token_hex(32), ARDUINO_MASTER_SECRET=secrets.token_hex(32),
            REGISTRATION_INVITE_SHA256=sha256(invite.encode()).hexdigest(),
            REQUIRE_FIRST_DEVICE_ARDUINO="false", REQUIRE_DEVICE_POP="true",
            REDIS_URL=redis, REDIS_SECURITY_URL=redis, REDIS_REALTIME_URL=redis,
            REDIS_REQUIRED_FOR_READY="false", REDIS_REALTIME_ENABLED="false", REDIS_REALTIME_SUBSCRIBE_ENABLED="false",
            SECURITY_STATE_LOCAL_FALLBACK="true",
            RATE_LIMIT_REGISTER="120", RATE_LIMIT_LOGIN="120",
            CORS_ORIGINS=json.dumps([web]), WS_ALLOWED_ORIGINS=json.dumps([web]),
            VITE_AKFES_API_BASE=api, VITE_AKFES_AUTH_BASE=api, VITE_AKFES_WS_BASE=api.replace("http:", "ws:"),
            VITE_AKFES_LOCAL_TEST_BUILD="true", AKFES_TEST_URL=web, AKFES_TEST_INVITE=invite,
        )
        api_socket.close()
        api_process = stack.enter_context(child(
            [sys.executable, "-m", "uvicorn", "app.main:app", "--app-dir", str(SERVER),
             "--host", "127.0.0.1", "--port", str(api_port), "--no-access-log"],
            cwd=state, env=env))
        wait_ready(api_process, api + "/health/ready")

        # Keep Vite's cache and env directory in the test workspace, including for parallel local runs.
        vite = state / "web.mjs"
        options = {"configFile": str(CLIENT / "vite.config.ts"), "configLoader": "runner", "root": str(CLIENT),
                   "envDir": str(state), "cacheDir": str(state / "vite-cache"), "logLevel": "error",
                   "server": {"host": "127.0.0.1", "port": web_port, "strictPort": True}}
        vite.write_text(
            f"import {{createServer}} from {json.dumps((modules / 'vite/dist/node/index.js').as_uri())};\n"
            f"const server = await createServer({json.dumps(options)});\nawait server.listen();\n", encoding="utf8")
        web_socket.close()
        web_process = stack.enter_context(child([node, str(vite)], cwd=state, env=env))
        wait_ready(web_process, web)

        failed = False
        for spec, name in SMOKE_TESTS:
            with child([node, str(playwright), "test", f"tests/e2e/{spec}", "--grep", name, "--reporter=list",
                        "--trace", "off", "--output", str(state / "results")], cwd=CLIENT, env=env) as test:
                failed |= test.wait(timeout=150) != 0
        return int(failed)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    with TemporaryDirectory(prefix="akfes-browser-smoke-") as directory:
        sys.exit(run(Path(directory)))
