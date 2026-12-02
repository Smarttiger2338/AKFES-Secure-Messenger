"""The Mac launcher publishes only the share hostname to its local API."""
import os
from pathlib import Path
from stat import S_IMODE
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from local_docker import friend_host_file, save_friend_host


class FriendShareStateTest(unittest.TestCase):
    def test_upgrade_moves_only_the_existing_hostname(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            secret = state / "invite-code.txt"
            secret.write_text("local-only")
            secret.chmod(0o600)
            old = state / "friend-host"
            old.write_text("akfes.example.ts.net\n")
            old.chmod(0o600)
            marker = friend_host_file(state)
            self.assertEqual(marker.read_text(), "akfes.example.ts.net\n")
            self.assertEqual(list(marker.parent.iterdir()), [marker])
            self.assertFalse(old.exists())
            self.assertEqual(S_IMODE(marker.parent.stat().st_mode), 0o755)
            self.assertEqual(S_IMODE(marker.stat().st_mode), 0o644)
            self.assertEqual(S_IMODE(secret.stat().st_mode), 0o600)
            self.assertEqual(S_IMODE(state.stat().st_mode), 0o700)

    def test_folder_mount_observes_publication_changes_under_private_umask(self):
        with tempfile.TemporaryDirectory() as tmp:
            previous = os.umask(0o077)
            try:
                state = Path(tmp)
                marker = friend_host_file(state)
                self.assertFalse(marker.exists())
                save_friend_host(marker, "akfes.old.ts.net")
                with marker.open() as previous_version:
                    save_friend_host(marker, "akfes.new.ts.net")
                    self.assertEqual(previous_version.read(), "akfes.old.ts.net\n")
                self.assertEqual(marker.read_text(), "akfes.new.ts.net\n")
                self.assertEqual(S_IMODE(marker.stat().st_mode), 0o644)
                with self.assertRaises(ValueError):
                    save_friend_host(marker, "https://other.example")
                self.assertEqual(marker.read_text(), "akfes.new.ts.net\n")
                marker.unlink()
                self.assertFalse(friend_host_file(state).exists())
            finally:
                os.umask(previous)
