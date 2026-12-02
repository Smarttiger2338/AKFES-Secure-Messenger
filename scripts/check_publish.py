"""Inspect the files Git can publish without displaying matched credentials."""

import argparse
import gzip
import io
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import zipfile
import zlib


LIMIT = 100 * 1024 * 1024
FIRMWARE_DIR = b"client-source/arduino/"
FIRMWARE_ARCHIVE = FIRMWARE_DIR + b"firmware-source.tar.gz.age"
PUBLIC_FIRMWARE_FILES = {FIRMWARE_ARCHIVE, FIRMWARE_DIR + b"README.md"}
FIRMWARE_SOURCE = re.compile(
    rb"""(?m)^\s*(?:\#\s*define\s+AKFES_(?:DEVICE_SECRET_HEX|SHA256_H|TEST_ARDUINO_H)\b|"""
    rb"""SKETCH_NAME\s*=\s*["']AKFES_Device_Authenticator["']|"""
    rb"""\#\s*include\s+["'][^"'\r\n]*/AKFES_Device_Authenticator/(?:AKFES_Device_Authenticator\.ino|akfes_sha256\.h)["'])"""
)
# Verify the structure of the published age X25519 envelope without a secret key.
AGE_HEADER = re.compile(
    rb"\Aage-encryption\.org/v1\n-> X25519 [A-Za-z0-9+/]{43}\n[A-Za-z0-9+/]{43}\n"
    rb"--- [A-Za-z0-9+/]{43}\n"
)
SIGNATURES = {
    "age secret identity": rb"\bAGE-SECRET-KEY-1[A-Z0-9]{40,}\b",
    "private key": rb"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----",
    "access token": rb"\b(?:gh[pousr]_[a-zA-Z0-9]{36,}|github_pat_[a-zA-Z0-9_]{40,}|"
                    rb"xox[baprs]-[a-zA-Z0-9-]{16,}|tskey-(?:auth|api|client)-[a-zA-Z0-9_-]{16,}|"
                    rb"(?:AKIA|ASIA)[A-Z0-9]{16}|sk-(?:proj-)?[a-zA-Z0-9_-]{32,})\b",
    "literal deployment credential": rb"""(?mi)^\s*(?:export\s+)?(?:ARDUINO_MASTER_SECRET|"""
        rb"""ADMIN_MFA_ENCRYPTION_KEY|SECRET_KEY|APNS_TOKEN_ENCRYPTION_KEY|REGISTRATION_INVITE_CODE|"""
        rb"""AKFES_LOCAL_(?:DB_PASSWORD|(?:APP|ARDUINO|ADMIN_MFA)_SECRET)|"""
        rb"""POSTGRES_(?:BOOTSTRAP|API|AUTH|NODE2)_PASSWORD|REDIS_(?:SECURITY|REALTIME)_\w+_PASSWORD)"""
        rb"""\s*=\s*["']?[a-zA-Z0-9+/=_-]{16,}["']?\s*(?:#.*)?$""",
    "personal Xcode signing team": rb"(?m)^\s*(?:DEVELOPMENT_TEAM|DevelopmentTeam)\s*=\s*[A-Z0-9]{10}\s*;?\s*$",
    "SQLite database": rb"^SQLite format 3\x00",
}
CHECKS = {reason: re.compile(pattern) for reason, pattern in SIGNATURES.items()}


def git(*args, data=None):
    return subprocess.check_output(["git", *args], input=data)


def records(data):
    return [item for item in data.split(b"\x00") if item]


def inspect_content(content):
    return [reason for reason, pattern in CHECKS.items() if pattern.search(content)]


def archive_type(content):
    if content.startswith(b"PK\x03\x04"):
        return "zip"
    if content.startswith(b"\x1f\x8b"):
        return "gzip"
    if content[257:262] == b"ustar":
        return "tar"
    return None


def inspect_member(name, content):
    if name.lower().endswith(".ino") or FIRMWARE_SOURCE.search(content):
        return ["Arduino source inside archive"]
    if archive_type(content):
        return ["nested archive requires publication review"]
    return inspect_content(content)


def inspect_archive(content, kind):
    issues = set()
    stream = io.BytesIO(content)
    if kind == "gzip":
        with gzip.GzipFile(fileobj=stream) as compressed:
            content = compressed.read(LIMIT + 1)
        if len(content) > LIMIT:
            return ["expanded archive exceeds publication limit"]
        if archive_type(content) != "tar":
            return inspect_member("", content)
        stream = io.BytesIO(content)
        kind = "tar"
    if kind == "zip":
        with zipfile.ZipFile(stream) as archive:
            members = archive.infolist()
            if len(members) > 4096 or sum(item.file_size for item in members) > LIMIT:
                return ["expanded archive exceeds publication limit"]
            for item in members:
                issues.update(inspect_member(item.filename, archive.read(item)))
    elif kind == "tar":
        with tarfile.open(fileobj=stream, mode="r:") as archive:
            expanded = 0
            for index, item in enumerate(archive):
                expanded += item.size
                if index >= 4096 or expanded > LIMIT:
                    return ["expanded archive exceeds publication limit"]
                if item.isfile():
                    issues.update(inspect_member(item.name, archive.extractfile(item).read()))
    return issues


