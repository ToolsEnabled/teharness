# Reuse & Duplication

Pull requests must not duplicate existing helpers in `server/lib/`, `tui/lib/`, or `scripts/`. May `block` on direct duplication.

- Grep `server/lib/`, `tui/`, and `scripts/` before introducing any utility (path normalization, subprocess spawning, atomic JSON writes, request guards, secret redaction).
- Flag copy-pasted 8+ line blocks within the diff; require factoring into a single shared helper.
- Flag compatibility aliases and thin wrappers around existing functions.
