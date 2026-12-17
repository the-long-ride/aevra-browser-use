---
schema_version: 1
id: "architecture.mcp-protocol"
title: "MCP Protocol and Browser Tools Engine"
kind: "architecture"
status: "verified"
summary: "Exposes ten browser tools and optional isolated Code Mode via JSON-RPC 2.0 stdio bridge and loopback HTTP transport with bearer token security."
tags: ["mcp", "tools", "protocol", "jsonrpc", "automation"]
source_paths: ["scripts/assemble-code-mode-release.mjs", "scripts/build-code-mode-from-core.mjs", "scripts/code-mode-core-pin.json", "scripts/lib/code-mode-release.mjs", "scripts/release-target.mjs", "scripts/release-workflows.test.mjs", "scripts/stage-code-mode-runner.mjs", "scripts/verify-package-runtime.mjs", "shared/aevra/apps/extension/src/code-mode-read.ts", "shared/aevra/apps/extension/src/rpc-command.ts", "src/daemon/code-mode-tabs.ts", "src/daemon/mcp-http.ts", "src/mcp/code-mode-legacy.ts", "src/mcp/code-mode-package.ts", "src/mcp/code-mode-runner.ts", "src/mcp/code-mode.ts", "src/mcp/diagnostics.ts", "src/mcp/handlers.ts", "src/mcp/jsonrpc.ts", "src/mcp/operations.ts", "src/mcp/schemas.ts", "src/mcp/tools.ts", "src/mcp/validate.ts", "test/code-mode-broker.unit.test.ts", "test/code-mode-extension.unit.test.ts", "test/code-mode-live.integration.test.ts", "test/code-mode-package.unit.test.ts", "test/code-mode-runner.unit.test.ts", "test/code-mode.integration.test.ts", "test/mcp-http.security.test.ts"]
related_specs: ["architecture.daemon-and-lifecycle", "feature.agent-integration", "feature.extension-pairing"]
last_doc_update_at: "2026-12-16T10:48:58Z"
last_verified_at: "2026-12-16T10:48:58Z"
last_verified_code_commit: "9e83ed426cb9a32ee474d6f5dd1bcd032cfdac89"
last_source_change_commit: "9e83ed426cb9a32ee474d6f5dd1bcd032cfdac89"
last_source_change_at: "2026-12-16T16:01:02+07:00"
source_fingerprint: "sha256:a7c44d3fee8edcc22facf84d59ab9bc141493a610b793a4332404bebb003be3a"
---

# MCP Protocol and Browser Tools Engine

## Purpose and boundaries
Aevra Browser exposes ten browser control tools compliant with the Model Context Protocol (MCP) standard. The tools allow AI assistants (such as Claude Code, Codex, and Antigravity) to inspect web page structure, interact with elements, navigate URLs, capture screenshots, and execute scripts in real user browsers. Tools operate over both a standard JSON-RPC stdio pipe (`aevra-browser mcp`) and an authenticated HTTP SSE endpoint (`POST /mcp`).

## Observable behavior
- **10 Standard Tools**:
  1. `browser_connect`: Attaches to a paired extension profile or CDP endpoint.
  2. `browser_tabs`: Lists open browser tabs with tab IDs, titles, and URLs.
  3. `browser_navigate`: Navigates a tab to a specified URL with navigation guardrails.
  4. `browser_snapshot`: Captures accessibility-tree snapshots and page structural DOM nodes.
  5. `browser_act_many`: Executes a sequence of DOM actions (clicks, keyboard input, select, hover).
  6. `browser_read`: Reads text or DOM contents of a targeted element or the whole page.
  7. `browser_execute_script`: Runs bounded locator actions, not arbitrary JavaScript.
  8. `browser_logs`: Retrieves recent console and runtime logs from the page.
  9. `browser_status`: Reports connection state, attached tabs, and next-action guidance.
  10. `browser_disconnect`: Detaches from the active browser session.
- **Security & Redaction**: Rejects file URLs and sensitive-origin navigation. Tokens and bearer secrets in URLs or snapshots are redacted.
- **Diagnostics Enrichment**: Repeat same-tab `browser_snapshot` (`a11y`) calls on the same URL include an incremental `delta` diff alongside `nodes`. Baselines are kept per MCP client (a digest of its bearer token) and tab, and are cleared when the browser connection changes (disconnect, connect, revoked pairing, shutdown, dropped extension socket); `browser_logs` includes a structured `summary` (console level counts or network status classes). Direct CLI commands (`call`, `tabs`, `snapshot [--compact]`, `logs`) talk to the daemon over loopback HTTP.

## Workflow
1. **Initialize**: Client sends JSON-RPC `initialize` request detailing protocol version and capabilities.
2. **Tool Discovery**: Client requests `tools/list`, the daemon returns schemas for the ten direct tools. The two optional Code Mode tools appear only when Code Mode is available and enabled.
3. **Execution**: Client issues `tools/call` with tool name and arguments.
4. **Validation**: Arguments are validated strictly against schemas; unknown properties or malformed types return JSON-RPC error `-32602`.
5. **Execution & Response**: Request is routed to `browser-runtime` driver; output is formatted into standard MCP text/image content items.

