"""Require successful Actions checks on every new ancestor of a candidate."""
import json
import os
import subprocess

REQUIRED = {"client", "server-source", "deployment-contract"}


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def verify_ancestors():
    head = os.environ["GITHUB_SHA"]
    base = git("rev-parse", "refs/remotes/origin/main")
    subprocess.run(["git", "merge-base", "--is-ancestor", base, head], check=True)
    for commit in git("rev-list", "--reverse", f"{base}..{head}").splitlines():
        if commit == head:
            continue  # The three jobs in this run validate the tip.
        url = f"repos/{os.environ['GITHUB_REPOSITORY']}/commits/{commit}/check-runs?per_page=100"
        pages = json.loads(subprocess.check_output(["gh", "api", "--paginate", "--slurp", url]))
        latest = {}
        for page in pages:
            for run in page["check_runs"]:
                name = run["name"]
                if (run["app"]["id"] == 15368 and run["head_sha"] == commit and name in REQUIRED
                        and run["id"] > latest.get(name, {}).get("id", 0)):
                    latest[name] = run
        if any(latest.get(name, {}).get("conclusion") != "success" for name in REQUIRED):
            raise SystemExit(f"Ancestor {commit} needs all three successful Actions checks.")


if __name__ == "__main__":
    verify_ancestors()
