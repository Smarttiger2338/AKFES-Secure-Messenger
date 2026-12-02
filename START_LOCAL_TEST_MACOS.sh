#!/bin/zsh

set -euo pipefail
unsetopt BG_NICE

ROOT="${0:A:h}"
SERVER_DIR="$ROOT/server-source/server"
CLIENT_DIR="$ROOT/client-source/client"
STATE_DIR="${AKFES_LOCAL_STATE_DIR:-$ROOT/.local-test}"
DATABASE_PATH="$STATE_DIR/akfes-local.db"
API_PORT="${AKFES_LOCAL_API_PORT:-18001}"
WEB_PORT="${AKFES_LOCAL_WEB_PORT:-1420}"
SECURITY_REDIS_PORT="${AKFES_LOCAL_REDIS_PORT:-6379}"
for port in "$API_PORT" "$WEB_PORT" "$SECURITY_REDIS_PORT"; do
  [[ "$port" == <-> && "$port" -ge 1024 && "$port" -le 65535 ]] || { print -u2 'Invalid local port'; exit 2; }
done
[[ "$API_PORT" != "$WEB_PORT" && "$API_PORT" != "$SECURITY_REDIS_PORT" && "$WEB_PORT" != "$SECURITY_REDIS_PORT" ]] || { print -u2 'Local ports must differ'; exit 2; }
VENV_DIR="$SERVER_DIR/.venv"
PYTHON_BIN="$VENV_DIR/bin/python"
PID_FILE="$STATE_DIR/native-processes-macos.env"
SECRET_FILE="$STATE_DIR/native-secrets.env"
INVITE_FILE="$STATE_DIR/invite-code.txt"
API_LOG="$STATE_DIR/api.log"
API_ERROR_LOG="$STATE_DIR/api-error.log"
WEB_LOG="$STATE_DIR/web.log"
WEB_ERROR_LOG="$STATE_DIR/web-error.log"
NO_BROWSER=false
API_ONLY=false
ADMIN_OPTIONS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-browser) NO_BROWSER=true; shift ;;
    --api-only) NO_BROWSER=true; API_ONLY=true; shift ;;
    --admin-user)
      [[ $# -ge 2 && ${#ADMIN_OPTIONS[@]} -eq 0 ]] || { print -u2 'Use --admin-user with one existing local username.'; exit 2; }
      ADMIN_OPTIONS=("--set-user=$2"); shift 2 ;;
    --clear-admin)
      [[ ${#ADMIN_OPTIONS[@]} -eq 0 ]] || { print -u2 'Choose one local administrator operation.'; exit 2; }
      ADMIN_OPTIONS=(--clear); shift ;;
    *) print -u2 "Usage: $0 [--no-browser|--api-only] [--admin-user USERNAME|--clear-admin]"; exit 2 ;;
  esac
done

umask 077
mkdir -p "$STATE_DIR"
zmodload zsh/system
: >> "$STATE_DIR/.launcher.lock"
zsystem flock "$STATE_DIR/.launcher.lock"

if [[ -f "$ROOT/.local-test/activate-macos.sh" ]]; then
  source "$ROOT/.local-test/activate-macos.sh"
fi

# A bundled Mac app can reuse this workspace's running local API without
# restarting the web client or interrupting an existing local conversation.
if [[ "$API_ONLY" == true && ${#ADMIN_OPTIONS[@]} -eq 0 ]] && curl -fsS --max-time 2 "http://127.0.0.1:$API_PORT/health/ready" >/dev/null 2>&1; then
  running_pid="$(lsof -nP -iTCP:"$API_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
  running_cwd="$(lsof -a -p "$running_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
  saved_pid=""
  if [[ -f "$PID_FILE" ]]; then
    saved_pid="$(sed -n 's/^API_PID=//p' "$PID_FILE")"
  fi
  [[ -n "$running_pid" && "$running_cwd" == "$SERVER_DIR" && "$saved_pid" == "$running_pid" && -f "$INVITE_FILE" ]] || {
    print -u2 'Local API port belongs to another installation.'
    exit 1
  }
  print 'Existing AKFES local API is ready.'
  exit 0
fi

for command_name in curl openssl; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    print -u2 "$command_name is required but was not found in PATH."
    exit 1
  fi
done

random_hex() {
  openssl rand -hex "$1"
}

sha256_text() {
  printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
}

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

stop_saved_processes() {
  [[ -f "$PID_FILE" ]] || return 0
  # Wait for our listeners to exit before checking whether ports are free.
  # The stop script also checks stale PIDs before signalling anything.
  AKFES_LOCAL_STATE_DIR="$STATE_DIR" "$ROOT/STOP_LOCAL_TEST_MACOS.sh" --from-locked-start
}

assert_port_free() {
  local port="$1"
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    print -u2 "Port $port is already in use. Stop that process and try again."
    exit 1
  fi
}

wait_for_http() {
  local url="$1"
  local process_pid="$2"
  local error_log="$3"
  local attempt
  for attempt in {1..60}; do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    if ! kill -0 "$process_pid" 2>/dev/null; then
      print -u2 "A local process exited early. Read $error_log"
      return 1
    fi
    sleep 0.5
  done
  print -u2 "Timed out waiting for $url. Read $error_log"
  return 1
}

if [[ ! -f "$SECRET_FILE" ]]; then
  INVITE_CODE="AKFES-LOCAL-$(random_hex 12)"
  {
    print -r -- "INVITE_CODE=$INVITE_CODE"
    print -r -- "SECRET_KEY=$(random_hex 32)"
    print -r -- "ARDUINO_MASTER_SECRET=$(random_hex 32)"
    print -r -- "ADMIN_MFA_ENCRYPTION_KEY=$(random_hex 32)"
  } > "$SECRET_FILE.new"
  mv -f "$SECRET_FILE.new" "$SECRET_FILE"
fi

source "$SECRET_FILE"
for required_name in INVITE_CODE SECRET_KEY ARDUINO_MASTER_SECRET ADMIN_MFA_ENCRYPTION_KEY; do
  if [[ -z "${(P)required_name:-}" ]]; then
    print -u2 "Missing local secret: $required_name"
    exit 1
  fi
done

if [[ ! -f "$INVITE_FILE" ]]; then
  print -rn -- "$INVITE_CODE" > "$INVITE_FILE.new"
  mv -f "$INVITE_FILE.new" "$INVITE_FILE"
fi

if [[ "$API_ONLY" == true ]]; then
  "$ROOT/scripts/ensure_macos_dependencies.zsh" --api-only
else
  "$ROOT/scripts/ensure_macos_dependencies.zsh"
fi

LOCAL_ADMIN_USERNAMES="$("$PYTHON_BIN" "$ROOT/scripts/local_admin.py" "$DATABASE_PATH" "$STATE_DIR/local-admin.json" "${ADMIN_OPTIONS[@]}")"
stop_saved_processes
assert_port_free "$API_PORT"
if [[ "$API_ONLY" != true ]]; then assert_port_free "$WEB_PORT"; fi

FILES_PATH="$STATE_DIR/encrypted-files"
mkdir -p "$FILES_PATH"

export DEBUG=true
export ROUTE_PROFILE=all
export CONTROL_PLANE_ENABLED=true
export AUTO_CREATE_SCHEMA=true
export DATABASE_URL="sqlite+aiosqlite:///$DATABASE_PATH"
export DB_TLS_ENABLED=false
export DB_LOG_SQL=false
export REDIS_URL="redis://127.0.0.1:$SECURITY_REDIS_PORT/0"
export REDIS_SECURITY_URL="$REDIS_URL"
export REDIS_REALTIME_URL="$REDIS_URL"
export REDIS_TLS_ENABLED=false
export REDIS_REALTIME_ENABLED=false
export REDIS_REALTIME_SUBSCRIBE_ENABLED=false
export REDIS_REQUIRED_FOR_READY=false
export RATE_LIMIT_FAIL_CLOSED=false
export SECURITY_STATE_LOCAL_FALLBACK=true
export AUTH_ISSUER_ENABLED=true
export ARDUINO_VERIFIER_ENABLED=true
export ARDUINO_MASTER_SECRET
export REGISTRATION_INVITE_SHA256="$(sha256_text "$INVITE_CODE")"
export REQUIRE_FIRST_DEVICE_ARDUINO=false
export REQUIRE_DEVICE_POP=true
export JWT_ALGORITHM=HS256
export JWT_PRIVATE_KEY_FILE=""
export JWT_PUBLIC_KEY_FILE=""
export SECRET_KEY
export ADMIN_USERNAMES="$LOCAL_ADMIN_USERNAMES"
export ADMIN_MFA_ENCRYPTION_KEY
export ADMIN_WEBAUTHN_RP_ID=127.0.0.1
export ADMIN_WEBAUTHN_ORIGIN="http://127.0.0.1:$WEB_PORT"
export CORS_ORIGINS="[\"http://127.0.0.1:$WEB_PORT\",\"http://localhost:$WEB_PORT\",\"tauri://localhost\",\"http://tauri.localhost\",\"https://tauri.localhost\"]"
export TRUSTED_HOSTS='["127.0.0.1","localhost"]'
export WS_ALLOWED_ORIGINS="$CORS_ORIGINS"
export FILES_DIR="$FILES_PATH"
export FILES_ENABLED=true
export APNS_ENABLED=false
export EMAIL_SMTP_HOST=""
export SMS_WEBHOOK_URL=""
export FILE_MIN_FREE_BYTES=104857600

API_PID=""
WEB_PID=""
STARTED=false
cleanup_failed_start() {
  if [[ "$STARTED" != true ]]; then
    stop_tree "$API_PID"
    stop_tree "$WEB_PID"
    rm -f "$PID_FILE"
  fi
}
trap cleanup_failed_start EXIT INT TERM

(
  cd "$SERVER_DIR"
  exec nohup "$PYTHON_BIN" -m uvicorn app.main:app --host 127.0.0.1 --port "$API_PORT" --no-access-log
) >"$API_LOG" 2>"$API_ERROR_LOG" &
API_PID=$!
wait_for_http "http://127.0.0.1:$API_PORT/health/ready" "$API_PID" "$API_ERROR_LOG"
READY_STATUS="$(curl -fsS "http://127.0.0.1:$API_PORT/health/ready")"

if [[ "$API_ONLY" != true ]]; then
export VITE_AKFES_API_BASE="http://127.0.0.1:$API_PORT"
export VITE_AKFES_AUTH_BASE="$VITE_AKFES_API_BASE"
export VITE_AKFES_WS_BASE="ws://127.0.0.1:$API_PORT"
export VITE_AKFES_LOCAL_TEST_BUILD=true
(
  cd "$CLIENT_DIR"
  exec nohup npm run dev -- --host 127.0.0.1 --port "$WEB_PORT" --strictPort
) >"$WEB_LOG" 2>"$WEB_ERROR_LOG" &
WEB_PID=$!
wait_for_http "http://127.0.0.1:$WEB_PORT/" "$WEB_PID" "$WEB_ERROR_LOG"
fi

umask 077
{
  print -r -- "API_PID=$API_PID"
  print -r -- "WEB_PID=$WEB_PID"
} > "$PID_FILE"
STARTED=true
trap - EXIT INT TERM

print ''
print 'AKFES macOS local test is ready.'
if [[ "$API_ONLY" != true ]]; then print -r -- "URL: http://127.0.0.1:$WEB_PORT/"; fi
print -r -- "Registration invite: $INVITE_CODE"
print -r -- "Logs: $STATE_DIR"
if [[ "$READY_STATUS" == *'"security_redis":"error"'* ]]; then
  print 'Limited local mode: Arduino, administrator step-up, and contact verification are unavailable without security Redis.'
fi

if [[ "$NO_BROWSER" != true ]]; then
  open "http://127.0.0.1:$WEB_PORT/"
fi
