# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2027-01-01

### Added
- **Stage A — Trust Layer**
  - `shuttle_contacts` MCP tool (`add` / `list` / `remove`) persisted in `~/.shuttle/contacts.json`.
  - `encrypt_to_contact` parameter on `shuttle_pack`.
  - SHA-256 8-byte grouped public key fingerprints on `shuttle_identity`.
  - Ed25519 signing and pre-decryption verification with trusted contact detection and unknown-sender warnings.
  - Key rotation (`shuttle_identity { rotate: true }`) backing up previous identity as `identity.<timestamp>.json`.
- **Stage B — Seamless UX**
  - Zero-dependency ISO/IEC 18004 QR code encoder (`src/qr.mjs`) returning Unicode ASCII and SVG data URLs from `shuttle_serve`.
  - Cross-platform `path_map` rewriting (literal, JSON-escaped double backslash, and POSIX forward slash) via `~/.shuttle/config.json`.
  - Git consistency check (`ok` / `behind` / `ahead` / `diverged` / `dirty`) with opt-in `apply_diff` (defaults to `false`).
  - OpenCode SQLite sub-agent session tree export via dynamic `node:sqlite` probing with graceful fallback.
  - Automatic `gzip` compression for bundles over 1 MB and optional `summarize_old` tool output truncation.
- **Stage C — Cross-Network**
  - Single-file zero-knowledge relay server (`src/relay.mjs`) enforcing `shuttle_encrypted === 1` with 8-char one-time pickup codes and TTL expiration.
  - `shuttle_send_relay`, `shuttle_fetch_relay`, and offline queue management via `shuttle_outbox` (`list` / `retry` / `remove`).
- **Stage D — Multi-Agent Adapters**
  - Native JSONL write-back for `claude-code` (`claude --resume`) and `codex` (`codex resume`).
  - `dsh` adapter supporting `DSH_SHUTTLE_CLI` with Markdown fallback.
  - Normalization adapters for `antigravity`, `gemini-cli`, and `qwen-code`.
- **Stage E — History & Documentation**
  - `~/.shuttle/history.jsonl` metadata logging and `shuttle_history` query tool.
  - Open-source governance, CI matrix, architecture/protocol/trigger docs, and comprehensive `test/smoke.mjs`.

## [0.1.0] - 2027-01-01

### Added
- Hand-written zero-dependency MCP stdio JSON-RPC 2.0 server (`src/server.mjs`).
- Baseline Bundle v1 format with canonical SHA-256 checksums.
- X25519 + HKDF-SHA256 + AES-256-GCM and `scrypt` passphrase E2E encryption (`src/crypto.mjs`).
- One-time LAN HTTP transfer server with 128-bit tokens.
