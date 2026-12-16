---
schema_version: 1
id: "feature.extension-pairing"
title: "Browser Extension Pairing and Transport"
kind: "feature"
status: "verified"
summary: "Ephemeral 8-character pairing codes, chrome-extension origin validation, persistent credentials, and verified Chromium/Firefox extension packaging."
tags: ["extension", "pairing", "websocket", "chromium", "mv3"]
source_paths: ["scripts/build-extension.mjs", "shared/aevra-source.json", "shared/aevra/apps/extension/manifest.json", "shared/aevra/package.json", "shared/aevra/scripts/pack-extension.mjs", "src/daemon/pairing-codes.ts", "src/daemon/pairing-server.ts", "src/daemon/pairing-store.ts", "src/extension/archive.ts", "src/extension/firefox.ts", "src/extension/install.ts", "src/extension/release.ts", "test/extension-compat.contract.test.ts", "test/firefox-extension.unit.test.ts", "test/pairing.unit.test.ts"]
related_specs: ["architecture.daemon-and-lifecycle", "architecture.mcp-protocol", "feature.web-ui"]
last_doc_update_at: "2026-12-16T10:13:31Z"
last_verified_at: "2026-12-16T10:13:31Z"
last_verified_code_commit: "9e83ed426cb9a32ee474d6f5dd1bcd032cfdac89"
last_source_change_commit: "9e83ed426cb9a32ee474d6f5dd1bcd032cfdac89"
last_source_change_at: "2026-12-16T16:01:02+07:00"
source_fingerprint: "sha256:bc53e6d4ea6e6b626da28f69e84d669306795c5ba61187fec2895abcf1114daf"
---

# Browser Extension Pairing and Transport

## Purpose and boundaries
Aevra Browser pairs with Chromium-based browsers (Chrome, Edge, Brave, Chromium) and Firefox 121+ via unpacked Manifest V3 (MV3) extensions. Pairing establishes bidirectional, secure WebSocket communication over loopback without third-party cloud brokers or external servers. Ephemeral one-time pairing codes authenticate browser profile registrations, which persist in local storage.

## Observable behavior
- **Pairing Code Generation**: `aevra-browser pair` (or UI action `Create pairing code`) mints a high-entropy 8-character uppercase alphanumeric code with a 5-minute time-to-live (TTL).
- **Origin Gate**: `POST /api/browser/pair` accepts only an exact `chrome-extension://<32 letters a-p>` or Firefox `moz-extension://<uuid>` Origin (nothing after the id). Ordinary webpage origins and malformed extension origins are rejected with 403 Forbidden. The pairing is bound to the extension id that Origin names: a mismatching `extensionId` is `EXTENSION_ID_INVALID`, and a Firefox popup that reports its gecko id is stored under the Origin uuid. The extension WebSocket listener in the pinned aevra source still accepts only `chrome-extension://` origins.
- **Single-Use Redemption**: Each code can only be redeemed once. Redeeming returns a cryptographic session token and WebSocket URL.
- **Persistent Pairing Profiles**: Successfully paired browser extension IDs and profile names are saved in `<stateDir>/pairings.json`.
- **Revocation**: Specific profiles can be revoked (`unpair <id>`), or all pairings invalidated at once (`unpair --all`), which immediately disconnects active extension WebSockets.

## Workflow
1. **Extension Installation**: User downloads `aevra-browser-extension.zip` (or `aevra-browser-extension-firefox.zip`) via `aevra-browser extension install [--browser chrome|firefox]`.
2. **Load in Browser**: In `chrome://extensions` click **Load unpacked** on `aevra-extension`; in `about:debugging#/runtime/this-firefox` click **Load Temporary Add-on...** on `aevra-extension-firefox/manifest.json`.
3. **Code Creation**: User runs `aevra-browser pair` to generate an 8-character code.
4. **Redemption**: User enters code and pairing port in the extension popup. The extension posts to `/api/browser/pair`.
5. **WebSocket Link**: The extension establishes an authenticated WebSocket link to the daemon's extension listener port (`47843` by default).

## Release and compatibility

The standalone Browser package and its GitHub tag are version 1.2.0. Both extension
archives retain manifest version 1.3.0 from the checked shared snapshot. The release
builder verifies every entry in `shared/aevra-source.json` before packing Chromium
and derives Firefox from that build. The packer takes the pinned Chromium declarations from the standalone development lock; it does not install the vendor development graph. The vendor driver and Core runner are separate
pins. A Browser release does not silently refresh any of these three sources.

## Code map
- `src/daemon/pairing-codes.ts` — Ephemeral 8-character pairing code generation, expiration management, and single-use redemption tracking.
- `src/daemon/pairing-server.ts` — Loopback pairing HTTP endpoint (`POST /api/browser/pair`), origin validation, and error reporting.
- `src/daemon/pairing-store.ts` — Persistent JSON storage for paired extension profiles (`<stateDir>/pairings.json`).
- `src/extension/install.ts` — Extension download from GitHub releases, version comparison, unpacking, and installation lifecycle.
- `scripts/build-extension.mjs` — Verifies checked shared files and produces the Chromium and Firefox ZIP/checksum pairs.
- `shared/aevra-source.json` and `shared/aevra/package.json` — Record snapshot provenance and inherited extension version.
- `src/extension/archive.ts` — ZIP archive decompression safety, CRC verification, and zip-slip path traversal guards.

## Interfaces and data
- **Pairing API**:
  - `POST /api/browser/pair`: Body `{ code, extensionId, profileName }`. Returns `{ token, wsUrl }`.
- **Pairing Store Schema (`pairings.json`)**:
  - `version`: Store format version (integer).
  - `epoch`: Global revocation counter; incrementing drops all sessions.
  - `items`: Array of `{ pairingId, extensionId, profileName, createdAt }`.

## Verification
- `test/pairing.unit.test.ts` validates code generation, 5-minute expiration, and single-use redemption.
- `test/pairing-store.unit.test.ts` verifies profile persistence, profile name fallback, and atomic file saves.
- `test/extension-install.unit.test.ts` tests zip downloading, path validation, and `--yes` upgrade behaviors.
- `test/extension-compat.contract.test.ts` covers the pinned driver and shared extension command contract.
- `test/firefox-extension.unit.test.ts` covers Firefox manifest and runtime adaptation.
- `test/archive.security.test.ts` ensures path traversal and oversized zip bombs are rejected.

## Related documentation
- [Browser Daemon and Process Lifecycle](../architecture/daemon-and-lifecycle.md)
- [Settings, Guide, and About Web UI](web-ui.md)
- [Startup Ports and Configuration Resolution](../workflows/startup-ports-configuration.md)

## Known limitations and open questions
- Moving the unpacked extension directory on disk changes Chromium's computed extension ID, requiring re-pairing.

<!-- BEGIN MANUAL NOTES -->
<!-- END MANUAL NOTES -->
