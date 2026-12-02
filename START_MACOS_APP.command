#!/bin/zsh
set -euo pipefail
ROOT="${0:A:h}"
APP="$ROOT/Mac 앱/AKFES Messenger.app"
if [[ ! -d "$APP" ]]; then
  "$ROOT/BUILD_MACOS_APP.sh"
fi
open "$APP"
