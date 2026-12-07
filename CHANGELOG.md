# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may break).

## [0.1.2] - 2026-12-07

### Changed

- **Pinterest is now the default image provider**, with automatic DDGS
  fallback. `pinterest.enabled` and `pinterest.authorized` default to `true`,
  and `pinterest.sdkPath` defaults to `QQBRIDGE_PINTEREST_SDK_PATH` or the
  bundled copy. Set `bridge.images.pinterest.enabled` to `false` to opt out.
- The Windows release bundles the Pinterest guest SDK
  (ReverserID/Pinterest-Unofficial-API @ `941014d`). It is compiled at build
  time from source-manifest-verified sources and lives in
  `app/vendor/pinterest-unofficial`, with its MIT notice in
  THIRD-PARTY-NOTICES.txt.
- The launcher health check and wizard now also check Pinterest, with an
  optional live test.

## [0.1.1] - 2026-12-07

Reliability release. The portable Windows ZIP still works out of the box:
DDGS image search is bundled and needs no API key.

### Changed

- Image search pipeline:
  - provider routing and per-conversation provider preferences
  - DDGS result replenishment when results are filtered out
  - time and place qualifiers (e.g. "最近", "在…拍") and multi-person / duo requests
  - an image blacklist, a per-conversation image lock and better relevance scoring
  - replies no longer claim an image was sent when delivery failed
- Group chats: better recent-context tracking and a reply budget.
- Codex App Server: more robust reply handling.

### Added

- Optional Pinterest guest provider. It is **off by default** and not bundled;
  it needs Pinterest authorization and an operator-installed SDK
  (see README → Image search).

## [0.1.0] - 2026-11-18

First public release. Windows-only, Chat-only.

### Added

- Official Tencent QQ Bot transport.
  - QR-code binding and WebSocket gateway.
  - De-duplication and a single-instance lock.
- Chat-only backends:
  - **Claude Code**, `stream` or `oneshot`, with all model tools disabled.
  - **Codex App Server** in restricted mode:
    - isolated `CODEX_HOME`
    - local tools disabled and approvals rejected
    - a runtime monitor
    - hosted web search only
    - mandatory `verify-codex-restricted` probes
- Separate C2C user and group allowlists, and an @mention gate for groups.
- Per-conversation model selection (`/model`), sessions and long-term Memory (`/memory`).
- Editable Persona (`data/persona.md`) with history-preserving reload.
- Culture KB (Chinese internet slang and community norms) with learned corrections.
- Openverse image search and send (`/image`). No AI image generation.
- Explicit `/approve once` gate for messages that look dangerous.
- Offline test suite with an isolated data directory. Live tests are opt-in (`npm run test:live`).
- GitHub Actions CI (Windows, Node 22 and 24).

### Known limitations

- Windows 10/11 only. Linux and macOS are untested.
- No OS-level sandbox. Codex restricted mode is not AppContainer-isolated.
- Gemini CLI, Cursor Agent and custom CLIs are blocked for QQ.
- `qqbridge claude|codex` must be started with `--no-terminal` and an explicit `--transport`.
- A pending "dangerous message" approval is shared across conversations.
