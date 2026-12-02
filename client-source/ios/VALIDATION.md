# iOS validation record

## Passed

- Xcode project structure and scheme discovery
- Property-list syntax for `project.pbxproj`
- Swift parser check for every app source file
- iOS SDK type check for the authentication, Keychain, CryptoKit, network, and session-store layers
- Existing server registration/login matrix
- Existing production device proof-of-possession and one-time challenge behavior
- Interrupted registration recovery behavior
- Existing PreKey replenishment, reservation, and conversation-policy tests (11 passed)
- iOS SDK type checks for Signed PreKey rotation, One-Time PreKey storage, conversation decoding, and messaging bootstrap
- iOS SDK type checks for peer Ed25519 binding verification, trust pins, and changed-key handling
- Local identity changes invalidate prior Safety Number confirmation instead of silently preserving trust
- Safety Number protocol vector: `9247 9437 7794 7059 2967 1787 5918 6349 8992 7538`
- Safety Number symmetry, ten-group formatting, and forty-digit checks
- E2EE v4 AAD shared protocol vector and delimiter rejection checks
- Deterministic X25519 initiator/responder root-key agreement self-test
- Directional Ratchet send/receive chain agreement self-test
- AES-GCM authenticated round-trip self-test
- Existing server message, batch, Ratchet-envelope, PreKey, and conversation tests (10 passed)
- iOS SDK type checks for the realtime client, read receipts, and verified same-account device fan-out
- WebSocket URL validation requires WSS outside the local debug endpoint and keeps session tokens out of the URL
- Realtime authentication-frame, heartbeat, reconnect, policy-close, and revoked-session handling source audit
- Existing server WebSocket typing scope and durable read-receipt integration test (1 passed)
- Realtime typing-event decoding, 1.8-second send throttling, inactivity stop, bounded remote expiry, and per-user group-state source checks
- Typing transmission defaults to disabled until the authenticated profile privacy preference has loaded; the server rechecks the setting for every start event
- Current-device `device_revoked` realtime events follow the same immediate logout path as revoked sessions
- iOS SDK type checks for APNs authorization, per-launch token forwarding, foreground handling, notification-tap refresh, and sandbox/production separation
- APNs tokens are never persisted by the iOS client and are removed server-side on logout, device revocation, reassignment, or permanent APNs rejection
- Server APNs registration encryption, token validation and normalization, token reassignment, pending-device rejection, privacy-preserving payload, provider-key validation, and `Unregistered` handling tests (5 passed)
- Complete server test suite after compatibility fixes (45 passed)
- Web, Swift and Rust derive the same fixed X25519 session root, directional chain and message key, and decrypt the same Korean/emoji message and file ciphertext (`client/src/interop-vectors.json`)
- Rust core unit/integration/interoperability suite (20 passed)
- Web cryptography, verified own-device selection/receive policy and call-signature suite (7 passed)
- Chrome end-to-end suite against an isolated temporary server (2 passed): two-account encrypted text round-trip; verified same-account outgoing history across two independent browser devices
- iOS credential renewal preserves existing message-store snapshots, isolates logged-out accounts, and preserves existing Keychain JSON decoding
- iOS decodes message pages both with and without the additive `session_starts` field
- Server history regression: 120 messages, cursor paging, device-scoped session initialization, unchanged legacy page results and non-member rejection
- Operational permission regressions: API Redis ACL includes push registration; auth PostgreSQL role can read only the device ID column needed for push-token deletion
- Deployment recreates the Redis ACL service and the one-shot database grants service so bind-mounted script updates take effect
- Full unsigned iOS Debug and Release builds passed under Swift 6 after fixing notification delegate isolation and message bubble style types
- AES-256-GCM file round-trip, envelope validation, filename sanitization, ciphertext tamper rejection, and plaintext-hash rejection checks
- Existing server pending-file commit, discard, and stale-cleanup lifecycle tests (2 passed)
- File download verifies the server ciphertext SHA-256 before AES-GCM authentication and verifies plaintext size and SHA-256 before export
- Failed file-message commits make a best-effort pending-upload discard; already committed files remain protected from late discard
- Other devices on the same account are excluded from history synchronization until their Safety Number is manually confirmed
- A missing peer approved device fails message delivery instead of reporting a same-account-only fan-out as success
- Messages sent from a verified device on the same account render as outgoing history
- Source audit confirming that account identities use separate Keychain entries
- Source audit confirming that the unconnected conversation preview does not claim verified E2EE or allow sending

