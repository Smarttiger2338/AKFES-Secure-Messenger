import gzip
import io
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile


ROOT = Path(__file__).resolve().parents[2]
CHECK = ROOT / "scripts/check_publish.py"


class PublishCheckTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-q")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "core.hooksPath", os.devnull)
        self.git("config", "commit.gpgsign", "false")
        (self.repo / ".gitignore").write_bytes((ROOT / ".gitignore").read_bytes())

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True)

    def run_check(self, *args):
        return subprocess.run([sys.executable, str(CHECK), *args],
                              cwd=self.repo, capture_output=True, text=True)

    def test_ignored_files_stay_out_and_forced_index_entries_are_reported(self):
        for name in ("credentials.p8", "debug.jks", "invite-code.txt", "host.env"):
            (self.repo / name).write_text("private-local-fixture")
        (self.repo / ".env.example").write_text("SECRET_KEY=")
        self.assertEqual(self.run_check().returncode, 0)
        self.git("add", "-f", "host.env")
        result = self.run_check("--staged")
        self.assertEqual(result.returncode, 1)
        self.assertIn("host.env", result.stderr)
        self.assertNotIn("private-local-fixture", result.stderr + result.stdout)

    def test_copying_local_docker_settings_into_a_public_example_is_reported(self):
        value = "X" * 32
        (self.repo / ".env.example").write_text("AKFES_LOCAL_APP_SECRET=" + value + "\n")
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("literal deployment credential", result.stderr)
        self.assertNotIn(value, result.stderr + result.stdout)

    def test_staged_and_past_secrets_detected_after_working_file_is_clean(self):
        filename = self.repo / "notes.txt"
        marker = "github_" + "pat_" + "X" * 45
        filename.write_text(marker)
        self.git("add", "notes.txt")
        filename.write_text("fixed")
        self.assertEqual(self.run_check().returncode, 0)
        staged = self.run_check("--staged")
        self.assertEqual(staged.returncode, 1)
        self.assertIn("index:", staged.stderr)
        self.assertNotIn(marker, staged.stdout + staged.stderr)
        self.git("commit", "-qm", "disposable fixture")
        self.git("add", "notes.txt")
        self.git("commit", "-qm", "replace fixture")
        history = self.run_check("--history")
        self.assertEqual(history.returncode, 1)
        self.assertIn("history (2 commits)", history.stderr)
        self.assertNotIn(marker, history.stdout + history.stderr)

    def test_content_sniffing_includes_renamed_databases_and_keys(self):
        (self.repo / "renamed.bin").write_bytes(b"SQLite format 3" + bytes([0]) + b"test")
        (self.repo / "renamed.md").write_text("-----BEGIN " + "OPENSSH PRIVATE KEY-----")
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("SQLite database", result.stderr)
        self.assertIn("private key", result.stderr)

    def test_firmware_envelope_required_in_working_files_and_index(self):
        path = self.repo / "client-source/arduino/firmware-source.tar.gz.age"
        path.parent.mkdir(parents=True)
        flag = "--require-firmware-archive"
        self.assertIn("archive missing", self.run_check(flag).stderr)
        path.write_bytes(b"age-encryption.org/v1\nnot an age envelope")
        self.git("add", "-f", str(path))
        self.assertIn("invalid age", self.run_check(flag).stderr)
        field = b"A" * 43
        path.write_bytes(b"age-encryption.org/v1\n-> X25519 " + field + b"\n" + field
                         + b"\n--- " + field + b"\n" + bytes(32))
        self.assertEqual(self.run_check(flag).returncode, 0)
        self.assertIn("index:", self.run_check(flag, "--staged").stderr)
        self.git("add", str(path))
        self.assertEqual(self.run_check(flag, "--staged").returncode, 0)

    def test_firmware_source_and_recovery_key_under_other_names(self):
        names = {"copy.txt": "#define AKFES_" + "SHA256_H\n",
                 "key-copy.txt": "AGE-SECRET-" + "KEY-1" + "Q" * 58,
                 "example.ino": "void setup() {}\n"}
        for name, body in names.items():
            (self.repo / name).write_text(body)
            self.git("add", "-f", name)
        result = self.run_check("--staged")
        for name in names:
            self.assertIn(name, result.stderr)
        self.assertIn("age secret identity", result.stderr)
        self.assertNotIn(names["key-copy.txt"], result.stderr + result.stdout)

    def test_renamed_archives_are_checked_inside_without_extraction(self):
        source = b"#define AKFES_" + b"TEST_ARDUINO_H\n"
        with zipfile.ZipFile(self.repo / "renamed.bundle", "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("old-source.txt", source)
        tarball = io.BytesIO()
        with tarfile.open(fileobj=tarball, mode="w") as archive:
            entry = tarfile.TarInfo("copy.txt")
            entry.size = len(source)
            archive.addfile(entry, io.BytesIO(source))
        (self.repo / "update.bin").write_bytes(gzip.compress(tarball.getvalue()))
        with zipfile.ZipFile(self.repo / "dependency.jar", "w") as archive:
            archive.writestr("license.txt", "ordinary source dependency")
        result = self.run_check()
        self.assertIn("renamed.bundle", result.stderr)
        self.assertIn("update.bin", result.stderr)
        self.assertIn("Arduino source inside archive", result.stderr)
        self.assertNotIn("dependency.jar", result.stderr)

    def test_intermediate_firmware_leak_survives_removal_from_latest_tree(self):
        path = self.repo / "client-source/arduino/accidental.txt"
        path.parent.mkdir(parents=True)
        path.write_text("original sketch material")
        self.git("add", "-f", str(path))
        self.git("commit", "-qm", "accidental copy")
        self.git("rm", "-q", str(path))
        self.git("commit", "-qm", "remove copy")
        self.assertEqual(self.run_check().returncode, 0)
        result = self.run_check("--history")
        self.assertIn("history (2 commits)", result.stderr)
        self.assertIn("private Arduino source directory", result.stderr)


if __name__ == "__main__":
    unittest.main()
