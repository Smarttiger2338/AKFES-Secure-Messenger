"""Exercise parallel Mac launches with real dependencies, disposable servers and no user data."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request


ROOT = Path(__file__).resolve().parents[2]
START = "START_LOCAL_TEST_MACOS.sh"
STOP = "STOP_LOCAL_TEST_MACOS.sh"


@unittest.skipUnless(sys.platform == "darwin", "Mac launcher uses the system zsh")
class LauncherTest(unittest.TestCase):
    def test_concurrent_installs_and_private_state(self):
        with tempfile.TemporaryDirectory(prefix="akfes-mac-launchers-") as tmp:
            workspace = Path(tmp).resolve()
            web = workspace / "client-source/client"
            server = workspace / "server-source/server"
            for name in [START, STOP, "BUILD_MACOS_APP.sh", "BUILD_ANDROID_APP.sh", "scripts/ensure_macos_dependencies.zsh",
                         "scripts/check_macos_node_install.mjs", "scripts/local_admin.py",
                         "server-source/server/requirements.lock", "client-source/client/index.html",
                         "client-source/client/package.json", "client-source/client/package-lock.json",
                         "client-source/client/vite.config.ts"]:
                dest = workspace / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / name, dest)
            for name in ["server-source/server/app", "client-source/client/src"]:
                shutil.copytree(ROOT / name, workspace / name, ignore=shutil.ignore_patterns("__pycache__"))

            # Reserve all ports together so no two fixtures receive the same port.
            with concurrent.futures.ThreadPoolExecutor() as pool:
                sockets = [socket.socket() for _ in range(9)]
                try:
                    for port_socket in sockets:
                        port_socket.bind(("127.0.0.1", 0))
                    ports = [sock.getsockname()[1] for sock in sockets]
                finally:
                    for sock in sockets:
                        sock.close()
                environments = [dict(os.environ, AKFES_LOCAL_STATE_DIR=str(workspace / f"state-{i}"),
                                AKFES_LOCAL_API_PORT=str(ports[i * 2]), AKFES_LOCAL_WEB_PORT=str(ports[i * 2 + 1]),
                                AKFES_LOCAL_REDIS_PORT=str(ports[-1])) for i in range(4)]
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

                def command(script, env, *args, success=True):
                    result = subprocess.run([str(workspace / script), *args], env=env, cwd=workspace,
                                            text=True, capture_output=True, timeout=180)
                    safe_out = "\n".join(line for line in result.stdout.splitlines() if "Registration invite:" not in line)
                    if success:
                        self.assertEqual(result.returncode, 0, safe_out + "\n" + result.stderr)
                    else:
                        self.assertNotEqual(result.returncode, 0, safe_out)
                    return safe_out + "\n" + result.stderr

                def ready(env, web_required=True):
                    api = f"http://127.0.0.1:{env['AKFES_LOCAL_API_PORT']}/health/ready"
                    with opener.open(api, timeout=3) as response:
                        self.assertEqual(json.load(response)["status"], "ready")
                    if web_required:
                        with opener.open(f"http://127.0.0.1:{env['AKFES_LOCAL_WEB_PORT']}/", timeout=3) as response:
                            self.assertIn(b'id="root"', response.read())

                try:
                    launches = [pool.submit(command, START, env, "--no-browser") for env in environments[:2]]
                    logs = [launch.result() for launch in launches]
                    self.assertEqual(sum("Installing web packages..." in log for log in logs), 1)
                    self.assertEqual(sum("Checking Python packages..." in log for log in logs), 1)
                    for env in environments[:2]:
                        ready(env)
                    node_marker = web / "node_modules/.akfes-package-lock.sha256"
                    py_marker = server / ".venv/.akfes-requirements.sha256"
                    self.assertEqual(node_marker.read_text(), hashlib.sha256((web / "package-lock.json").read_bytes()).hexdigest())
                    self.assertEqual(py_marker.read_text(), hashlib.sha256((server / "requirements.lock").read_bytes()).hexdigest())
                    core = web / "node_modules/playwright-core/lib/coreBundle.js"
                    before = core.stat()

                    # An older installation has npm's completed tree but no new AKFES marker.
                    node_marker.unlink()
                    warm = pool.submit(command, START, environments[2], "--no-browser")
                    while not warm.done():
                        browser_tool = subprocess.run(["node", "-e", "require('playwright')"], cwd=web,
                                                      capture_output=True, timeout=20)
                        self.assertEqual(browser_tool.returncode, 0, browser_tool.stderr)
                        time.sleep(0.05)
                    warm_log = warm.result()
                    self.assertNotIn("Installing web packages...", warm_log)
                    self.assertNotIn("Checking Python packages...", warm_log)
                    self.assertTrue(node_marker.is_file())
                    self.assertEqual((before.st_ino, before.st_mtime_ns),
                                     (core.stat().st_ino, core.stat().st_mtime_ns))
                    for env in environments[:3]:
                        ready(env)

                    # Two starts for a new state must save one invitation and reach the same API.
                    pair = [pool.submit(command, START, environments[3], "--api-only") for _ in range(2)]
                    output = [job.result() for job in pair]
                    self.assertEqual(sum("Existing AKFES local API is ready." in log for log in output), 1)
                    self.assertFalse(any("Installing web packages..." in log for log in output))
                    ready(environments[3], web_required=False)
                    invitations = [Path(env["AKFES_LOCAL_STATE_DIR"], "invite-code.txt").read_bytes() for env in environments]
                    self.assertTrue(all(invitations) and len(set(invitations)) == len(environments))
                    wrong_state = dict(environments[3], AKFES_LOCAL_API_PORT=environments[0]["AKFES_LOCAL_API_PORT"])
                    self.assertIn("another installation", command(START, wrong_state, "--api-only", success=False))

                    for env in environments:
                        command(STOP, env)
                    # Keep the persisted marker and deliberately break this disposable npm tree.
                    # The real Mac and Android build entry points must wait for the repair before
                    # running any native build step. Only the platform compilers are stubbed.
                    (web / "node_modules/playwright/package.json").unlink()
                    (workspace / ".local-test/activate-macos.sh").touch()
                    (workspace / "scripts/prepare_iphone_test.py").write_text("")
                    (workspace / "scripts/prepare_android_local.py").write_text("print('https://127.0.0.1:18445')\n")
                    (web / "scripts").mkdir()
                    (web / "scripts/build-brand-icons.mjs").write_text('import "playwright";\n')
                    shim = workspace / "fixture-bin"
                    shim.mkdir()
                    shim_npm = shim / "npm"
                    shim_npm.write_text("""#!/bin/zsh
