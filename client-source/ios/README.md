# AKFES Messenger for iOS

Native SwiftUI client using the web client's navy/blue palette, conversation hierarchy, and shared security terminology. iPad uses a conversation sidebar beside the selected chat; compact screens use a list-to-chat flow.

## Included

- Conversation screen and message composer
- Server-backed registration and login
- Per-account Ed25519 identity and X25519 device keys stored in the device-only Keychain
- Device proof-of-possession for returning logins
- Keychain-backed session restoration and logout
- Proactive session renewal with continued use by already-open conversations and WebSocket reconnects
- Optional Arduino setup guidance at signup, and an account device list with password-confirmed revocation
- New-device sign-in with a confirmation code when the account has enabled Arduino approval. An already approved hardware-capable client can confirm the iOS login.
- Signed PreKey rotation and a 20-key One-Time PreKey pool
- Server-backed conversation list with unread, pinned, muted, archived, and request state
- User search, new direct-conversation requests, and recipient-owned accept/reject controls
- Ed25519 verification of every peer device binding
- Symmetric 40-digit Safety Numbers compatible with the shared AKFES core
- Per-account trust-on-first-use pins with explicit changed-key warnings
- Manual Safety Number confirmation before any future message send can be enabled
- X25519 prekey session establishment compatible with the web and Rust clients
- HKDF-SHA256 directional send/receive chains with 32-message session rotation
- AES-GCM text encryption with canonical E2EE v4 authenticated metadata
- AES-256-GCM file encryption compatible with the web client, with a 25 MiB plaintext limit
- Encrypted-file upload, pending-upload cleanup, download, ciphertext hash verification, plaintext hash verification, and safe export
- Out-of-order receive handling, replay rejection, and bounded skipped-key storage
- Batch fan-out to every verified peer device
- Optional history fan-out to manually verified devices on the same account
- Automatic One-Time PreKey consumption and replenishment after successful receive
- Authenticated WebSocket events with heartbeat, bounded reconnect backoff, and revoked-session handling
- Realtime conversation refresh and durable read receipts through authenticated REST
- Older-message pagination and device-scoped session initialization when the first message is outside the current page
- Privacy-aware typing presence with throttled updates, inactivity stop, server expiry, and per-user group handling
- APNs permission, per-launch device-token registration, foreground refresh, and notification-tap refresh
- Separate sandbox/production APNs environments with the required `aps-environment` entitlement
- Protection information opened from the conversation's security strip, with the chosen view remembered
- General and security-focused information modes with the same protection level
- Safety-number recheck interaction
- Detailed device, fingerprint, E2EE, session, and verification information
- Shared warning language for critical device or trust changes

## Open locally

Open `AKFESMessenger.xcodeproj` in Xcode, select an iPhone simulator or a development device, and run the `AKFESMessenger` scheme.

From the repository root, run `AKFES_IOS_TEST_ACCOUNT_CHECK=true ./client-source/ios/Tests/run-ui-check.sh` to check signup, skipping the board, device settings and returning login on a temporary iPhone simulator.

Account registration, login, device identity, device proof, session restoration, PreKey upload, conversation listing, peer device-binding verification, Safety Number confirmation, encrypted text and file messaging, realtime events, read receipts, typing presence, APNs push registration, verified same-account device synchronization, and foreground 1:1 voice/video calls use the existing server contract. APNs delivery additionally requires Apple signing capabilities and server `.p8` credentials. Secret Arduino-gated content is not connected yet.

## Web-compatible calls

`Calling.swift` uses the pinned WebRTC SDK artifact described in `Packages/WebRTC/Package.swift`. Its upstream BSD notice is also shipped as the app resource `WebRTC-LICENSE.txt`. The iOS-only manifest works around an invalid upstream Swift tools/platform declaration without changing the binary or checksum.

