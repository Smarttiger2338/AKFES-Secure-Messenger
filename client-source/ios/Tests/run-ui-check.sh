#!/bin/zsh
set -euo pipefail
unsetopt BG_NICE
umask 077
ROOT="${0:A:h:h:h:h}"
if [[ -f "$ROOT/.local-test/activate-macos.sh" ]]; then
  source "$ROOT/.local-test/activate-macos.sh"
fi
STATE="$(mktemp -d /tmp/akfes-ios-ui-XXXXXXXX)"
export AKFES_LOCAL_STATE_DIR="$STATE"
export AKFES_LOCAL_API_PORT="${AKFES_IOS_TEST_API_PORT:-18011}"
export AKFES_LOCAL_WEB_PORT="${AKFES_IOS_TEST_WEB_PORT:-1421}"
export AKFES_IOS_TEST_CONTROL_PORT="${AKFES_IOS_TEST_CONTROL_PORT:-18161}"
CONTROL_URL="http://127.0.0.1:$AKFES_IOS_TEST_CONTROL_PORT"
BUILD_PATH="${AKFES_IOS_TEST_BUILD_PATH:-/tmp/akfes-ios-ui-build}"
CREATED_DEVICE=false
PEER_PID=""
PREVIEW_PID=""
DESIGN_CHECK="${AKFES_IOS_TEST_DESIGN_CHECK:-false}"
ACCOUNT_CHECK="${AKFES_IOS_TEST_ACCOUNT_CHECK:-false}"
PHYSICAL="${AKFES_IOS_TEST_PHYSICAL:-false}"
SOCIAL_CHECK=false
if [[ "${AKFES_IOS_TEST_GROUP_CHECK:-false}" == true || "${AKFES_IOS_TEST_COMMUNITY_CHECK:-false}" == true ]]; then
  SOCIAL_CHECK=true
fi
if [[ "$PHYSICAL" == true && ( "$ACCOUNT_CHECK" == true || "$DESIGN_CHECK" == true || "${AKFES_IOS_TEST_READ_CHECK:-false}" == true || "${AKFES_IOS_TEST_REPLY_CHECK:-false}" == true || "$SOCIAL_CHECK" == true ) ]]; then
  print -u2 '계정·읽음·답장·그룹·커뮤니티 및 화면 검사는 iPhone 시뮬레이터에서 실행해 주세요.'
  exit 2
fi
TEST_SCHEME="${AKFES_IOS_TEST_SCHEME:-AKFESMessenger}"
TEST_CONFIGURATION="${AKFES_IOS_TEST_CONFIGURATION:-Debug}"
CONNECTION_SETTINGS=("AKFES_API_BASE=http://127.0.0.1:$AKFES_LOCAL_API_PORT"
  "AKFES_AUTH_BASE=http://127.0.0.1:$AKFES_LOCAL_API_PORT" "AKFES_WS_BASE=ws://127.0.0.1:$AKFES_LOCAL_API_PORT"
  "AKFES_UI_CONTROL_BASE=$CONTROL_URL")
if [[ "$TEST_SCHEME" == "AKFESMessenger-LocalPhone" && "$TEST_CONFIGURATION" != "LocalPhone" ]]; then
  print -u2 'LocalPhone HTTPS 검증에는 AKFES_IOS_TEST_CONFIGURATION=LocalPhone을 함께 지정하세요.'
  exit 2
fi
if [[ "$PHYSICAL" == true && ( -z "${AKFES_IOS_TEST_DEVICE:-}" || "$TEST_SCHEME" != "AKFESMessenger-LocalPhone" ) ]]; then
  print -u2 'Physical call checks require an explicit device and the LocalPhone scheme.'
  exit 2
fi
if [[ -z "${AKFES_IOS_TEST_DEVICE:-}" ]]; then
  export AKFES_IOS_TEST_DEVICE="$(xcrun simctl create 'AKFES UI Tests' "${AKFES_IOS_TEST_DEVICE_TYPE:-com.apple.CoreSimulator.SimDeviceType.iPhone-17}" com.apple.CoreSimulator.SimRuntime.iOS-27-2)"
  CREATED_DEVICE=true
fi

