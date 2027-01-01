# Architecture

Session Shuttle is structured as a minimal, zero-dependency, five-module Node.js (ESM) package under `session-shuttle/src/`.

## Module Boundaries

| Module | Responsibility | External I/O |
|---|---|---|
| `src/server.mjs` | Hand-written JSON-RPC 2.0 MCP stdio server exposing 12 tools. Converts all thrown errors into `{ isError: true, content: [...] }` without stack traces. | `stdin` / `stdout` only |
| `src/core.mjs` | Orchestration layer: agent discovery/export/import, Markdown normalization, `path_map`, git consistency checks, OpenCode SQLite child-session probing, one-time LAN HTTP serving, relay client, offline queue, and history log. | Local filesystem, `git`, `opencode`, `node:sqlite`, HTTP |
| `src/crypto.mjs` | Identity management (X25519 + Ed25519), fingerprints, contact store, canonical JSON, SHA-256 checksums, `gzip` compression, Ed25519 signing/verification, AES-256-GCM encryption/decryption. | `~/.shuttle/identity.json`, `~/.shuttle/contacts.json` |
| `src/qr.mjs` | Self-contained ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L, Versions 1–10) with Unicode half-block ASCII and SVG data URL renderers. | Pure (no I/O) |
| `src/relay.mjs` | Single-file, self-hostable zero-knowledge relay HTTP server. Enforces `shuttle_encrypted === 1`, stores ciphertext in memory only, deletes on first `GET`. | HTTP server only |

## End-to-End Handoff Flow

```mermaid
sequenceDiagram
  autonumber
  participant DA as Desktop Agent
  participant DM as Desktop Shuttle MCP
  participant TR as LAN HTTP / Relay
  participant MM as Mobile Shuttle MCP
  participant MA as Mobile Agent (dsh-Go)

  DA->>DM: shuttle_pack(agent, project_dir, encrypt_to_contact)
  DM->>DM: Export raw + git info + normalize Markdown
  DM->>DM: Compute canonical SHA-256, gzip if >1MB
  DM->>DM: ECDH(ephemeral X25519, recipient pubkey) -> HKDF -> AES-256-GCM
  DM->>DM: Sign envelope with sender Ed25519 key
  DM-->>DA: Encrypted bundle path in ~/.shuttle/outbox/

  alt LAN Transfer
    DA->>DM: shuttle_serve(bundle_path)
    DM-->>DA: One-time URL + ASCII/SVG QR code
    MA->>MM: shuttle_receive(url, target_agent)
    MM->>TR: GET /bundle/<128-bit-token>
    TR-->>MM: Ciphertext envelope (server closes immediately)
  else Cross-Network Relay
    DA->>DM: shuttle_send_relay(bundle_path, relay_url)
    DM->>TR: POST /relay (ciphertext only)
    TR-->>DM: 8-char one-time pickup code
    MA->>MM: shuttle_fetch_relay(code, relay_url, target_agent)
    MM->>TR: GET /relay/<code>
    TR-->>MM: Ciphertext envelope (entry deleted immediately)
  end

  MM->>MM: Verify Ed25519 signature (check contacts.json)
  MM->>MM: Decrypt in memory, gunzip if needed, verify SHA-256
  MM->>MM: Apply path_map & check git HEAD consistency
  MM->>MM: Native import (or fallback to transcript_markdown)
  MM-->>MA: Resumed session / normalized context
```

## Two-Layer Agent Adapter Design

Every agent adapter separates the **native wire format** from the **normalized middle layer**:

1. **Native layer (`raw` + `raw_format`)**: Preserves the original JSON or JSONL verbatim so same-agent handoffs (`opencode -> opencode`, `claude-code -> claude-code`, `codex -> codex`) can import natively and resume via CLI.
2. **Normalized layer (`transcript_markdown`)**: Parses OpenCode `messages[].parts[]`, JSON `messages[]`, and JSONL `message.content` into uniform `### <role>` Markdown blocks. Whenever a cross-agent handoff occurs or a native importer is unavailable, the receiving agent seamlessly resumes from `transcript_markdown`.

## OpenCode SQLite Probing & Graceful Fallback

When packing an `opencode` session, `exportOpenCodeChildren` dynamically runs `await import('node:sqlite')` so the server still starts cleanly on Node 18/20. On Node 22+:

1. Opens the DB read-only (`OPENCODE_DB_PATH`, `opencode debug paths db`, or default path).
2. Probes `sqlite_master` for `session_v2` / `session` / `sessions` and inspects columns via `PRAGMA table_info`.
3. Performs BFS over `parent_id` / `parentID` to collect all descendant sessions.
4. Exports each child via `opencode session export <id>` or reconstructs `{ info, messages }` JSON directly from SQLite.
5. On any error or unknown schema, returns `children: []` plus a human-readable `children_note` so the main session handoff never fails.

## Stateless Offline Queue

Because MCP server processes live only as long as the host agent, Session Shuttle avoids background daemons. If `shuttle_send_relay` cannot reach the relay, it appends `{ id, bundle_path, relay_url, status: "pending", attempts }` to `~/.shuttle/outbox/queue.json`. Users or agents can inspect, retry, or remove entries via `shuttle_outbox`.
