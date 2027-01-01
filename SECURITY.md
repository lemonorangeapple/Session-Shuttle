# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `0.2.x` | Yes |
| `< 0.2.0` | No |

## Threat Model & Cryptographic Design

Session Shuttle is designed so that **plaintext session data never leaves a trusted device**:

- **Device Identity**: Each device generates an **X25519** keypair (key agreement) and an **Ed25519** keypair (signing), stored in `~/.shuttle/identity.json` with mode `0600`.
- **Public-Key Encryption (Forward Secrecy)**:
  - Ephemeral X25519 keypair + recipient X25519 public key → ECDH
  - `HKDF-SHA256` (`salt`: 16 bytes random, `info`: `"session-shuttle-v1"`) → 256-bit key
  - `AES-256-GCM` (`iv`: 12 bytes random, authenticated tag)
- **Passphrase Encryption**:
  - `scrypt` (`N=32768`, `r=8`, `p=1`, `maxmem=128MB`, `salt`: 16 bytes random) → 256-bit key
  - `AES-256-GCM`
- **Authenticity & Integrity**:
  - Canonical JSON payloads are signed with the sender's **Ed25519** key and verified **prior to decryption**.
  - Trusted senders are matched against `~/.shuttle/contacts.json`; unknown senders produce an explicit warning.
  - Inner bundles carry a canonical `SHA-256` checksum verified after decryption/decompression.
- **Transport Hardening**:
  - LAN HTTP transfers (`shuttle_serve`) use a random 128-bit token, expire after TTL, and self-destruct after the first `GET`.
  - The relay server (`src/relay.mjs`) enforces `shuttle_encrypted === 1`, rejects plaintext with HTTP `400`, stores ciphertexts in memory only, and deletes each entry on first retrieval.

## Privacy Invariants

- Private keys and passphrases are **never** written to bundles, history logs (`~/.shuttle/history.jsonl`), stdout, or MCP tool responses.
- Git diffs are only applied to a target repository when **both** `apply: true` and `apply_diff: true` are explicitly specified.
- All external commands use `execFileSync` argument arrays to prevent command injection.

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public issue with exploit details.

Instead, report it privately via GitHub Security Advisories:
`https://github.com/lemonorangeapple/Session-Shuttle/security/advisories/new`

Please include:
- A clear description of the vulnerability and potential impact.
- Minimal reproduction steps (preferably a snippet against `session-shuttle/src/`).
- Your Node.js version and operating system.

We aim to acknowledge reports within 72 hours and provide a remediation plan once verified.
