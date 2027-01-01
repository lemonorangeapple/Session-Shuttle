# Contributing to Session Shuttle

Thank you for your interest in contributing to **Session Shuttle**! We welcome bug reports, documentation improvements, new agent adapters, and pull requests.

## Hard Constraints

Before proposing changes, please keep these core principles in mind:

1. **Zero Runtime Dependencies**: Only Node.js built-in modules (`node:*`) are allowed. Do not add entries to `dependencies` in `session-shuttle/package.json`.
2. **No Plaintext Leaving the Device**: Relays and encrypted disk bundles must remain ciphertext-only. Never log or return private keys, passphrases, or raw credentials.
3. **Backward Compatibility**: Only add fields to `shuttle_bundle` v1 or `shuttle_encrypted` v1. Breaking changes require bumping the version field while preserving legacy read support.
4. **Safe Process Execution**: Always invoke external commands with `execFileSync` argument arrays — never interpolate shell strings (Windows path safety).
5. **Graceful Errors**: MCP tool errors must return `{ isError: true, content: [{ type: 'text', text: '<human-readable message>' }] }` without exposing stack traces.

## Local Development

```bash
git clone https://github.com/lemonorangeapple/Session-Shuttle.git
cd Session-Shuttle/session-shuttle

# Run the full end-to-end smoke suite
node test/smoke.mjs
```

No `npm install` is required. Node.js >= 18 is supported; Node.js >= 22 is recommended to exercise the `node:sqlite` OpenCode child-session tests.

## Code Style

- ESM (`.mjs`), 2-space indentation, UTF-8, LF line endings (see [`.editorconfig`](./.editorconfig)).
- Keep modules focused:
  - `src/server.mjs` — MCP stdio JSON-RPC 2.0 layer
  - `src/core.mjs` — Packing, transport, git checks, path map, agent adapters, history
  - `src/crypto.mjs` — Identity, contacts, fingerprints, signing, encryption, compression
  - `src/qr.mjs` — Zero-dependency QR encoder
  - `src/relay.mjs` — Single-file zero-knowledge relay server

## Adding a New Agent Adapter

1. Document the agent's local session storage path and native import/resume command (if any).
2. Add the identifier to `SUPPORTED_AGENTS` in `session-shuttle/src/core.mjs`.
3. Add listing/export discovery in `listSessions` and `resolveSessionSource`.
4. Add native import handling in `performTargetImport` — always falling back to normalized Markdown when native import is unavailable.
5. Add automated test coverage in `session-shuttle/test/smoke.mjs` and update the compatibility table in `README.md`.

## Pull Requests

1. Fork the repository and create a feature branch.
2. Add or update tests in `session-shuttle/test/smoke.mjs` (including negative cases for crypto/network changes).
3. Ensure `node test/smoke.mjs` exits `0` and prints `SMOKE PASS`.
4. Fill out the PR template and open a pull request.
