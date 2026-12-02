#!/bin/zsh
set -euo pipefail

IOS_ROOT="${0:A:h:h}"
CHECK_DIR="$(mktemp -d /tmp/akfes-swift-checks-XXXXXXXX)"
CORE_FILES=()
for name in AuthModels APIClient DeviceIdentity KeychainStore PreKeyStore MessagingModels FileCrypto RatchetEngine TrustStore CallSignal RealtimeStore; do
  CORE_FILES+=("$IOS_ROOT/AKFESMessenger/$name.swift")
done
VECTOR="$IOS_ROOT/../client/src/interop-vectors.json"

for check in SessionCompatibilityCheck RealtimeURLCheck RealtimeEventCheck SafetyNumberVectorCheck RatchetProtocolVectorCheck FileCryptoCheck CallSignalCheck VisibleReadMarkerCheck ReplyCompatibilityCheck; do
  swiftc -D DEBUG -swift-version 6 -module-cache-path "$CHECK_DIR/modules" \
    "${CORE_FILES[@]}" "$IOS_ROOT/Tests/$check.swift" -o "$CHECK_DIR/$check"
  "$CHECK_DIR/$check" "$VECTOR"
done

swiftc -D DEBUG -swift-version 6 -module-cache-path "$CHECK_DIR/modules" \
  "${CORE_FILES[@]}" "$IOS_ROOT/AKFESMessenger/ConversationSecurityStore.swift" \
  "$IOS_ROOT/AKFESMessenger/MessagingStore.swift" \
  "$IOS_ROOT/AKFESMessenger/ConversationMessageStore.swift" "$IOS_ROOT/Tests/GroupRecipientCheck.swift" \
  -o "$CHECK_DIR/GroupRecipientCheck"
"$CHECK_DIR/GroupRecipientCheck"

if [[ $# -gt 0 ]]; then
  swiftc -D DEBUG -swift-version 6 -module-cache-path "$CHECK_DIR/modules" \
    "${CORE_FILES[@]}" "$IOS_ROOT/Tests/LocalConversationFlowCheck.swift" -o "$CHECK_DIR/LocalConversationFlowCheck"
  "$CHECK_DIR/LocalConversationFlowCheck" "$1"
fi