## Code map
- `src/daemon/mcp-http.ts` — HTTP POST `/mcp` transport handler, bearer authentication check, body length limit, and error mapping.
- `src/mcp/handlers.ts` — High-level tool dispatch router and execution coordinator.
- `src/mcp/tools.ts` — Canonical list of 10 browser tools with human-readable descriptions.
- `src/mcp/schemas.ts` — JSON Schema definitions matching root Aevra tools parity.
- `src/mcp/operations.ts` — Low-level browser operation execution via runtime drivers.
- `src/mcp/jsonrpc.ts` — JSON-RPC 2.0 message parsing, serialization, and error code constants.
- `src/mcp/validate.ts` — Argument schema validation and payload sanity checking.

## Interfaces and data
- **JSON-RPC Methods**:
  - `initialize`, `notifications/initialized`, `ping`
  - `tools/list`, `tools/call`
- **Error Codes**:
  - `-32700`: Parse error (invalid JSON).
  - `-32600`: Invalid Request (missing standard fields).
  - `-32601`: Method not found.
  - `-32602`: Invalid params (schema validation failure).
  - `-32000`: Internal browser daemon error.

## Verification
- `test/tools-parity.contract.test.ts` validates tool name, schema property, and required fields parity with vendor schemas.
- `test/handlers.unit.test.ts` verifies argument parsing, missing parameter detection, and execution error reporting.
- `test/mcp-http.security.test.ts` verifies bearer token authorization, origin rejection, and payload size bounds.

## Related documentation
- [Browser Daemon and Process Lifecycle](daemon-and-lifecycle.md)
- [AI Agent Discovery and Integrations](../features/agent-integration.md)
- [Browser Extension Pairing and Transport](../features/extension-pairing.md)

## Known limitations and open questions
- Coordinate-based clicks attach Chrome Debugger temporarily in extension mode when accessibility targets are unavailable.

<!-- BEGIN MANUAL NOTES -->
<!-- END MANUAL NOTES -->

## Optional local Code Mode

Disabled by default. At daemon startup, a verified platform-specific
`code-mode-bin/<platform>-<arch>/aevra-code-mode[.exe]` and
`manifest.json` with protocol 1 and matching SHA-256 are required. The
trusted package, not the adjacent integrity manifest, establishes provenance.
No environment or MCP parameter can supply a runner path. See [the setup
guide](https://github.com/the-long-ride/aevra-browser-use#optional-local-code-mode) for offline staging.
A missing or invalid helper leaves all ten direct tools unchanged.
The release matrix builds the artifact directly from an immutable Core
revision in `scripts/code-mode-core-pin.json`. This revision is separate from
Browser's npm version and the shared extension snapshot. Browser 1.2.0 builds the
runner from the reviewed Core revision with Rust 1.97.1 and Wasmtime/WASI 50.0.4;
the v1 runner protocol, permissions, and shared browser snapshot do not change.
Platform jobs must pass
an installed-package smoke. Release assembly rebuilds the npm tarball
with the same three platform artifacts, verifies hashes and the Core revision
and publishes that tested tarball only through the tagged release workflow.

- `code_mode_search({query})`: bounded, case-insensitive name filter over
  three static signatures, no tab or grant discovery.
- `code_mode({code})`: an async JavaScript body in the isolated v1 runner.
  A fresh process gets no inherited environment or shell. Only strict, ordered
  JSON-line messages can call `tools.server_info({})`, `tools.capabilities({})`
  or `tools.read_tab({tabId: string})`. No arbitrary tool router or evaluation
  in Node or Chromium. A separate compatibility input, `script`, validates the
  previous fixed grammar and target set before entering the same sandbox.
- The normal response is `{result}`, with an untrusted marker and notice when
  a page contributed. The legacy response preserves its earlier shape. The
  daemon sends no intermediate reads, logs, source or guest exception text.
  Returning an explicit page value can still expose that approved page text.
- Limits: one active run per daemon, 4,096 UTF-8 source bytes, 8 KiB JSON
  result, eight RPCs, three reads, 2,000 visible characters per read, five
  seconds overall and at most 1,500 ms per extension RPC.
- The authenticated settings UI grants at most eight ordinary HTTPS documents
  for up to 15 minutes. The UI displays a credential fingerprint and uses
  an opaque attachment token. Clicking an approval pins the current document
  without text access. A single-use 60-second challenge verifies that same
  document and attachment after owner confirmation. Each grant binds the connecting MCP bearer, paired peer,
  attachment generation, tab, URL and Chromium document ID. Approvals needed
  by a run must exist when it starts. The host checks request authorization,
  policy, grant identity and expiry while calling and at final disclosure.
  Disconnect aborts the worker, and the slot remains occupied until exit.
  The extension checks the pinned top-level document again with
  `code_mode_verify`, without reading more text or extending the grant.
  A failed read, navigation, revoked or replaced grant, expired session,
  attachment change or disabled feature invalidates the run. No fallback.
- Transport, policy, protocol and packaging fixtures are in
  `test/code-mode*.test.ts` and `scripts/release-workflows.test.mjs`; the conditional branch-and-summary smoke test
  requires a staged real native runner. The extension peer in tests is
  synthetic; this is not a live browser or real-page test.
