# Aevra Browser Coding Standards

Automated checks (`prettier --check .`, `scripts/loc-lint.mjs`, `scripts/lint-unused.mjs`, `npm run typecheck` including `test/**/*.ts`, `c8` 85% coverage, and `npm run test:package`) enforce style, LOC limits, unused exports/files, and strict typing.

Reserve human/review judgement for:

- **Single source of truth**: keep Chrome/Firefox extension packaging, `BrowserFlavor` targets, and CLI tool invocation shared rather than duplicated between `src/` and `scripts/`.
- **Client/tab state isolation**: key cached diagnostics/snapshot deltas by resolved tab ID with bounded eviction and explicit disconnect cleanup.
- **Schema parity & specs**: keep `docs/specs/` and `README.md` current when adding CLI flags or extension install limits, and never break `test/tools-parity.contract.test.ts`.
