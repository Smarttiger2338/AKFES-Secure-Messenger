#!/bin/zsh

set -euo pipefail
unsetopt BG_NICE

ROOT="${0:A:h}"
PID_FILE="${AKFES_LOCAL_STATE_DIR:-$ROOT/.local-test}/native-processes-macos.env"
PROXY_PID_FILE="${AKFES_LOCAL_STATE_DIR:-$ROOT/.local-test}/iphone-proxy.pid"

if [[ "${1:-}" != --from-locked-start && -d "${PID_FILE:h}" ]]; then
  umask 077
  zmodload zsh/system
  : >> "${PID_FILE:h}/.launcher.lock"
  zsystem flock "${PID_FILE:h}/.launcher.lock"
fi

if [[ -f "$PROXY_PID_FILE" ]]; then
  proxy_pid="$(<"$PROXY_PID_FILE")"
  if [[ "$proxy_pid" == <-> ]]; then
    proxy_command="$(ps -p "$proxy_pid" -o command= 2>/dev/null || true)"
    proxy_cwd="$(lsof -a -p "$proxy_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true)"
    if [[ "$proxy_cwd" == "$ROOT" && "$proxy_command" == *scripts/iphone_tls_proxy.mjs* ]]; then
      kill "$proxy_pid" 2>/dev/null || true
    fi
  fi
  rm -f "$PROXY_PID_FILE"
fi

if [[ ! -f "$PID_FILE" ]]; then
  print 'No saved macOS local-test processes were found.'
  exit 0
fi

source "$PID_FILE"

stop_tree() {
  local process_pid="$1"
  [[ "$process_pid" == <-> ]] || return 0
  local child_pid
  for child_pid in ${(f)"$(pgrep -P "$process_pid" 2>/dev/null || true)"}; do
    stop_tree "$child_pid"
  done
  if kill -0 "$process_pid" 2>/dev/null; then
    kill "$process_pid" 2>/dev/null || true
  fi
}

for saved_name in API_PID WEB_PID; do
  saved_pid="${(P)saved_name:-}"
  [[ "$saved_pid" == <-> ]] || continue
  saved_cwd="$(lsof -a -p "$saved_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true)"
  if [[ "$saved_cwd" == "$ROOT/server-source/server" || "$saved_cwd" == "$ROOT/client-source/client" ]]; then
    stop_tree "$saved_pid"
  else
    # A stale PID may have been reused by an unrelated application.
    typeset "$saved_name="
  fi
done

for attempt in {1..20}; do
  api_running=false
  web_running=false
  [[ "${API_PID:-}" == <-> ]] && kill -0 "$API_PID" 2>/dev/null && api_running=true
  [[ "${WEB_PID:-}" == <-> ]] && kill -0 "$WEB_PID" 2>/dev/null && web_running=true
  if [[ "$api_running" == false && "$web_running" == false ]]; then
    break
  fi
  sleep 0.1
done

for process_pid in "${API_PID:-}" "${WEB_PID:-}"; do
  if [[ "$process_pid" == <-> ]] && kill -0 "$process_pid" 2>/dev/null; then
    kill -9 "$process_pid" 2>/dev/null || true
  fi
done

rm -f "$PID_FILE"
print 'AKFES macOS local-test processes stopped. SQLite data and encrypted files were preserved.'
