#!/bin/zsh
set -euo pipefail
umask 077
ROOT="${0:A:h}"
if [[ -f "$ROOT/.local-test/activate-macos.sh" ]]; then
  source "$ROOT/.local-test/activate-macos.sh"
fi
if [[ -f "$ROOT/.local-test/android-toolchain/activate.zsh" ]]; then
  source "$ROOT/.local-test/android-toolchain/activate.zsh"
fi
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK folder}"
: "${NDK_HOME:?Set NDK_HOME to Android NDK 28.2.13676358}"

export AKFES_LOCAL_TLS_DIR="$ROOT/.local-test/android-network"
export AKFES_LOCAL_TLS_PORT=18445
export AKFES_ANDROID_LOCAL_CA_DIR="$AKFES_LOCAL_TLS_DIR/debug-resources"
export CARGO_TARGET_DIR="$ROOT/.local-test/android-target"
PYTHON="$ROOT/server-source/server/.venv/bin/python"
[[ -x "$PYTHON" ]] || { print -u2 'Mac 로컬 서버의 Python 환경부터 준비하세요.'; exit 1; }
"$PYTHON" "$ROOT/scripts/prepare_iphone_test.py" --platform android "$@"
export VITE_AKFES_API_BASE="$("$PYTHON" "$ROOT/scripts/prepare_android_local.py")"
export VITE_AKFES_AUTH_BASE="$VITE_AKFES_API_BASE"
export VITE_AKFES_WS_BASE="${VITE_AKFES_API_BASE/https:/wss:}"
export VITE_AKFES_ANDROID_LOCAL=true

cd "$ROOT/client-source/client"
"$ROOT/scripts/ensure_macos_dependencies.zsh" --web-only
npm run tauri -- android build --ci --debug --target aarch64 --apk \
  --config "$AKFES_LOCAL_TLS_DIR/tauri.local-android.conf.json"

APK="$PWD/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk"
if [[ ! -f "$APK" ]]; then
  print -u2 "Android 빌드 출력에서 APK를 확인하세요: $PWD/src-tauri/gen/android/app/build/outputs/apk"
  exit 1
fi
mkdir -p "$ROOT/Android 앱"
cp "$APK" "$ROOT/Android 앱/AKFES Android Local.apk"
print -r -- "APK: $ROOT/Android 앱/AKFES Android Local.apk"
