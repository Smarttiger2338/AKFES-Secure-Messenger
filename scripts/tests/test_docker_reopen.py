"""Exercise the local owner's warm-start check without touching Docker or real accounts."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import local_docker


class DockerReopenTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name)
        self.owner = {"user_id": "1d8d09ad-4e44-426c-a4b4-b63e10b6485a",
                      "username": "local-admin", "password": "fixture-password-only-" * 2}
        self.owner_file = self.state / "owner.json"
        self.owner_file.write_text(json.dumps(self.owner))
        self.compose = ["docker", "compose", "-p", "akfes-mac-test"]
        self.containers = ["a" * 64, "b" * 64]
        self.row = "1\n"
        self.query_status = 0
        self.bootstrap_status = 0
        self.checks = []
        self.bootstraps = []
        invoked = patch.object(local_docker.subprocess, "run", side_effect=self.docker)
        invoked.start()
        self.addCleanup(invoked.stop)

    def docker(self, argv, **kwargs):
        self.assertEqual(argv[:len(self.compose)], self.compose)
        self.assertNotIn(self.owner["password"], " ".join(argv))
        output, code = "", 0
        if "ps" in argv:
            self.assertIn("app", argv)
            self.assertIn("db", argv)
            output = "\n".join(self.containers) + "\n"
        elif "psql" in argv:
            query = " ".join(argv) + " " + (kwargs.get("input") or "")
            self.checks.append(query.lower())
            output, code = self.row, self.query_status
        elif "app.bootstrap_local_owner" in argv:
            self.bootstraps.append(json.loads(kwargs["input"]))
            code = self.bootstrap_status
        else:
            self.fail(f"Unexpected launcher command {argv}")
        if code and kwargs.get("check"):
            raise subprocess.CalledProcessError(code, argv)
        return subprocess.CompletedProcess(argv, code, output if kwargs.get("text") else output.encode(), "")

    def launch(self):
        local_docker.ensure_owner(self.compose, {}, self.state)

    def test_first_launch_provisions_then_reopen_checks_the_active_owner(self):
        self.launch()
        self.launch()
        self.assertEqual(self.bootstraps, [self.owner])
        self.assertEqual(len(self.checks), 1)
        query = self.checks[0]
        for field in ("id = :'owner_id'", "username = :'owner_name'", "disabled_at is null",
                      self.owner["user_id"], self.owner["username"]):
            self.assertIn(field, query)
        self.assertNotIn(self.owner["password"], query)

    def test_replaced_app_database_or_owner_file_requires_full_verification(self):
        self.launch()
        self.containers[0] = "c" * 64
        self.launch()
        self.containers[1] = "d" * 64
        self.launch()
        changed = {**self.owner, "password": "another-fixture-password-" * 2}
        self.owner_file.write_text(json.dumps(changed))
        self.launch()
        self.assertEqual(self.bootstraps, [self.owner] * 3 + [changed])

    def test_incomplete_container_list_does_not_enable_the_shortcut(self):
        self.containers.pop()
        self.launch()
        self.launch()
        self.assertEqual(self.bootstraps, [self.owner] * 2)
        self.assertFalse(self.checks)

    def test_missing_or_damaged_receipt_is_rebuilt(self):
        self.launch()
        receipt, = set(self.state.iterdir()) - {self.owner_file}
        receipt.unlink()
        self.launch()
        receipt.write_text("interrupted write")
        self.launch()
        self.launch()
        self.assertEqual(self.bootstraps, [self.owner] * 3)
        self.assertEqual(len(self.checks), 1)

    def test_missing_active_owner_or_query_failure_is_not_reported_as_ready(self):
        self.launch()
        self.bootstrap_status = 1
        self.row = ""
        with self.assertRaises(subprocess.CalledProcessError):
            self.launch()
        self.row = "1\n"
        self.query_status = 1
        with self.assertRaises(subprocess.CalledProcessError):
            self.launch()
        self.assertEqual(self.bootstraps, [self.owner] * 3)


class LauncherReadinessTest(unittest.TestCase):
    def test_stopped_desktop_starts_before_checking_saved_volumes_again(self):
        offline = subprocess.CalledProcessError(1, ["docker"], stderr="Cannot connect to the Docker daemon")
        volumes = {"akfes-mac-test_db-data"}
        with patch.object(local_docker, "volume_names", side_effect=[offline, volumes]) as inspect, \
                patch.object(subprocess, "run") as start, patch("builtins.print"):
            self.assertEqual(local_docker.check_engine(["docker"], "akfes-mac-test", {}, "start"), volumes)
            start.assert_called_once_with(["docker", "desktop", "start", "--timeout", "180"], env={}, check=True)
            self.assertEqual(inspect.call_count, 2)

    def test_paused_engine_is_reported_without_starting_docker(self):
        paused = subprocess.CalledProcessError(1, ["docker"], stderr="Docker Desktop is manually paused.")
        with patch.object(local_docker, "volume_names", side_effect=paused), patch.object(subprocess, "run") as start:
            with self.assertRaisesRegex(ValueError, "Resume"):
                local_docker.check_engine(["docker"], "akfes-mac-test", {}, "start")
            start.assert_not_called()

    def test_only_a_ready_local_profile_opens_the_requested_page(self):
        ready = {"status": "ready", "profile": "all", "database": "ok", "security_redis": "ok", "realtime_redis": "ok"}
        for path, profile in (("/", "all"), ("/admin", "all"), ("/admin", "home-friend")):
            with self.subTest(path=path, profile=profile), patch.object(local_docker, "HTTPConnection") as connect:
                web = connect.return_value
                health, page = Mock(status=200), Mock(status=200)
                health.read.return_value = json.dumps({**ready, "profile": profile}).encode()
                page.read.return_value = b'<main id="root"></main>'
                web.getresponse.side_effect = [health, page]
                if profile == "all":
                    local_docker.verify_destination(1425, path)
                    self.assertEqual([c.args for c in web.request.call_args_list], [("GET", "/health/ready"), ("GET", path)])
                else:
                    with self.assertRaises(ValueError):
                        local_docker.verify_destination(1425, path)
                    web.request.assert_called_once_with("GET", "/health/ready")
                connect.assert_called_once_with("127.0.0.1", 1425, timeout=10)


if __name__ == "__main__":
    unittest.main()
