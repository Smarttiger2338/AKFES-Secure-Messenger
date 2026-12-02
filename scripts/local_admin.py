import argparse
import json
import os
import re
import sqlite3
import sys
import tempfile
from pathlib import Path


def find_account(database: Path, username: str):
    if not database.is_file():
        return None
    with sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True) as connection:
        return connection.execute(
            "SELECT id, username FROM users WHERE lower(username) = ? AND disabled_at IS NULL",
            (username,),
        ).fetchone()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("database", type=Path)
    parser.add_argument("config", type=Path)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--set-user")
    actions.add_argument("--clear", action="store_true")
    args = parser.parse_args()

    if args.clear:
        args.config.unlink(missing_ok=True)
        print("[]")
        return

    if args.set_user is not None:
        username = args.set_user.strip().removeprefix("@").lower()
        if not re.fullmatch(r"[a-z0-9_.-]{3,64}", username):
            parser.error("Enter an existing AKFES username.")
        account = find_account(args.database, username)
        if account is None:
            parser.error("Create and sign in to the local account before assigning it as administrator.")
        user_id, username = account
        with tempfile.NamedTemporaryFile(mode="w", dir=args.config.parent, delete=False) as output:
            path = Path(output.name)
            try:
                json.dump({"user_id": user_id, "username": username}, output)
                output.close()
                os.replace(path, args.config)
            finally:
                path.unlink(missing_ok=True)
        print(json.dumps([username]))
        return

    if not args.config.is_file():
        print("[]")
        return
    try:
        saved = json.loads(args.config.read_text(encoding="utf-8"))
        username = saved["username"]
        account = find_account(args.database, username.lower())
        if account and account == (saved["user_id"], username):
            print(json.dumps([username]))
            return
    except (KeyError, TypeError, AttributeError, ValueError, OSError, sqlite3.Error):
        pass
    print("Saved local administrator no longer matches an active account. Start with --admin-user to select an existing account.", file=sys.stderr)
    print("[]")


if __name__ == "__main__":
    main()
