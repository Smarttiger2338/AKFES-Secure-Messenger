"""Inspect the files Git can publish without displaying matched credentials."""

import argparse
import os
from pathlib import Path
import re
import subprocess
import sys


LIMIT = 100 * 1024 * 1024
SIGNATURES = {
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


def check(label, count, paths, issues):
    for path in ignored_paths(paths):
        issues.add((path, "local or generated file already present in Git"))
    for path, reason in sorted(issues):
        print(f"{label}: {ascii(os.fsdecode(path))}: {reason}", file=sys.stderr)
    print(f"{label}: checked {count}, findings {len(issues)}")
    return bool(issues)


def check_working_tree():
    paths = set()
    issues = set()
    for path, data in working_files():
        paths.add(path)
        for reason in inspect_content(data) if data is not None else ["larger than 100 MiB"]:
            issues.add((path, reason))
    return check("working files", len(paths), paths, issues)


def check_blobs(label, entries):
    blobs = {}
    for path, oid in entries:
        blobs.setdefault(oid, set()).add(path)
    paths = {path for names in blobs.values() for path in names}
    issues = set()
    for oid, names in blobs.items():
        if int(git("cat-file", "-s", oid)) > LIMIT:
            reasons = ["larger than 100 MiB"]
        else:
            reasons = inspect_content(git("cat-file", "blob", oid))
        issues.update((name, reason) for name in names for reason in reasons)
    return check(label, f"{len(blobs)} blobs across {len(paths)} paths", paths, issues)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staged", action="store_true", help="also inspect the exact indexed contents")
    parser.add_argument("--history", action="store_true", help="also inspect snapshots reachable from local Git refs")
    args = parser.parse_args()
    os.chdir(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n")))
    failed = check_working_tree()
    if args.staged:
        failed |= check_blobs("index", index_entries())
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