## Environment-limited

- Full builds require allowing Xcode's compiler helper processes outside the restricted process; this was granted and both builds passed. Simulator/device UI execution was not part of this pass.
- Full builds still emit pre-existing iPad orientation/launch configuration warnings.
- Live APNs remains untested without Apple provider credentials and a signed device build.
- Live PostgreSQL/Redis role and ACL execution is now covered by the Docker runtime pass recorded below. No production server was modified.

## Current functional boundary

Registration, login, device identity, returning-device proof, session restoration and proactive renewal, logout, pending-device status, PreKey upload, conversation listing, peer and own-device verification, Safety Number confirmation, Double Ratchet text and encrypted-file messaging, verified same-account history synchronization, realtime events, read receipts, typing presence, and APNs push registration/delivery are implemented against the server contract. Message history supports older pages and optional device-scoped initialization envelopes. Updated web/desktop clients and iOS share ordinary text/file own-device synchronization only after manual verification. E2EE v1–v3 are intentionally not enabled. Live APNs delivery still requires an Apple provisioning profile and provider `.p8` credentials. Secret Arduino-gated content and calls remain disconnected on iOS; unsupported message types are not shown as ordinary plaintext.

## Follow-up verification — 2026-11-15

Rechecked the current working tree after reviewing the latest compatibility-fix conversation. This pass did not change application code.

- Server: 45 tests passed (`pytest -q -p no:cacheprovider`).
- Web: TypeScript `--noEmit` passed; interoperability, own-device synchronization, and call-signature suites passed (7 tests).
- Rust: locked, offline core suite passed (18 unit tests and 2 integration tests).
- Swift: rebuilt and executed session renewal/logout isolation/old-new page decoding, shared Ratchet vector, Safety Number, and encrypted-file checks; all four checks passed.
- Full unsigned iOS Debug and Release builds passed again using a fresh temporary derived-data directory.
- `git diff --check` passed.

Not rerun in this pass: browser end-to-end tests, simulator/device UI, historical release binaries, live APNs, or live PostgreSQL/Redis ACL behavior. The Docker daemon was unavailable (its Unix socket did not exist). The prior Chrome end-to-end results above remain historical, not new results from this pass.

## Docker runtime and browser verification — 2026-11-15

Started Docker Desktop and used the exact PostgreSQL/Redis image digests from `server-source/release/docker-image-digests.env`: PostgreSQL 16.14 and two separate Redis 7.4.10 instances. Disposable local containers used fresh TLS certificates, production startup/role/ACL scripts, and temporary in-memory container data; no deployment credentials or production service were used.

- PostgreSQL schema creation/migration and runtime grants passed against the actual PostgreSQL engine.
- Verified TLS connections, rejection of plaintext connections and rejection of a client certificate belonging to another database role.
- The auth role can delete push registrations by device ID, cannot read token ciphertext, and the realtime DB role cannot write.
- The actual push-registration handler passed against PostgreSQL and the API Redis ACL. The actual logout handler passed under the auth database role, committing token deletion, session-version invalidation and an audit event.
- All three security Redis roles passed allowed-key operations and rejected forbidden keys. The push-registration rate limiter passed with fail-closed enabled and local fallback disabled.
- API-to-realtime Redis Pub/Sub passed with separate role credentials.
- Started separate auth, API and realtime HTTP/WebSocket processes backed by PostgreSQL and both TLS Redis services. All readiness checks passed.
- Chrome E2E: **2 passed**, no skips: two-account encrypted message round-trip; verified same-account history synchronization across separate browser devices. Only the temporary fixture database bypasses physical Arduino approval to prepare the second-device test.
- Checked all three service logs: no application traceback or local realtime fallback.
- Existing server suite: **45 passed**; TypeScript check and `git diff --check` passed.

The reusable runner is `server-source/server/tests/runtime_docker_check.py`. Docker Desktop shared-file execution required copying the unchanged PostgreSQL initialization script inside the container before sourcing it; deployment scripts were not modified for this workaround. Temporary application processes and labeled test containers were removed after the run. Docker Desktop remains running. Live Apple APNs delivery and physical Arduino approval remain outside this pass.
