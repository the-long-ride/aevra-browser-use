# Aevra Browser Agent Guide

- Architecture & specs: `README.md`, `docs/specs/INDEX.md`, `llm.txt`
- Coding standards (judgement calls): `CODING_STANDARDS.md`
- Single source for Firefox packaging: `src/extension/firefox.ts` is imported by `scripts/build-extension.mjs` (never duplicate patch rules).
- MCP parity lock: `test/tools-parity.contract.test.ts` pins `browser_*` schemas against `vendor/aevra`; keep CLI-only options like `snapshot --compact` out of unapproved MCP schemas.
- Verification commands:
  - `npm run format:check && npm run lint && npm run typecheck && npm run coverage && npm run build && npm run test:package`
  - `node --test scripts/release-workflows.test.mjs && npm run build:extension`
