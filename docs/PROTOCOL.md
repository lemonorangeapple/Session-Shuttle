# Protocol Specification

This document defines the wire formats for **Session Shuttle** bundles, encrypted envelopes, signatures, compression containers, and the relay HTTP API.

## Compatibility Policy

- Additive fields are allowed within a schema version.
- Breaking changes must increment `shuttle_bundle` or `shuttle_encrypted` while keeping readers compatible with prior versions.

## 1. Bundle Format (`shuttle_bundle: 1`)

```jsonc
{
  "shuttle_bundle": 1,
  "created_at": "2027-01-01T00:00:00.000Z",
  "source_agent": "opencode",          // opencode | claude-code | codex | dsh | antigravity | gemini-cli | qwen-code | generic
  "session_id": "ses_abc123",          // string | null
  "source": "opencode session export", // export command or source file path
  "project_dir": "C:\\Users\\dev\\app",// string | null
  "note": "Check failing test",        // string | null
  "git": {
    "head": "8b0c433...",
    "branch": "master",
    "remote": "https://github.com/...",
    "dirty": true,
    "status": " M src/app.js",
    "diff": "diff --git ..."           // truncated at 2 MB
  },
  "raw_format": "json",                // json | jsonl
  "raw": "{...}",                      // full raw session string
  "transcript_markdown": "### user\n\n...",
  "children": [                        // optional (OpenCode sub-agent sessions)
    { "session_id": "ses_child_1", "raw": "{...}" }
  ],
  "sha256": "<hex>"                    // SHA-256 of canonicalJson(bundle without sha256/sender_public_key/signature)
}
```

Unencrypted bundles over 1 MB are wrapped in a compression container:

```jsonc
{
  "shuttle_compressed": 1,
  "compression": "gzip",
  "data": "<base64 gzip payload>",
  "sender_public_key": "<base64 Ed25519 SPKI DER>",
  "signature": "<base64 Ed25519 signature>"
}
```

## 2. Encrypted Envelope (`shuttle_encrypted: 1`)

When encrypted, the bundle JSON (optionally gzip-compressed if > 1 MB) is placed inside an AES-256-GCM envelope.

### Public-Key Mode (`mode: "x25519"`)

```jsonc
{
  "shuttle_encrypted": 1,
  "mode": "x25519",
  "ephemeral_public_key": "<base64 X25519 SPKI DER>",
  "salt": "<base64 16 bytes>",
  "iv": "<base64 12 bytes>",
  "tag": "<base64 16 bytes GCM auth tag>",
  "ciphertext": "<base64>",
  "compression": "gzip",               // omitted if uncompressed
  "sender_public_key": "<base64 Ed25519 SPKI DER>",
  "signature": "<base64 Ed25519 signature>"
}
```

Key derivation:
```text
shared = ECDH(ephemeral_private_x25519, recipient_public_x25519)
key    = HKDF-SHA256(shared, salt, info="session-shuttle-v1", length=32)
```

### Passphrase Mode (`mode: "passphrase"`)

Identical to public-key mode except `ephemeral_public_key` is omitted and key derivation uses:

```text
key = scrypt(passphrase, salt, length=32, N=32768, r=8, p=1, maxmem=128MB)
```

## 3. Canonical JSON & Signing

Object keys are recursively sorted lexicographically and serialized without whitespace (`canonicalJson`).

- **Encrypted envelope**: Ed25519 signs `canonicalJson(envelope without sender_public_key and signature)`.
- **Compressed plaintext container**: Ed25519 signs `canonicalJson(container without sender_public_key and signature)`.
- **Plaintext bundle**: Ed25519 signs the UTF-8 bytes of `bundle.sha256`.

Public key fingerprints are the first 8 bytes of `SHA-256(SPKI_DER)` formatted as uppercase 4-char colon-separated hex groups (e.g. `ABCD:EF01:2345:6789`).

## 4. Relay HTTP API (`src/relay.mjs`)

### `GET /health`
Returns `200 OK`:
```json
{ "ok": true, "pending": 0 }
```

### `POST /relay` (alias: `POST /`)
Optional query parameter: `?ttl_minutes=<number>`.
Request body must be valid JSON with `"shuttle_encrypted": 1`. Plaintext is rejected with `400 Bad Request`; payloads exceeding `maxBytes` (default 10 MB) are rejected with `413 Payload Too Large`.

Returns `201 Created`:
```json
{ "code": "7K9M2P4X", "expires_at": "2027-01-01T00:30:00.000Z" }
```

### `GET /relay/:code` (alias: `GET /:code`)
Case-insensitive lookup using an 8-character ambiguity-free alphabet (`23456789ABCDEFGHJKLMNPQRSTUVWXYZ`).
- If valid and unexpired: deletes the entry immediately and returns `200 OK` with raw ciphertext JSON and `Cache-Control: no-store`.
- Otherwise: returns `404 Not Found`.

