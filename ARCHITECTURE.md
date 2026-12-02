# AKFES Architecture

## Product purpose

AKFES provides end-to-end encrypted messaging across web, desktop and mobile.
Secret chats require an enrolled Arduino. The service relays ciphertext and
delivery metadata. Plaintext and long-term E2EE private keys stay on the clients.

The architecture therefore optimizes for four invariants:

1. one protocol and one UI source serve web and desktop;
2. server components receive only the minimum credentials and database rights
   needed for their role;
3. durable writes use authenticated REST endpoints, while WebSocket carries
   only bounded realtime notifications and signed call signalling;
4. ordinary chat requires no board. New-device sign-in requires one only
   when the account has enabled hardware approval.

## Runtime architecture

```mermaid
flowchart LR
    Client[Web, desktop or mobile client]
    Edge[Caddy edge and static UI]
    Auth[Auth service]
    API[REST API]
    RT[Realtime service]
    DB[(PostgreSQL)]
    Sec[(Security Redis)]
    Bus[(Realtime Redis)]
    Files[(Ciphertext file store)]

    Client -->|HTTPS login and Arduino grants| Edge
    Client -->|HTTPS durable ciphertext and control operations| Edge
    Client -->|WSS ephemeral events| Edge
    Edge -->|/api/auth and /api/arduino| Auth
    Edge -->|/api except auth| API
    Edge -->|/ws| RT
    Auth -->|account and device rows| DB
    Auth -->|challenges and rate limits| Sec
    Auth -->|session revocation publish| Bus
    API -->|durable encrypted state| DB
    API -->|ciphertext blobs| Files
    API -->|rate limits| Sec
    API -->|event publish only| Bus
    RT -->|read-only membership and revocation checks| DB
    RT -->|WS rate limits| Sec
    RT <-->|ephemeral user channels| Bus
```

## Principal data flows

### Login and device trust

The client unlocks its local crypto profile, proves possession of the device
key, and sends credentials to the auth service. The auth service alone verifies
passwords, issues JWTs, and validates Arduino actions. Other services receive
only the JWT public key.

Accounts can register and sign in without hardware. First-board enrollment is
optional and requires a fresh password and proof of the signed-in device key.
A separate account preference controls hardware approval of new devices. When
enabled, a new device stays pending until the owner proves possession of an
enrolled board, either directly or from an existing signed-in device using
the new device's confirmation code. Approval binds the signing keys to the
device and invalidates its pending session. Removing a device requires account
reauthentication. Registering a board for secret content leaves the login
preference unchanged.

### Message send and receive

The client obtains recipient device prekeys, encrypts one envelope per approved
device, and commits the batch through the REST API. The API stores ciphertext,
then publishes a notification. The realtime service delivers the notification;
clients recover missed events by reading durable conversation state after
reconnect. WebSocket cannot write messages.

### Secret content

Secret-message wrapping is a client capability layered above E2EE. To provision
a board or configure its keypad, the Windows operator supplies a local copy of
the private firmware at runtime. Supported browsers can use a configured Arduino
through Web Serial. The server receives neither the PIN nor
plaintext media.

## Code ownership boundaries

- `client-source/client/src`: presentation and application orchestration.
- `client-source/client/src/crypto.ts`: platform-neutral crypto port.
- `client-source/client/src/web-crypto.ts`: browser crypto adapter.
- `client-source/client/src-tauri`: desktop and Android integration, native
  key storage and supported USB board operations.
- `client-source/ios`: SwiftUI, Keychain and the native iOS messaging client.
- `client-source/akfes-core`: reusable Rust E2EE primitives.
- `server-source/server/app/routers`: authenticated REST and WebSocket handlers.
- `server-source/server/app/services`: authorization and state-transition
  policy shared by transports.
- `server-source/deploy`: runtime privilege boundaries and release validation.

## Release

`AKFES_RELEASE.ps1` builds the shared web client and packages its current
assets under `web/` in the server archive. Deployment replaces superseded
assets. Caddy and Uvicorn disable access logs. The server hashes rate-limit
identifiers with HMAC and retains explicit security audit events.