def file_issues(path, content):
    if content is None:
        return ["larger than 100 MiB"]
    reasons = inspect_content(content)
    if path.startswith(FIRMWARE_DIR) and path not in PUBLIC_FIRMWARE_FILES:
        reasons.append("private Arduino source directory")
    if path.lower().endswith(b".ino") or FIRMWARE_SOURCE.search(content):
        reasons.append("unsealed Arduino firmware source")
    if path == FIRMWARE_ARCHIVE:
        header = AGE_HEADER.match(content)
        if not header or len(content) - header.end() < 32:
            reasons.append("invalid age X25519 firmware envelope")
    kind = archive_type(content)
    if kind:
        try:
            reasons.extend(inspect_archive(content, kind))
        except (EOFError, OSError, RuntimeError, ValueError, tarfile.TarError, zipfile.BadZipFile, zlib.error):
            reasons.append("unreadable archive requires publication review")
    return reasons


def ignored_paths(paths):
    if not paths:
        return set()
    result = subprocess.run(["git", "check-ignore", "--no-index", "--stdin", "-z"],
                            input=b"\x00".join(paths) + b"\x00", stdout=subprocess.PIPE)
    if result.returncode not in (0, 1):
        raise RuntimeError("could not check the repository's ignore rules")
    return set(records(result.stdout))


def working_files():
    paths = records(git("ls-files", "-coz", "--exclude-standard", "--deduplicate"))
    for raw in paths:
        path = Path(os.fsdecode(raw))
        if path.is_symlink():
            yield raw, os.fsencode(os.readlink(path))
        elif path.is_file():
            yield raw, path.read_bytes() if path.stat().st_size <= LIMIT else None
        elif path.exists():
            raise RuntimeError(f"unexpected non-file entry {ascii(str(path))}")


def tree_entries(revision):
    for record in records(git("ls-tree", "-rz", revision)):
        header, path = record.split(b"\t", 1)
        _, kind, oid = header.split()
        if kind != b"blob":
            raise RuntimeError(f"review external repository reference {ascii(os.fsdecode(path))}")
        yield path, oid


def index_entries():
    for record in records(git("ls-files", "--stage", "-z")):
        header, path = record.split(b"\t", 1)
        mode, oid, stage = header.split()
        if stage != b"0" or mode == b"160000":
            raise RuntimeError(f"review unresolved or external index entry {ascii(os.fsdecode(path))}")
        yield path, oid


def check(label, count, paths, issues, require_archive=False):
    if require_archive and FIRMWARE_ARCHIVE not in paths:
        issues.add((FIRMWARE_ARCHIVE, "required encrypted firmware archive missing"))
    for path in ignored_paths(paths):
        issues.add((path, "local or generated file already present in Git"))
    for path, reason in sorted(issues):
        print(f"{label}: {ascii(os.fsdecode(path))}: {reason}", file=sys.stderr)
    print(f"{label}: checked {count}, findings {len(issues)}")
    return bool(issues)


def check_working_tree(require_archive):
    paths = set()
    issues = set()
    for path, data in working_files():
        paths.add(path)
        for reason in file_issues(path, data):
            issues.add((path, reason))
    return check("working files", len(paths), paths, issues, require_archive)


def check_blobs(label, entries, require_archive=False):
    blobs = {}
    for path, oid in entries:
        blobs.setdefault(oid, set()).add(path)
    paths = {path for names in blobs.values() for path in names}
    issues = set()
    for oid, names in blobs.items():
        content = git("cat-file", "blob", oid) if int(git("cat-file", "-s", oid)) <= LIMIT else None
        for name in names:
            issues.update((name, reason) for reason in file_issues(name, content))
    return check(label, f"{len(blobs)} blobs across {len(paths)} paths", paths, issues,
                 require_archive)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staged", action="store_true", help="also inspect the exact indexed contents")
    parser.add_argument("--history", action="store_true", help="also inspect snapshots reachable from local Git refs")
    parser.add_argument("--require-firmware-archive", action="store_true", help="require the public age archive")
    args = parser.parse_args()
    os.chdir(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n")))
    failed = check_working_tree(args.require_firmware_archive)
    if args.staged:
        failed |= check_blobs("index", index_entries(), args.require_firmware_archive)
    if args.history:
        revisions = git("rev-list", "--all").splitlines()
        entries = (entry for rev in revisions for entry in tree_entries(rev))
        failed |= check_blobs(f"history ({len(revisions)} commits)", entries)
    return int(failed)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Check incomplete: {exc}")
