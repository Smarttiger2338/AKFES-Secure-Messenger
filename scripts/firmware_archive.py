"""Seal, verify or restore the owner's Arduino sources with age."""

import argparse
import io
import os
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "client-source" / "arduino"
ARCHIVE = SOURCE / "firmware-source.tar.gz.age"
IDENTITY = Path.home() / "Library/Application Support/AKFES/firmware/owner.agekey"
FILES = (
    "AKFES_Device_Authenticator/AKFES_Device_Authenticator.ino",
    "AKFES_Device_Authenticator/akfes_sha256.h",
    "provision_firmware.py",
    "tests/Arduino.h",
    "tests/firmware_protocol_test.cpp",
    "tests/hmac_self_test.cpp",
)


def originals():
    contents = {}
    for name in FILES:
        path = SOURCE / name
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Expected a local source file at {path}")
        contents[name] = path.read_bytes()
    if b'#define AKFES_DEVICE_SECRET_HEX "AKFES_DEVICE_SECRET_HEX_PLACEHOLDER"' not in contents[FILES[0]].splitlines():
        raise ValueError("The sketch must be the unprovisioned firmware template")
    return contents


def pack(contents):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as tar:
        for name, data in contents.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o600
            tar.addfile(info, io.BytesIO(data))
    return output.getvalue()


def decrypt(archive, identity):
    data = subprocess.check_output(["age", "--decrypt", "-i", identity, archive])
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        members = tar.getmembers()
        if sorted(entry.name for entry in members) != sorted(FILES):
            raise ValueError("Unexpected or missing firmware archive members")
        if any(not entry.isfile() or entry.size > 4 * 1024 * 1024 for entry in members):
            raise ValueError("Unexpected firmware member type or size")
        return {entry.name: tar.extractfile(entry).read() for entry in members}


def seal(identity):
    source = originals()
    if ARCHIVE.exists():
        decrypt(ARCHIVE, identity)  # Check access before replacing an existing archive.
    recipient = subprocess.check_output(["age-keygen", "-y", identity], text=True).strip()
    with tempfile.TemporaryDirectory(dir=SOURCE) as folder:
        candidate = Path(folder) / "firmware.age"
        subprocess.run(["age", "-r", recipient, "-o", candidate], input=pack(source), check=True)
        if decrypt(candidate, identity) != source:
            raise ValueError("Decrypted files differ from local originals")
        os.replace(candidate, ARCHIVE)
    print(f"Sealed and verified {len(source)} files in {ARCHIVE.name}")


def restore(contents, destination):
    destination.mkdir(mode=0o700, parents=True, exist_ok=False)
    for name, data in contents.items():
        path = destination / name
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with path.open("xb") as output:
            output.write(data)
    print(f"Restored {len(contents)} files to {destination}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--identity", type=Path, default=IDENTITY)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("seal")
    commands.add_parser("verify")
    commands.add_parser("restore").add_argument("new_directory", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    identity = args.identity.expanduser().resolve(strict=True)
    if identity.is_relative_to(ROOT) or not identity.is_file():
        raise ValueError("Use a private identity file outside the repository")
    if os.name == "posix" and stat.S_IMODE(identity.stat().st_mode) & 0o077:
        raise ValueError("Restrict identity file permissions to its owner")
    if args.command == "seal":
        seal(identity)
        return
    contents = decrypt(ARCHIVE, identity)
    if args.command == "restore":
        restore(contents, args.new_directory)
    elif contents != originals():
        raise ValueError("Local firmware differs from the encrypted archive")
    else:
        print(f"Verified {len(contents)} local files against the encrypted archive")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, tarfile.TarError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Firmware archive operation failed: {exc}")
