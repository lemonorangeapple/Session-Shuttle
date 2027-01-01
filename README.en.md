<div align="center">

<img src="./docs/assets/banner.svg" alt="Session Shuttle Banner" width="100%" />

<p align="center">
  <a href="https://github.com/lemonorangeapple/Session-Shuttle/actions/workflows/ci.yml"><img src="https://github.com/lemonorangeapple/Session-Shuttle/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D%2018-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/dependencies-0-34d399" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/MCP-2024--11--05-38bdf8" alt="MCP Protocol" />
  <img src="https://img.shields.io/badge/E2EE-X25519%20%2B%20AES--256--GCM%20%2B%20Ed25519-818cf8" alt="E2EE" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> | <strong>English</strong>
</p>

<p align="center">
  <strong>Hand off your live AI coding agent session from desktop to mobile — and back — with zero dependencies and end-to-end encryption.</strong><br/>
  Not remote desktop. Not a tethered terminal. Power off your PC and keep working.
</p>

<p align="center">
  <a href="#let-your-agent-install-it">Agent Auto-Install</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#mcp-tools-reference">Tools</a> ·
  <a href="#security--trust">Security</a> ·
  <a href="./docs/PROTOCOL.md">Protocol</a> ·
  <a href="./docs/ARCHITECTURE.md">Deep Dive</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

</div>

---

## Why Session Shuttle?

Every AI coding agent has a different plugin API, session format, and local database — yet **OpenCode, Claude Code, Codex, and DeepSeek Harness (DSH / dsh-Go)** all speak **MCP**.

**Session Shuttle** is a single, local-first, zero-dependency MCP server that packs your active session state into a signed, end-to-end encrypted bundle and hands it off to another device over **LAN QR code** or a **zero-knowledge relay server**. Project source code stays in Git — only the conversation, metadata, and optional uncommitted diff move inside the encrypted envelope.

## Architecture

```mermaid
flowchart LR
  subgraph Desktop["Desktop (Windows / macOS / Linux)"]
    DA["Agent<br/>OpenCode · Claude Code · Codex"]
    SM["Session Shuttle MCP<br/>src/server.mjs"]
    CR["Crypto & Sign<br/>X25519 · AES-256-GCM · Ed25519"]
    DA <--> SM
    SM --> CR
  end

  subgraph Transport["Encrypted Transport (Ciphertext Only)"]
    QR["One-Time LAN HTTP + QR<br/>128-bit token · TTL"]
    RL["Self-Hosted Relay<br/>src/relay.mjs · 8-char code"]
  end

  subgraph Mobile["Mobile / Secondary Device"]
    MM["Session Shuttle MCP<br/>Verify · Decrypt · Path Map"]
    MA["Agent<br/>dsh-Go · Claude Code · Codex · OpenCode"]
    MM <--> MA
  end

  CR --> QR --> MM
  CR --> RL --> MM
```

## Key Features

| Capability | Description |
|---|---|
| **Zero Runtime Dependencies** | Built strictly on Node.js built-ins (`node:crypto`, `node:http`, `node:zlib`, `node:sqlite`). No `npm install` required. |
| **End-to-End Encryption & Signing** | Ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM (or `scrypt` passphrase), signed with Ed25519 and verified against `~/.shuttle/contacts.json`. |
| **LAN QR & Zero-Knowledge Relay** | Built-in ISO/IEC 18004 QR code generator (Unicode ASCII + SVG data URL) for one-time LAN transfers, plus a single-file relay server that rejects plaintext. |
| **Offline Queue (No Daemon)** | If the relay is unreachable, encrypted bundles persist in `~/.shuttle/outbox/queue.json` and retry cleanly via `shuttle_outbox`. |
| **Path Mapping** | Rewrites Windows (`C:\...`), JSON-escaped (`C:\\...`), and POSIX (`C:/...`) paths on unpack using `~/.shuttle/config.json`. |
| **Git Consistency Check** | Detects `ok`, `behind`, `ahead`, `diverged`, and `dirty` states. Never modifies code automatically unless both `apply` and `apply_diff` are `true`. |
| **OpenCode Sub-Agent Tree** | Probes OpenCode's SQLite DB (`node:sqlite`) to recursively pack child sessions, with graceful fallback if the schema changes. |
| **Transparent Compression** | Automatically gzips payloads over 1 MB before encrypting; optional `summarize_old` trims long tool outputs in earlier turns. |
| **Cross-Agent Normalization** | Native resume/import where supported, with a unified `### role` Markdown transcript fallback so handoffs never break. |

## Let Your Agent Install It

Copy and paste the prompt below into your current AI coding agent (OpenCode / Claude Code / Codex / DSH / dsh-Go) to install, verify, and register Session Shuttle automatically:

```text
Please install and configure Session Shuttle MCP for me (repo: https://github.com/lemonorangeapple/Session-Shuttle):

1. Check Node.js version (requires >= 18; >= 22 recommended for OpenCode SQLite child-session trees). If missing, stop and let me know.
2. Clone the repository to a persistent directory (e.g. ~/Session-Shuttle), or run git pull if it already exists.
3. Inside <clone-dir>/session-shuttle, run `node test/smoke.mjs` and confirm it outputs `SMOKE PASS` (zero runtime dependencies — do NOT run `npm install`).
4. Register `<clone-dir>/session-shuttle/src/server.mjs` (using its absolute path) as a local stdio MCP server named `session-shuttle` for your agent, preserving all existing MCP entries:
   - OpenCode: add `mcp.session-shuttle` in `~/.config/opencode/opencode.json` (`type: "local"`, `command: ["node", "<abs-path>"]`)
   - Claude Code: run `claude mcp add session-shuttle -- node <abs-path>`
   - Codex: add `[mcp_servers.session-shuttle]` in `~/.codex/config.toml` (`command = "node"`, `args = ["<abs-path>"]`)
   - DSH / dsh-Go: add `{ "command": "node", "args": ["<abs-path>"] }` to the MCP config (ask for `env.DSH_SHUTTLE_CLI` if `dsh-shuttle` is installed)
5. Never read, print, or share private keys from `~/.shuttle/identity.json`.
6. When done, tell me which config file was updated and remind me to reload MCP. No manual fingerprint check is needed — when I want to link another device, just use `shuttle_pair` with a pairing code.
```

## Quick Start

### 1. Run the Smoke Suite

```bash
git clone https://github.com/lemonorangeapple/Session-Shuttle.git
cd Session-Shuttle/session-shuttle
node test/smoke.mjs
# Output: SMOKE PASS
```

### 2. Connect Your Agent

<details open>
<summary><b>OpenCode</b> (<code>~/.config/opencode/opencode.json</code>)</summary>

