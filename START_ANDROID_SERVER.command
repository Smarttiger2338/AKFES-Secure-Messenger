#!/bin/zsh
set -euo pipefail
ROOT="${0:A:h}"
cd "$ROOT"
if [[ -f .local-test/activate-macos.sh ]]; then
  source .local-test/activate-macos.sh
fi
export AKFES_LOCAL_TLS_DIR="$ROOT/.local-test/android-network"
export AKFES_LOCAL_TLS_PLATFORM=android
export AKFES_LOCAL_TLS_PORT=18445
PYTHON="$ROOT/server-source/server/.venv/bin/python"
[[ -f "$AKFES_LOCAL_TLS_DIR/connection.json" ]] || { print -u2 '먼저 BUILD_ANDROID_APP.sh로 Android 앱을 만드세요.'; exit 1; }
saved_address="$("$PYTHON" -c 'import json,sys;print(json.load(open(sys.argv[1]))["host"])' "$AKFES_LOCAL_TLS_DIR/connection.json")"
if ! /sbin/ifconfig | awk -v host="$saved_address" '$1=="inet" && $2==host { found=1 } END { exit !found }'; then
  print -u2 '이 Mac의 Wi-Fi 주소가 바뀌었습니다. BUILD_ANDROID_APP.sh로 새 주소를 포함한 APK를 만드세요.'
  exit 1
fi
AKFES_LOCAL_API_PORT=18001 "$ROOT/START_LOCAL_TEST_MACOS.sh" --api-only
if [[ -f "$AKFES_LOCAL_TLS_DIR/android-proxy.pid" ]]; then
  saved_pid="$(< "$AKFES_LOCAL_TLS_DIR/android-proxy.pid")"
  if [[ "$saved_pid" == <-> ]] && kill -0 "$saved_pid" 2>/dev/null \
      && lsof -nP -a -p "$saved_pid" -iTCP@"$saved_address":18445 -sTCP:LISTEN >/dev/null 2>&1; then
    print 'Android 연결이 이미 실행 중입니다.'
    exit 0
  fi
fi
"$PYTHON" "$ROOT/scripts/prepare_iphone_test.py" --platform android --host "$saved_address" --renew-existing
print -r -- "회원가입 초대 코드는 $ROOT/.local-test/invite-code.txt 에 있습니다."
exec node scripts/iphone_tls_proxy.mjs
