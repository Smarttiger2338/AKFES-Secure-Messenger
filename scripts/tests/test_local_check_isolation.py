"""Offline checks for the temporary Docker project's ownership and cleanup."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import check_local_stack
import local_docker


class IsolatedCheckTest(unittest.TestCase):
    def test_only_check_projects_can_use_the_check_overlay(self):
        for project in (local_docker.DEFAULT_PROJECT, "akfes-mac-other", "akfes-mac-check-"):
            with self.subTest(project=project), self.assertRaises(ValueError):
                local_docker.compose_command(["docker"], project, Path("compose.env"), isolated_check=True)
        project = "akfes-mac-check-" + uuid.uuid4().hex
        command = local_docker.compose_command(["docker"], project, Path("compose.env"), isolated_check=True)
        self.assertIn(str(local_docker.CHECK_COMPOSE), command)
        self.assertTrue(all(project in tag for tag in local_docker.check_images(project)))

    def test_unavailable_engine_is_never_started_by_a_check(self):
        offline = subprocess.CalledProcessError(1, ["docker"], stderr="Cannot connect to the Docker daemon")
        with patch.object(local_docker, "volume_names", side_effect=offline), patch.object(subprocess, "run") as start:
            with self.assertRaises(ValueError):
                local_docker.check_engine(["docker"], "akfes-mac-check-" + uuid.uuid4().hex, {}, "check")
            start.assert_not_called()

    def test_existing_project_settings_are_never_launched_or_removed(self):
        identifier = uuid.uuid4()
        with tempfile.TemporaryDirectory() as temp, patch.object(local_docker, "STATE_ROOT", Path(temp)), \
                patch.object(check_local_stack.uuid, "uuid4", return_value=identifier), \
                patch.object(local_docker, "docker_cli", return_value=["docker"]), \
                patch.object(local_docker, "check_engine", return_value=set()), patch.object(check_local_stack, "command") as cmd:
            state = Path(temp) / ("akfes-mac-check-" + identifier.hex)
            state.mkdir()
            marker = state / "original"
            marker.write_text("existing")
            with self.assertRaises(RuntimeError):
                check_local_stack.run_stack_check(lambda _label, check: check())
            self.assertEqual(marker.read_text(), "existing")
            cmd.assert_not_called()


if __name__ == "__main__":
    unittest.main()
