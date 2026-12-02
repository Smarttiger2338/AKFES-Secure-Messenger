#!/bin/zsh
set -euo pipefail
cd "${0:A:h}"
if [[ -f .local-test/activate-macos.sh ]]; then
  source .local-test/activate-macos.sh
fi
./START_LOCAL_TEST_MACOS.sh --no-browser
server-source/server/.venv/bin/python scripts/prepare_iphone_test.py
open client-source/ios/AKFESMessenger.xcodeproj
exec node scripts/iphone_tls_proxy.mjs