set -eu
if [[ "$1" == ci ]]; then
  print -- 'npm ci' >> "$FIXTURE_INSTALL_LOG"
  for iteration in {1..80}; do
    [[ -f "$FIXTURE_RELEASE" ]] && break
    sleep 0.1
  done
  [[ -f "$FIXTURE_RELEASE" ]] || exit 60
elif [[ "$1" == run && "$2" == tauri ]]; then
  node -e "require('playwright'); require.resolve('@tauri-apps/cli')"
  print -- 'Reached native compiler with complete dependency tree'
  exit 75
fi
exec "$FIXTURE_REAL_NPM" "$@"
""")
                    shim_npm.chmod(0o700)
                    install_log = workspace / "repair.log"
                    release = workspace / "repair.release"
                    packaging_env = dict(environments[0], PATH=f"{shim}:{os.environ['PATH']}",
                                         ANDROID_HOME=str(workspace), NDK_HOME=str(workspace),
                                         FIXTURE_REAL_NPM=shutil.which("npm"), FIXTURE_INSTALL_LOG=str(install_log),
                                         FIXTURE_RELEASE=str(release))
                    repairing = pool.submit(command, START, packaging_env, "--no-browser")
                    try:
                        deadline = time.monotonic() + 15
                        while not install_log.exists() and time.monotonic() < deadline and not repairing.done():
                            time.sleep(0.05)
                        self.assertTrue(install_log.exists(), "A partial installation with a marker must be repaired")
                        builds = [pool.submit(command, script, packaging_env, success=False)
                                  for script in ["BUILD_MACOS_APP.sh", "BUILD_ANDROID_APP.sh"]]
                        time.sleep(0.2)
                        self.assertFalse(any(job.done() for job in builds))
                    finally:
                        release.touch()
                    repairing.result()
                    for job in builds:
                        self.assertIn("Reached native compiler with complete dependency tree", job.result())
                    self.assertEqual(install_log.read_text().splitlines(), ["npm ci"])
                    ready(packaging_env)
                finally:
                    for env in environments:
                        command(STOP, env)


if __name__ == "__main__":
    unittest.main()
