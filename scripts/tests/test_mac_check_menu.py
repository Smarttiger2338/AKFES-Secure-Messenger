"""Exercise the Finder menu without opening a browser or a Docker project."""
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
import time
import unittest


@unittest.skipUnless(sys.platform == "darwin", "The Finder launcher runs on macOS")
class MacCheckMenuTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.launcher = root / "AKFES 서버 열기.command"
        shutil.copy2(Path(__file__).resolve().parents[2] / self.launcher.name, self.launcher)
        (root / "scripts").mkdir()
        (root / "scripts/check_local_server.py").write_text(
            "import sys\nprint('checked', *sys.argv[1:])\nsys.exit(7 if sys.argv[1] == 'restart' else 0)\n"
        )
        start = root / "START_AKFES_DOCKER.command"
        start.write_text(
            "#!/usr/bin/env python3\nimport argparse\np = argparse.ArgumentParser()\n"
            "p.add_argument('--open', required=True)\np.add_argument('--no-browser', action='store_true')\n"
            "args = p.parse_args()\nprint('launched', args.open, args.no_browser)\n"
        )
        start.chmod(0o755)

    def test_cli_preserves_start_arguments_and_keeps_checks_separate(self):
        for args, code, expected in (
            ([], 0, "launched messenger False"),
            (["--open", "admin", "--no-browser"], 0, "launched admin True"),
            (["--check"], 0, "checked quick"),
            (["--check-restart"], 7, "checked restart"),
            (["--check-restart", "--project", "akfes-mac-local"], 2, ""),
        ):
            with self.subTest(args=args):
                result = subprocess.run([self.launcher, *args], stdin=subprocess.DEVNULL,
                                        capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, code)
                self.assertEqual(result.stdout.strip(), expected)

    def test_finder_waits_for_return_after_success_or_failure(self):
        for choice, mode, result_code in (("3", "quick", 0), ("4", "restart", 7)):
            with self.subTest(choice=choice):
                terminal, child = os.openpty()
                try:
                    with subprocess.Popen([self.launcher], stdin=child, stdout=child, stderr=child) as process:
                        try:
                            os.write(terminal, (choice + "\n").encode())
                            output = b""
                            deadline = time.monotonic() + 10
                            while "창을 닫으세요".encode() not in output:
                                ready, _, _ = select.select([terminal], [], [], max(0, deadline - time.monotonic()))
                                self.assertTrue(ready, output.decode(errors="replace"))
                                output += os.read(terminal, 4096)
                            self.assertIn(("checked " + mode).encode(), output)
                            self.assertNotIn(b"launched", output)
                            self.assertIsNone(process.poll())
                            os.write(terminal, b"\n")
                            self.assertEqual(process.wait(timeout=5), result_code)
                        finally:
                            if process.poll() is None:
                                process.kill()
                finally:
                    os.close(child)
                    os.close(terminal)
