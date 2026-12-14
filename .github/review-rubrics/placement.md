# Placement & Imports

Judge where new files and helpers live. Uses `request_changes`.

- Place shared logic in canonical `server/lib/` or `scripts/lib/` modules, tests in `tests/test_*.mjs`, and governance/CI files in `.github/`.
- Flag unused imports, circular dependencies, or helpers buried in monolithic entrypoints when a dedicated module exists.