`CallSignal.swift` matches the web's canonical payload and `AKFES-CALL-SIGNAL-v1` Ed25519 domain. Offers, answers, ICE, rejection and termination travel on the existing authenticated WebSocket. Only accepted direct conversations and approved devices with manually verified Safety Numbers are allowed. SDP fingerprints and the media kind are signed. The native signing key remains in Keychain. Incoming calls request microphone/camera access only after acceptance. A timeout, logout, loss of the signaling connection, or app backgrounding releases capture and the peer connection. Another approved own device's signed answer dismisses the incoming call here.

The current call scope is **foreground**, with microphone mute and camera toggle. CallKit, background/terminated-app incoming calls and a TURN relay are not implemented. STUN and local ICE match the web; connectivity across restrictive networks is not guaranteed. Simulator camera absence must not be described as a successful physical video test.

## API configuration

The project declares the device runtime search paths for embedded frameworks in
all build configurations. Before installing a build produced by CI or a manual
command, run `python3 scripts/check_ios_bundle.py <path-to-app>` from the repository
root. This checks embedded Mach-O dependencies without Xcode's injected simulator
framework paths. Signature verification alone does not detect missing loader paths.

For a physical iPhone on the Mac's Wi-Fi, run `START_IPHONE_TEST.command` at the
repository root and select the `AKFESMessenger-LocalPhone` scheme. Follow the
[installation guide](../../LOCAL_TEST_GUIDE_KO.md). The generated connection
settings and private CA keys live in ignored `.local-test/iphone`; only the public
CA is embedded into the local app. The local scheme uses a separate app identifier
and an empty APNs entitlement file so normal foreground tests can use a Personal
Team. Signing in to an Apple account, pairing and Developer Mode remain user steps.

LocalPhone uses HTTPS/WSS and validates the exact configured private host, its
certificate chain, hostname and validity dates against that Mac's development CA.
The custom anchor is compiled only with `DEBUG && AKFES_LOCAL_PHONE`. Other builds
retain the system trust store. No global certificate trust changes are made.

Debug builds default both services to `http://127.0.0.1:18001` and realtime to `ws://127.0.0.1:18001/ws`, matching `START_AKFES.command` on the Mac. Run the local server first, then select an iPhone simulator. A physical iPhone's loopback address does not reach the Mac. For a device or production build, set `AKFES_API_BASE` to the HTTPS control-plane origin and `AKFES_AUTH_BASE` to the HTTPS authentication origin. If both roles share one origin, `AKFES_AUTH_BASE` may match `AKFES_API_BASE`. `AKFES_WS_BASE` may be set to a separate WSS origin; when empty, it is derived from `AKFES_API_BASE`. Release builds intentionally refuse non-TLS remote endpoints and an absent API origin.

## Local checks

Run `Tests/run-checks.sh` to verify session renewal/isolation, URL policy, realtime event decoding, Safety Numbers, and shared web/Rust text/file crypto vectors. To also run the actual native API client against the running local server, pass the local invitation file path as its argument. The API check registers three temporary accounts and exercises search, request acceptance/rejection, authorization, returning-device proof, renewal, and revoked-session rejection without writing Keychain entries.

### Simulator UI and web interoperability

From the repository root, run `./client-source/ios/Tests/run-ui-check.sh`. It requires the installed Xcode iOS 27.2 runtime, the local Node/Python tools, and Chrome. The isolated fixture uses ports 1421, 18011 and 18161.

For the focused read-receipt check, run `AKFES_IOS_TEST_READ_CHECK=true ./client-source/ios/Tests/run-ui-check.sh` with a simulator. The web peer compares its server-side read marker while the iOS user searches, backgrounds the app, reads older messages and returns to the newest message.

Run `AKFES_IOS_TEST_COMMUNITY_CHECK=true ./client-source/ios/Tests/run-ui-check.sh` to check channel membership, role changes, consecutive messages by the same author and per-channel drafts between a temporary iPhone simulator and Chrome. To exercise the regular-width server rail in the same scenario, also set `AKFES_IOS_TEST_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPad-Air-11-inch-M4`.

Run `AKFES_IOS_TEST_GROUP_CHECK=true ./client-source/ios/Tests/run-ui-check.sh` to create a group from an iPhone simulator and two separate Chrome accounts. The three clients compare each pair’s safety number, exchange messages and check the sender names and history after signing in again.

