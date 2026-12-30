# API & Interface Design

Judge the exported surface and HTTP/CLI/TUI contract. Uses `request_changes`.

- Keep exported surfaces minimal and coherent; do not export internal-only helpers without consumers.
- Do not hide broadly reusable utilities inside unrelated feature files — place them publicly in their canonical `server/lib/` or `scripts/lib/` home.
- Require explicit, predictable error codes/messages; forbid compatibility shims and silent partial-failure fallbacks.