## 5. Pairing Code Protocol (`shuttle_pair`)

To eliminate manual fingerprint comparison and copying two base64 SPKI keys, Session Shuttle provides two automatic pairing modes:

### 5.1 Offline Pairing Code (`SS1-...`)

```text
payload  = version(1B=0x01) || x25519_raw(32B) || ed25519_raw(32B) || name_len(1B) || name_utf8(<=64B)
checksum = SHA-256(payload)[0..3]  (4 bytes, constant-time verified)
code     = "SS1-" + base64url(payload || checksum)
```

`accept` verifies the checksum, reconstructs the fixed 12-byte ASN.1 SPKI DER headers for X25519 (`302a300506032b656e032100`) and Ed25519 (`302a300506032b6570032100`), validates both keys, adds the contact, and returns a reciprocal `reply_code`.

### 5.2 One-Time LAN Mutual Pairing (`POST /pair`)

1. Host generates a random 8-character code (`XXXX-XXXX` from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`) and opens a single-use HTTP listener advertising `shuttle://pair?url=<url>&code=<code>` (with ASCII/SVG QR code).
2. Joiner derives a 256-bit key via `scrypt("pair-v1:" + normalize(code), salt, N=32768, r=8, p=1, maxmem=128MB)` and sends its `{ name, public_key, sign_public_key }` encrypted with `AES-256-GCM` (`{ salt, iv, tag, ciphertext }`).
3. Host decrypts and saves the joiner (closing immediately after 3 failed attempts to block brute force), replies with its own identity encrypted under the same pairing code with a fresh salt/IV, and shuts down the listener.

## 6. Whole-Project Sidecar Archive (`SHP1` Binary Stream & `/blob` Relay)

To transfer an entire workspace without bloating the lightweight `shuttle_bundle` JSON or loading large archives into memory, Session Shuttle writes a companion encrypted binary file (`<base>.project.shuttle.bin`) alongside `<base>.shuttle.json` and records a `workspace` metadata object inside the bundle.

### 6.1 `SHP1` Envelope Layout

```text
[4B magic "SHP1"] [4B uint32BE headerLen] [headerLen B JSON header] [AES-256-GCM ciphertext stream] [16B auth tag]
```

JSON header fields:
```jsonc
{
  "shuttle_blob": 1,
  "mode": "x25519",                  // "x25519" | "passphrase" | "none" (none rejected by relay)
  "workspace_mode": "archive",       // "archive" | "git-bundle"
  "plain_sha256": "<hex>",
  "plain_size": 4215800,
  "ephemeral_public_key": "...",     // x25519 only
  "salt": "...",
  "iv": "...",
  "sender_public_key": "...",
  "signature": "..."                 // Ed25519 over canonicalJson(header without sender_public_key/signature)
}
```

### 6.2 Workspace Modes & Safety Rules

- **`archive`**: Pure-JS POSIX USTAR + GNU LongName (`L`) `.tar.gz` stream. Excludes build artifacts/dependencies (`node_modules`, `.venv`, `dist`, `target`, etc.), respects root `.gitignore`, skips symlinks, preserves `.git/` by default (`include_git: true`), and blocks secret files (`.env`, `.env.*` except `.env.example`/`.sample`/`.template`, `*.pem`, `*.key`, `id_rsa`, `identity*.json`, `contacts.json`) unless `include_secrets: true` **and** encryption is enabled.
- **`git-bundle`**: Wraps `manifest.json`, `repo.bundle` (`git bundle create --all`), optional `working.patch` (`git diff --binary HEAD`), and optional `untracked.tar.gz` (filtered by the same rules).
- **Safe Extraction**: Rejects absolute paths, Windows drive letters, `..` traversal, symlinks/hardlinks, and non-empty target directories unless `overwrite: true`.

### 6.3 LAN Dual-Stream & Relay `/blob` API

- **LAN (`shuttle_serve`)**: Returns `X-Shuttle-Workspace-Url` on `GET /bundle/<token>` pointing to the single-use `GET /workspace/<wsToken>` stream so `shuttle_receive` downloads both from a single QR URL.
- **Relay (`src/relay.mjs`)**:
  - CLI options: `--store-dir <dir>`, `--blob-max-bytes <bytes>` (default 200 MB), `--max-total-bytes <bytes>` (default 2 GB).
  - `POST /blob` (optional `?ttl_minutes=`): Streams directly to disk, checks `SHP1` magic + `shuttle_blob === 1` + `mode` in `["x25519", "passphrase"]` (HTTP `400` on plaintext, `413` over single-blob limit, `507` over total quota), returns `201 { code, size_bytes, expires_at }`.
  - `GET /blob/:code`: Streams ciphertext with `Cache-Control: no-store` and unlinks the file immediately after pickup (`404` if missing/expired).