cleanup() {
  [[ -z "$PREVIEW_PID" ]] || kill "$PREVIEW_PID" 2>/dev/null || true
  [[ -z "$PEER_PID" ]] || kill "$PEER_PID" 2>/dev/null || true
  "$ROOT/STOP_LOCAL_TEST_MACOS.sh" > "$STATE/stop.log" 2>&1 || true
  if [[ "$CREATED_DEVICE" == true ]]; then
    xcrun simctl shutdown "$AKFES_IOS_TEST_DEVICE" >/dev/null 2>&1 || true
    if [[ "$ACCOUNT_CHECK" == true || "$DESIGN_CHECK" == true || "${AKFES_IOS_TEST_REPLY_CHECK:-false}" == true || "$SOCIAL_CHECK" == true ]]; then
      xcrun simctl delete "$AKFES_IOS_TEST_DEVICE"
    fi
  fi
}
trap cleanup EXIT INT TERM
print -r -- "iOS UI artifacts: $STATE"
if [[ "$PHYSICAL" != true ]]; then
  xcrun simctl boot "$AKFES_IOS_TEST_DEVICE" 2>/dev/null || true
  xcrun simctl bootstatus "$AKFES_IOS_TEST_DEVICE" -b > "$STATE/boot.log" 2>&1
fi
if [[ "$ACCOUNT_CHECK" == true ]]; then
  "$ROOT/START_LOCAL_TEST_MACOS.sh" --api-only | sed '/Registration invite:/d'
elif [[ "$PHYSICAL" != true && ( "$DESIGN_CHECK" == true || -n "${AKFES_IOS_TEST_WEB_DIST:-}" ) ]]; then
  # Keep the web peer on a fixed build while the development UI changes.
  "$ROOT/START_LOCAL_TEST_MACOS.sh" --no-browser --api-only | sed '/Registration invite:/d'
  export VITE_AKFES_API_BASE="http://127.0.0.1:$AKFES_LOCAL_API_PORT" VITE_AKFES_AUTH_BASE="http://127.0.0.1:$AKFES_LOCAL_API_PORT"
  export VITE_AKFES_WS_BASE="ws://127.0.0.1:$AKFES_LOCAL_API_PORT" VITE_AKFES_LOCAL_TEST_BUILD=true
  client="$ROOT/client-source/client"
  build="${AKFES_IOS_TEST_WEB_DIST:-$STATE/peer-web}"
  if [[ -z "${AKFES_IOS_TEST_WEB_DIST:-}" ]]; then
    "$ROOT/scripts/ensure_macos_dependencies.zsh" --web-only
    (cd "$client" && ./node_modules/.bin/vite build --outDir "$build") > "$STATE/web-build.log" 2>&1
  fi
  (cd "$client" && exec ./node_modules/.bin/vite preview --outDir "$build" --host 127.0.0.1 --port "$AKFES_LOCAL_WEB_PORT" --strictPort) > "$STATE/web.log" 2>&1 &
  PREVIEW_PID=$!
  for attempt in {1..40}; do
    curl -fsS --max-time 1 "http://127.0.0.1:$AKFES_LOCAL_WEB_PORT/" >/dev/null 2>&1 && break
    kill -0 "$PREVIEW_PID" 2>/dev/null || exit 1
    sleep 0.25
  done
  if [[ "$DESIGN_CHECK" == true ]]; then xcrun simctl status_bar "$AKFES_IOS_TEST_DEVICE" override --time 9:41; fi
else
  "$ROOT/START_LOCAL_TEST_MACOS.sh" --no-browser | sed '/Registration invite:/d'