Run `AKFES_IOS_TEST_REPLY_CHECK=true ./client-source/ios/Tests/run-ui-check.sh` to exercise encrypted text and attachment replies between iOS and Chrome. The test opens the original on each client, checks literal pasted text, and restores the replies after restarting the app and signing in to the browser again.

The runner creates a dedicated simulator, temporary SQLite database and web peer. XCTest drives registration, rejected-password and returning-device login, conversation requests, matching Safety Numbers, encrypted text and file transfer in both directions, the real iOS file picker/exporter, and app relaunch. Files are compared byte for byte. The app uses its normal authentication, Keychain, trust and encryption paths; there are no app-side login or verification bypasses. The loopback coordinator is test-only and is never included in the app.

The runner prints a private `/tmp/akfes-ios-ui-...` directory containing the Xcode result bundle, screen/video attachments, web screenshots and summary. It stops its test services and shuts down a simulator it creates. Existing user data stays separate. The focused reply run removes the simulator it created after exporting the results. Other runs retain their simulator for inspection. A simulator supplied with `AKFES_IOS_TEST_DEVICE` remains available.

Use normal simulator signing (the runner uses local ad-hoc signing). `CODE_SIGNING_ALLOWED=NO` is suitable for compile-only checks, but does not provide the runtime Keychain entitlements needed for registration and login.

For physical LocalPhone builds, put `DEVELOPMENT_TEAM = your-team-id` in
`.local-test/iphone/Signing.xcconfig` at the repository root. Xcode reads this
machine-specific file alongside the connection settings produced by the launcher.

To repeat the complete UI scenario over the physical-device HTTPS/WSS path:

```zsh
AKFES_IOS_TEST_SCHEME=AKFESMessenger-LocalPhone \
AKFES_IOS_TEST_CONFIGURATION=LocalPhone ./client-source/ios/Tests/run-ui-check.sh
```

`Tests/LocalTLSCheck.swift` separately exercises the development anchor with valid,
unrelated, wrong-host and expired certificate cases. The HTTPS proxy rejects
unexpected Host headers and exposes API/health/WebSocket routes only.

The UI runner uses independent ports 18011/1421 and a private temporary database,
so it leaves the user's live 18001/1420 service and accounts intact. LocalPhone
tests use their own TLS directory and listener on 18444, without replacing the
physical iPad app's embedded CA. The default simulator run checks registration,
login, trust, text, files and relaunch. Simulator call capture is opt-in with
`AKFES_IOS_TEST_SIMULATOR_CALLS=true`; it is unsuitable when the host reports
RemoteIO device failures. Strict call checks do not treat an ICE/DTLS connection
alone as successful audio.

For a paired, unlocked physical device, use the same runner with
`AKFES_IOS_TEST_PHYSICAL=true`, `AKFES_IOS_TEST_DEVICE=<UDID>`,
`AKFES_IOS_TEST_TEAM=<team>`, and the LocalPhone scheme/configuration above.
It installs a separate `io.github.smarttiger2338.akfes.messenger.callcheck` app,
uses new test accounts and the temporary server, and leaves the user's ordinary
LocalPhone app/data intact. Physical XCTest commands use `devicectl` USB file
transfer in the **test runner's own Documents directory**, tagged with a run ID;
no coordinator route is exposed on the LAN and no test hooks are added to the
shipping application. This also avoids background XCTest local-network prompt
limitations. The app's real traffic still uses pinned HTTPS/WSS and WebRTC.
Physical checks exercise voice calls initiated by
both sides, mute/end, video acceptance/rejection, camera toggle and video calling
in both directions. They inspect DTLS, audio RTP and encoded/decoded video frame
statistics. Files and process restoration remain covered by the simulator run.
Audio uses the SDK's AudioEngine module with explicit input/output availability and balanced recording/playout cleanup.
AVAudioSession activation/deactivation runs off the main actor. Video tests
require fresh frame increments, including after toggling the camera back on.
See the [platform support and verification guide](../../PLATFORM_PARITY_KO.md).
