# Security, Hygiene & FSL-1.1-MIT Boundary

Hard fail-closed security and public-repository boundary check. May `block`.

- Zero external runtime dependencies in `package.json`.
- Zero `shell: true` subprocess spawns in shipped code (`bin/`, `server/`, `tui/`, `scripts/`, `desktop/`).
- Zero secrets, tokens, private keys, personal emails/paths, private hostnames/IPs, binary blobs, or `.pyc` artifacts.
- Strict public boundary: zero closed server-side orchestration internals, model weights, or private enterprise tiers; Hero-locked regions in `tui/` unchanged (`scripts/hero-lock.mjs --check`); GitHub Actions pinned to 40-char commit SHAs with `contents: read` and zero `pull_request_target`.