fi
if [[ "$TEST_SCHEME" == "AKFESMessenger-LocalPhone" ]]; then
  export AKFES_LOCAL_TLS_DIR="$STATE/tls"
  export AKFES_LOCAL_TLS_PORT=18444
  "$ROOT/server-source/server/.venv/bin/python" "$ROOT/scripts/prepare_iphone_test.py"
  TLS_ORIGIN="$("$ROOT/server-source/server/.venv/bin/python" -c 'import json,os;print(json.load(open(os.environ["AKFES_LOCAL_TLS_DIR"]+"/connection.json"))["origin"])')"
  TLS_CA="$("$ROOT/server-source/server/.venv/bin/python" -c 'import base64,os;print(base64.urlsafe_b64encode(open(os.environ["AKFES_LOCAL_TLS_DIR"]+"/ca.cer","rb").read()).decode().rstrip("="))')"
  CONNECTION_SETTINGS=("AKFES_API_BASE=$TLS_ORIGIN" "AKFES_AUTH_BASE=$TLS_ORIGIN" "AKFES_WS_BASE=${TLS_ORIGIN/https/wss}" "AKFES_LOCAL_CA_BASE64URL=$TLS_CA")
  if [[ "$PHYSICAL" == true ]]; then
    CONNECTION_SETTINGS+=(AKFES_UI_CONTROL_BASE=usb "AKFES_UI_RUN_ID=${STATE:t}")
  else
    CONNECTION_SETTINGS+=("AKFES_UI_CONTROL_BASE=$CONTROL_URL")
  fi
  node "$ROOT/scripts/iphone_tls_proxy.mjs" > "$STATE/tls.log" 2>&1 &
  for attempt in {1..40}; do
    [[ ! -f "$STATE/iphone-proxy.pid" ]] || break
    sleep 0.25
  done
  [[ -f "$STATE/iphone-proxy.pid" ]] || { print -u2 "TLS relay failed; see $STATE/tls.log"; exit 1; }
fi
if [[ "$ACCOUNT_CHECK" == true ]]; then
  node "$ROOT/client-source/ios/Tests/account-fixture.mjs" > "$STATE/peer.log" 2>&1 &
else
  node "$ROOT/client-source/client/tests/e2e/ios-peer.mjs" > "$STATE/peer.log" 2>&1 &
fi
PEER_PID=$!
PEER_READY=false
for attempt in {1..60}; do
  if curl -fsS --max-time 1 "$CONTROL_URL/fixture" -o /dev/null 2>/dev/null; then
    PEER_READY=true
    break
  fi
  kill -0 "$PEER_PID" 2>/dev/null || { print -u2 "Web peer failed; see $STATE/peer.log"; exit 1; }
  sleep 0.5
done
[[ "$PEER_READY" == true ]] || { print -u2 'Web peer did not become ready'; exit 1; }
TEST_RESULT=0
DESTINATION="platform=iOS Simulator,id=$AKFES_IOS_TEST_DEVICE"
SIGNING_SETTINGS=(CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-)
if [[ "$PHYSICAL" == true ]]; then
  DESTINATION="platform=iOS,id=$AKFES_IOS_TEST_DEVICE"
  SIGNING_SETTINGS=(CODE_SIGNING_ALLOWED=YES CODE_SIGN_STYLE=Automatic "CODE_SIGN_IDENTITY=Apple Development" "DEVELOPMENT_TEAM=${AKFES_IOS_TEST_TEAM:?Set the development team for physical tests}" -allowProvisioningUpdates
    AKFES_LOCAL_BUNDLE_IDENTIFIER=io.github.smarttiger2338.akfes.messenger.callcheck "INFOPLIST_KEY_CFBundleDisplayName=AKFES Call Check")
fi
xcodebuild -quiet test -jobs 1 \
  -project "$ROOT/client-source/ios/AKFESMessenger.xcodeproj" -scheme "$TEST_SCHEME" \
  -configuration "$TEST_CONFIGURATION" -destination "$DESTINATION" \
  "${CONNECTION_SETTINGS[@]}" \
  -derivedDataPath "$BUILD_PATH" -parallel-testing-enabled NO \
  -resultBundlePath "$STATE/native.xcresult" "${SIGNING_SETTINGS[@]}" > "$STATE/native.log" 2>&1 || TEST_RESULT=$?
cat "$STATE/peer.log"
xcrun xcresulttool get test-results summary --path "$STATE/native.xcresult" --compact > "$STATE/summary.json"
xcrun xcresulttool export attachments --path "$STATE/native.xcresult" --output-path "$STATE/screens" > "$STATE/attachments.log"
print -r -- "UI result: $STATE/summary.json"
exit "$TEST_RESULT"