```json
{
  "mcp": {
    "session-shuttle": {
      "type": "local",
      "command": ["node", "/path/to/Session-Shuttle/session-shuttle/src/server.mjs"]
    }
  }
}
```
</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add session-shuttle -- node /path/to/Session-Shuttle/session-shuttle/src/server.mjs
```
</details>

<details>
<summary><b>Codex</b> (<code>~/.codex/config.toml</code>)</summary>

```toml
[mcp_servers.session-shuttle]
command = "node"
args = ["/path/to/Session-Shuttle/session-shuttle/src/server.mjs"]
```
</details>

<details>
<summary><b>DSH / dsh-Go</b></summary>

```json
{
  "command": "node",
  "args": ["/path/to/Session-Shuttle/session-shuttle/src/server.mjs"],
  "env": {
    "DSH_SHUTTLE_CLI": "/path/to/dsh-shuttle/lib/cli.js"
  }
}
```
</details>

### 3. Self-Host the Relay (Optional, Cross-Network)

```bash
node session-shuttle/src/relay.mjs --port 8787 --host 0.0.0.0 --ttl 1800 --store-dir /var/lib/shuttle-relay --blob-max-bytes 209715200
```

## MCP Tools Reference

| Tool | Purpose | Key Parameters |
|---|---|---|
| `shuttle_workspaces` | Group local sessions across all agents by workspace directory with git status and title previews | `agent?`, `project_dir?`, `limit?` |
| `shuttle_sync_push` | One-step workspace + matching session sync (packs `SHP1` archive/`git-bundle` + serves via LAN QR, relay, or local) | `project_dir`, `agent?`, `session_id?`, `transport?`, `include_project?`, `encrypt_to_contact?`, `relay_url?`, `passphrase?`, `note?` |
| `shuttle_sync_pull` | One-step pull, decrypt, extract workspace into `target_dir`, auto-bind `cwd`/paths, and import directly into target agent | `target_dir`, `url?`, `code?`, `workspace_code?`, `relay_url?`, `bundle_path?`, `target_agent?`, `overwrite?`, `passphrase?`, `write_handoff?` |
| `shuttle_pack` | Export, normalize, compress, sign, and encrypt a session bundle (optionally with an encrypted `SHP1` project archive or `git-bundle`) | `agent`, `session_id?`, `session_file?`, `project_dir?`, `note?`, `encrypt_to_contact?`, `encrypt_to?`, `passphrase?`, `summarize_old?`, `include_project?`, `include_git?`, `exclude?`, `include_secrets?`, `respect_gitignore?` |
| `shuttle_serve` | Start a one-time LAN HTTP server (plus companion project stream) and return ASCII/SVG QR codes | `bundle_path`, `workspace_path?`, `port?`, `ttl_minutes?` |
| `shuttle_receive` | Download from a one-time URL (auto-following the workspace stream), verify, decrypt, and import/extract | `url`, `workspace_url?`, `target_agent?`, `project_dir?`, `extract_dir?`, `overwrite?`, `apply?`, `apply_diff?`, `passphrase?`, `write_handoff?` |
| `shuttle_unpack` | Unpack a local bundle and companion project blob with auto path mapping, git check, and safe extraction | `bundle_path`, `workspace_path?`, `target_agent?`, `project_dir?`, `extract_dir?`, `overwrite?`, `apply?`, `apply_diff?`, `passphrase?`, `write_handoff?` |
| `shuttle_context` | Return normalized Markdown transcript, note, git state, workspace metadata, and signature status | `bundle_path`, `passphrase?` |
| `shuttle_identity` | View or rotate (`rotate: true`) X25519 + Ed25519 keys and fingerprints | `rotate?` |
| `shuttle_contacts` | Manage trusted device contacts (`add` / `list` / `remove`) | `action`, `name?`, `public_key?`, `sign_public_key?` |
| `shuttle_pair` | Pair devices via code with no manual fingerprint check (`create`/`accept` offline `SS1-...`, `host`/`join` LAN mutual) | `action`, `code?`, `name?`, `url?`, `pair_code?`, `ttl_minutes?` |
| `shuttle_list` | List recent local sessions across one or all agents (with workspace, title, and message count) | `agent?`, `project_dir?`, `limit?` |
| `shuttle_send_relay` | Upload an encrypted envelope (and companion `SHP1` project stream) to a relay or queue offline | `bundle_path`, `workspace_path?`, `relay_url`, `ttl_minutes?` |
| `shuttle_fetch_relay` | Fetch an encrypted envelope (and optional project blob) using one-time pickup codes | `code`, `workspace_code?`, `relay_url`, `target_agent?`, `project_dir?`, `extract_dir?`, `overwrite?`, `apply?`, `apply_diff?`, `passphrase?`, `write_handoff?` |
| `shuttle_outbox` | List, retry, or remove queued offline relay uploads | `action?`, `id?` |
| `shuttle_history` | Inspect `~/.shuttle/history.jsonl` metadata (no secrets or plaintext) | `limit?`, `direction?`, `agent?` |

## Agent Compatibility

| Agent | Export | Import | Smoke Test | Real-Device Status |
|---|---|---|---|---|
| `opencode` | `opencode session export` (1.x fallback) + SQLite child tree | `opencode session import` (main + children) | Passing | Pending verification |
| `claude-code` | `~/.claude/projects/**/*.jsonl` | Writes JSONL + `claude --resume <id>` | Passing | Pending verification |
| `codex` | `~/.codex/sessions/**/*.jsonl` | Writes JSONL + `codex resume <id>` | Passing | Pending verification |
| `dsh` | `~/.dsh/sessions/**/*.jsonl` or `session_file` | `DSH_SHUTTLE_CLI` or Markdown fallback | Passing | Pending verification (incl. HarmonyOS) |
| `antigravity` | `~/.gemini/antigravity/brain/**` or `session_file` | Normalized Markdown fallback | Passing | Pending verification |
| `gemini-cli` | `~/.gemini/tmp/**` or `session_file` | Normalized Markdown fallback | Passing | Pending verification |
| `qwen-code` | `~/.qwen/sessions/**` or `session_file` | Normalized Markdown fallback | Passing | Pending verification |
| `generic` | `session_file` | Normalized Markdown fallback | Passing | — |

## Security & Trust

- Private keys live solely in `~/.shuttle/identity.json` (`0600`) and never appear in tool responses, logs, bundles, or history.
- Encrypted envelopes are verified with Ed25519 **before** decryption; unknown senders trigger an explicit warning, and tampered data is rejected.
- The relay server enforces `shuttle_encrypted === 1` and deletes each envelope immediately upon first `GET`.
- All external processes are invoked via `execFileSync` argument arrays (no shell string interpolation).

See [`SECURITY.md`](./SECURITY.md) for the full threat model and vulnerability reporting process.

## Documentation

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — Module design, E2EE handoff sequence diagram, normalization & fallback strategy.
- [`docs/PROTOCOL.md`](./docs/PROTOCOL.md) — Bundle v1, Encrypted Envelope v1, Ed25519 signing, and Relay HTTP API specification.
- [`docs/TRIGGERS.md`](./docs/TRIGGERS.md) — Screen-lock auto-pack recipes for Windows Task Scheduler, macOS `launchd`, and Linux `logind`.
- [`session-shuttle/README.md`](./session-shuttle/README.md) — Package-level quick reference (中文).
- [`session-shuttle/SPEC.md`](./session-shuttle/SPEC.md) — Original design specification (中文).
- [`CHANGELOG.md`](./CHANGELOG.md) — Release history.

## Roadmap

- [x] **Stage A** — Trust layer: contacts, fingerprints, Ed25519 signing, key rotation
- [x] **Stage B** — Seamless UX: built-in QR codes, `path_map`, git check + optional `apply_diff`, OpenCode SQLite child tree, gzip compression
- [x] **Stage C** — Cross-network: single-file encrypted relay, one-time pickup codes, offline queue
- [x] **Stage D (Core)** — Native adapters for Claude Code, Codex, DSH, plus Gemini CLI / Qwen Code / Antigravity normalization
- [ ] **Stage D (Verification)** — Real-device `resume` verification table with pinned agent versions
- [ ] **Stage E** — npm publish (`session-shuttle-mcp`), MCP registry listing, HarmonyOS dsh-Go verification

## Contributing & License

Contributions are welcome! Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) before opening a PR.

Licensed under the [MIT License](./LICENSE).
