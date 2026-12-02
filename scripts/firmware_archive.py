"""Seal, verify or restore the owner's Arduino sources with age."""

import argparse
import gzip
import io
import os
from pathlib import Path
import re
import shutil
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
FILE_LIMIT = 4 * 1024 * 1024
TAR_LIMIT = FILE_LIMIT * len(FILES) + 128 * 1024
ARCHIVE_LIMIT = TAR_LIMIT + 128 * 1024
KEY_DIRECTIVE = re.compile(rb"^[ \t]*#[ \t]*(?:define|undef)[ \t]+AKFES_DEVICE_SECRET_HEX\b[^\n]*", re.M)
TEMPLATE_LINE = b'#define AKFES_DEVICE_SECRET_HEX "AKFES_DEVICE_SECRET_HEX_PLACEHOLDER"'


def read_regular(path, limit):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        meta = os.fstat(stream.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_size > limit:
            raise ValueError(f"Expected a size-limited regular file at {path}")
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError(f"File grew beyond its size limit: {path}")
        return data


def validate_template(contents):
    def directives(data):
        return KEY_DIRECTIVE.findall(data.replace(b"\r\n", b"\n").replace(b"\\\n", b""))

    sketch = contents[FILES[0]]
    if (directives(sketch) != [TEMPLATE_LINE]
            or sketch.count(b"AKFES_DEVICE_SECRET_HEX_PLACEHOLDER") != 1
            or directives(contents[FILES[1]])):
        raise ValueError("The sketch and header must contain only the original unprovisioned device-key definition")


def originals(source=SOURCE):
    contents = {}
    for name in FILES:
        path = source / name
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Expected a local source file at {path}")
        contents[name] = read_regular(path, FILE_LIMIT)
    validate_template(contents)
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


def unpack(data):
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as compressed:
        raw = compressed.read(TAR_LIMIT + 1)
    if len(raw) > TAR_LIMIT:
        raise ValueError("Expanded firmware archive exceeds its size limit")
    contents = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as tar:
        for entry in tar:
            if entry.name not in FILES or entry.name in contents:
                raise ValueError("Unexpected or duplicate firmware archive member")
            if entry.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or not 0 <= entry.size <= FILE_LIMIT:
                raise ValueError("Unexpected firmware member type or size")
            contents[entry.name] = tar.extractfile(entry).read()
    if set(contents) != set(FILES):
        raise ValueError("Missing firmware archive members")
    validate_template(contents)
    return contents


def decrypt(archive, identity):
    encrypted = read_regular(archive, ARCHIVE_LIMIT)
    data = subprocess.check_output(["age", "--decrypt", "-i", identity], input=encrypted)
    return unpack(data)


def seal(identity, directory=SOURCE):
    source = originals(directory)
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


def outside_git(path):
    path = path.expanduser().resolve()
    if path.is_relative_to(ROOT) or any(
        parent.name == ".git" or os.path.lexists(parent / ".git")
        or ((parent / "HEAD").is_file() and (parent / "objects").is_dir() and (parent / "refs").is_dir())
        for parent in (path, *path.parents)
    ):
        raise ValueError("Choose a private location outside Git repositories")
    return path


def restore(contents, destination):
    destination = outside_git(destination)
    destination.mkdir(mode=0o700, parents=True, exist_ok=False)
    try:
        for name in FILES:
            path = destination / name
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0)
            with os.fdopen(os.open(path, flags, 0o600), "wb") as output:
                output.write(contents[name])
    except BaseException:
        shutil.rmtree(destination)
        raise
    print(f"Restored {len(contents)} files to {destination}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--identity", type=Path, default=IDENTITY)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("seal", "verify"):
        commands.add_parser(name).add_argument("--source-dir", type=Path, help="decrypted working directory outside Git")
    commands.add_parser("restore").add_argument("new_directory", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    identity = outside_git(args.identity)
    if not identity.is_file():
        raise ValueError("Use a private identity file outside the repository")
    if os.name == "posix" and stat.S_IMODE(identity.stat().st_mode) & 0o077:
        raise ValueError("Restrict identity file permissions to its owner")
    directory = outside_git(args.source_dir) if getattr(args, "source_dir", None) else SOURCE
    if args.command == "seal":
        seal(identity, directory)
        return
    contents = decrypt(ARCHIVE, identity)
    if args.command == "restore":
        restore(contents, args.new_directory)
    elif contents != originals(directory):
        raise ValueError("Local firmware differs from the encrypted archive")
    else:
        print(f"Verified {len(contents)} local files against the encrypted archive")


if __name__ == "__main__":
    try:
        main()
    except (EOFError, OSError, ValueError, tarfile.TarError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Firmware archive operation failed: {exc}")
