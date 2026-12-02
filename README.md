# AKFES Secure Messenger

AKFES is a device-oriented end-to-end encrypted messenger with a web client,
desktop apps for macOS and Windows, and mobile clients for Android and iOS.
This repository is the public source of the original AKFES project;
security protocol, authorization, and deployment boundaries remain owned by the
canonical implementation in this repository.

## Source layout

| Component | Source and setup |
| --- | --- |
| Web, macOS, Windows and Android | [Shared React interface and Tauri apps](client-source/client/) · [Client build guide](client-source/README_KO.md) |
| iPhone and iPad | [SwiftUI client and Xcode setup](client-source/ios/README.md) |
| Native encryption and optional hardware | [Rust core](client-source/akfes-core/) · [Encrypted Arduino firmware source](client-source/arduino/) |
| Messaging server | [FastAPI service and tests](server-source/server/) · [Server guide](server-source/README_KO.md) |
| Deployment | [Local and hosted configurations](server-source/deploy/) · [Local setup guide](LOCAL_TEST_GUIDE_KO.md) |

## What contributors may customize

- visual tokens, layout, accessibility, and localization;
- presentation-only React components;
- tests, documentation, performance, and bug fixes that preserve the protocol;
- security improvements accompanied by negative tests.

Changes to authentication, E2EE, device trust, message envelopes, server roles,
database migrations, Arduino grants, or release signing are **security-boundary
changes**, not ordinary UI customization. They require maintainer review and the
verification rules in [SECURITY.md](SECURITY.md).

Read [the customization boundary](docs/CUSTOMIZATION_BOUNDARY.md),
[protocol governance](docs/PROTOCOL_GOVERNANCE.md), and
[architecture](ARCHITECTURE.md) before contributing. UI work should also follow
the research-backed [interaction design foundations](docs/DESIGN_FOUNDATIONS.md).

## Local development

For the persistent macOS Docker server, double-click `AKFES 서버 열기.command` in
Finder. Press Return to open Messenger, or enter `2` and press Return to open the
admin panel. The launcher starts Docker Desktop and the server when needed.
The existing `START_AKFES_DOCKER.command` shortcut opens the admin panel directly.
In the Finder menu, choose `3` to check the launcher with Docker offline, or `4`
to test startup, both web entry points, and data persistence on a disposable
server with Docker Desktop running. For automation, run
`python3 scripts/check_local_server.py quick --json` or use `restart` for the
Docker check.
Open `AKFES_DOCKER_LOGIN.command` for the initial operator login.
`STOP_AKFES_DOCKER.command` stops the services and keeps their data. See
[the Mac setup guide](LOCAL_TEST_GUIDE_KO.md) for the storage locations and restart instructions.

For the separate SQLite development setup on macOS:

Double-click `START_AKFES.command` to open the local app, or run:

```zsh
./START_LOCAL_TEST_MACOS.sh
```

Use `STOP_AKFES.command` to stop it. Data stays in `.local-test`. This local
setup does not require an active hosted server. See [the local guide](LOCAL_TEST_GUIDE_KO.md)
for invitation codes, native iOS simulator access, and repeatable checks.

On Windows PowerShell:

```powershell
.\START_LOCAL_TEST_NO_DOCKER.ps1
```

For client-only development:

```powershell
cd .\client-source\client
npm ci
npm run dev
```

Build output, local databases, bundled Arduino toolchains, secrets, and release
archives are intentionally excluded from Git. The release scripts regenerate
them from reviewed source.

To check registration, new-device approval, friend profiles, and navigation
between servers, channels, and group chats in a disposable database,
run `python scripts/check_browser_smoke.py` from the root with the
locked Python and npm dependencies installed and Node 22 on your path. It uses
local Chrome by default. To use Playwright's Chromium, install it with
`npx playwright install chromium` in `client-source/client` and set
`AKFES_PLAYWRIGHT_CHANNEL=chromium`.

## Preparing a GitHub upload

From the repository root, run the offline check before publishing:

```sh
python3 scripts/check_publish.py --staged --history
```

The check covers working files eligible for Git, the exact staging area, and
commits reachable from local branches, tags and remote-tracking refs. It reports
paths and finding types for recognized private keys, access tokens, deployment
credentials, databases, and files excluded by the current ignore rules. Review
the staged diff yourself for personal information, screenshots and credentials
outside those formats. Keep local accounts, invitations, signing settings,
device data and build products on the machine. GitHub Actions repeats the
working-file and history checks on pull requests and pushes to `main`.

## Security model

The official server treats every client—including modified clients—as hostile.
It validates schemas, authorization, conversation state, device identity,
ratchet metadata, quotas, and rate limits server-side. A custom client can alter
its own interface; it cannot grant itself authority, upload executable UI to the
server, change another client's code, or make the server decrypt messages.

## License and official identity

Source code is available under the [MIT License](LICENSE). “AKFES”, official
logos, official hosted services, and signed official releases are not granted by
that license; see [TRADEMARKS.md](TRADEMARKS.md). Forks must not represent
themselves as an official AKFES release.
