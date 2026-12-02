#!/bin/zsh
set -euo pipefail
ROOT="${0:A:h}"
[[ "$(uname -s)" == Darwin ]] || { print -u2 '이 빌드는 macOS에서 실행하세요.'; exit 1; }
if [[ -f "$ROOT/.local-test/activate-macos.sh" ]]; then
  source "$ROOT/.local-test/activate-macos.sh"
fi
export AKFES_MACOS_WORKSPACE="$ROOT"
export CARGO_TARGET_DIR="$ROOT/.local-test/macos-target"
export MACOSX_DEPLOYMENT_TARGET=13.0
cd "$ROOT/client-source/client"
"$ROOT/scripts/ensure_macos_dependencies.zsh" --web-only
node scripts/build-brand-icons.mjs
npm run tauri -- build --config src-tauri/tauri.local-macos.conf.json --features local-macos --bundles app
APP="$CARGO_TARGET_DIR/release/bundle/macos/AKFES Messenger.app"
[[ -d "$APP" ]] || { print -u2 '앱을 만들지 못했습니다.'; exit 1; }
codesign --force --sign - "$APP"
VISIBLE_APP="$ROOT/Mac 앱/AKFES Messenger.app"
mkdir -p "$ROOT/Mac 앱"
ditto "$APP" "$VISIBLE_APP"
codesign --verify --deep --strict "$VISIBLE_APP"
touch "$VISIBLE_APP"
print -r -- "macOS app: $VISIBLE_APP"
