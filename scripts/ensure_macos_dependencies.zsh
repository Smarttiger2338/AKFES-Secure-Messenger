#!/bin/zsh
set -euo pipefail
umask 077

ROOT="${0:A:h:h}"
MODE="${1:-all}"
case "$MODE" in
  all|--api-only|--web-only) ;;
  *) print -u2 'Use --api-only, --web-only, or omit the option for both.'; exit 2 ;;
esac

# Local servers, simulator fixtures and native builds all share these packages.
# The lock lives outside the directories that uv and npm may create or replace.
mkdir -p "$ROOT/.local-test"
zmodload zsh/system
: >> "$ROOT/.local-test/.dependency-install.lock"
zsystem flock "$ROOT/.local-test/.dependency-install.lock"

sha256_file() {
  shasum -a 256 "$1" | awk '{print $1}'
}

if [[ "$MODE" != --web-only ]]; then
  server="$ROOT/server-source/server"
  venv="$server/.venv"
  python="$venv/bin/python"
  if [[ ! -x "$python" ]]; then
    if command -v uv >/dev/null 2>&1; then
      uv venv --python 3.12 "$venv"
    elif command -v python3 >/dev/null 2>&1; then
      python3 -m venv "$venv"
    else
      print -u2 'Python 3.12 is required but was not found.'
      exit 1
    fi
  fi

  lockfile="$server/requirements.lock"
  wanted="$(sha256_file "$lockfile")"
  marker="$venv/.akfes-requirements.sha256"
  if [[ ! -f "$marker" || "$(<"$marker")" != "$wanted" ]]; then
    print 'Checking Python packages...'
    print -rn -- installing > "$marker"
    if command -v uv >/dev/null 2>&1; then
      uv pip install --python "$python" --require-hashes -r "$lockfile"
    else
      "$python" -m pip install --disable-pip-version-check --require-hashes -r "$lockfile"
    fi
    print -rn -- "$wanted" > "$marker"
  fi
fi

if [[ "$MODE" != --api-only ]]; then
  for tool in node npm; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      print -u2 "$tool is required but was not found in PATH."
      exit 1
    fi
  done
  cd "$ROOT/client-source/client"
  wanted="$(sha256_file package-lock.json)"
  marker="node_modules/.akfes-package-lock.sha256"
  # On the first launch adopt a completed, matching npm tree. Also check on
  # warm launches so a stale marker cannot bless a damaged or partial install.
  changed=false
  if [[ -f "$marker" && "$(<"$marker")" != "$wanted" ]]; then changed=true; fi
  if [[ "$changed" == true ]] || ! node "$ROOT/scripts/check_macos_node_install.mjs"; then
    print 'Installing web packages...'
    npm ci --include=dev --include=optional
    if ! node "$ROOT/scripts/check_macos_node_install.mjs"; then
      print -u2 'Could not verify the installed web development packages.'
      exit 1
    fi
  fi
  if [[ ! -f "$marker" || "$(<"$marker")" != "$wanted" ]]; then
    print -rn -- "$wanted" > "$marker"
  fi
fi
