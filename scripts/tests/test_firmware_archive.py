import contextlib
import gzip
import io
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from scripts import firmware_archive as firmware


def fixture():
    files = dict.fromkeys(firmware.FILES, b"test input\n")
    files[firmware.FILES[0]] = firmware.TEMPLATE_LINE + b"\n"
    return files


class FirmwareArchiveTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()

    def test_round_trip_and_template_override_rejection(self):
        source = fixture()
        self.assertEqual(firmware.unpack(firmware.pack(source)), source)
        override = b'#define AKFES_DEVICE_' + b'SECRET_HEX "test"\n'
        for index, update in [(0, override), (1, override)]:
            with self.subTest(index=index):
                changed = source.copy()
                changed[firmware.FILES[index]] += update
                with self.assertRaisesRegex(ValueError, "unprovisioned"):
                    firmware.unpack(firmware.pack(changed))

    def test_enforces_ciphertext_expansion_and_member_size_limits(self):
        oversized = self.root / "oversized.age"
        oversized.write_bytes(bytes(17))
        with patch.object(firmware, "ARCHIVE_LIMIT", 16), patch.object(subprocess, "check_output") as decrypt:
            with self.assertRaisesRegex(ValueError, "size"):
                firmware.decrypt(oversized, self.root / "test-identity")
            decrypt.assert_not_called()
        with patch.object(firmware, "TAR_LIMIT", 128):
            with self.assertRaisesRegex(ValueError, "Expanded"):
                firmware.unpack(gzip.compress(bytes(129)))
        with patch.object(firmware, "FILE_LIMIT", 4):
            with self.assertRaisesRegex(ValueError, "member type or size"):
                firmware.unpack(firmware.pack(fixture()))

    def test_rejects_missing_duplicate_and_nonregular_members(self):
        with self.assertRaisesRegex(ValueError, "Missing"):
            firmware.unpack(firmware.pack({}))
        for extra_name, extra_type in [(firmware.FILES[0], tarfile.REGTYPE),
                                       (firmware.FILES[1], tarfile.SYMTYPE),
                                       ("../private", tarfile.REGTYPE)]:
            with self.subTest(name=extra_name, kind=extra_type):
                buffer = io.BytesIO()
                with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
                    tar.addfile(tarfile.TarInfo(firmware.FILES[0]))
                    entry = tarfile.TarInfo(extra_name)
                    entry.type = extra_type
                    tar.addfile(entry)
                with self.assertRaises(ValueError):
                    firmware.unpack(buffer.getvalue())

    def test_restore_rejects_git_destinations_and_existing_directories(self):
        for marker_is_directory in (True, False):
            directory = self.root / str(marker_is_directory)
            directory.mkdir()
            marker = directory / ".git"
            if marker_is_directory:
                marker.mkdir()
            else:
                marker.write_text("gitdir: /example")
            with self.assertRaisesRegex(ValueError, "outside Git"):
                firmware.restore(fixture(), directory / "generated/work")
            self.assertFalse((directory / "generated").exists())
        if os.name == "posix":
            alias = self.root / "alias"
            alias.symlink_to(directory, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, "outside Git"):
                firmware.restore(fixture(), alias / "work")
        existing = self.root / "existing"
        existing.mkdir()
        with self.assertRaises(FileExistsError):
            firmware.restore(fixture(), existing)
        self.assertTrue(existing.is_dir())

    def test_partial_restore_is_removed_and_outputs_are_owner_only(self):
        destination = self.root / "new"
        incomplete = fixture()
        del incomplete[firmware.FILES[-1]]
        with self.assertRaises(KeyError):
            firmware.restore(incomplete, destination)
        self.assertFalse(destination.exists())
        with contextlib.redirect_stdout(io.StringIO()):
            firmware.restore(fixture(), destination)
        self.assertEqual(firmware.originals(destination), fixture())
        if os.name == "posix":
            for path in (destination, *destination.rglob("*")):
                self.assertEqual(stat.S_IMODE(path.stat().st_mode) & 0o077, 0)

    @unittest.skipUnless(shutil.which("age") and shutil.which("age-keygen"), "age tools not installed")
    def test_edit_and_reseal_external_working_directory(self):
        # Use a disposable identity unrelated to the owner's archive.
        identity = self.root / "fixture.agekey"
        subprocess.run(["age-keygen", "-o", identity], check=True, capture_output=True)
        archive = self.root / "fixture.age"
        source = self.root / "editable"
        with patch.object(firmware, "SOURCE", self.root), patch.object(firmware, "ARCHIVE", archive), \
                contextlib.redirect_stdout(io.StringIO()):
            firmware.restore(fixture(), source)
            firmware.seal(identity, source)
            first = archive.read_bytes()
            header = source / firmware.FILES[1]
            header.write_bytes(b"changed fixture header")
            firmware.seal(identity, source)
            self.assertNotEqual(archive.read_bytes(), first)
            self.assertEqual(firmware.decrypt(archive, identity), firmware.originals(source))
            verified = archive.read_bytes()
            header.write_bytes(b"#undef " + b"AKFES_DEVICE_SECRET_HEX\n")
            with self.assertRaisesRegex(ValueError, "unprovisioned"):
                firmware.seal(identity, source)
            self.assertEqual(archive.read_bytes(), verified)


if __name__ == "__main__":
    unittest.main()
