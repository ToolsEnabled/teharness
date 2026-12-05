# Contributing to TEHarness

Thank you for contributing to **TEHarness**!

## Repository Scope

This repository contains the source-available (`FSL-1.1-MIT`, converts to MIT after 2 years) local harness, including the bundled Fleet V6 runtime and TEVault (bundled ToolsEngine remains MIT):

- **CLI, Desktop Launcher & Local Server:** `bin/teharness.mjs`, `desktop/teharness-window.js`, `server/teharness-server.mjs`, `server/lib/app-launcher.mjs`
- **Crash-Safe Store & 3-Role Autonomous Doctor:** `server/lib/store.mjs`, `server/lib/doctor-engine.mjs`
- **Local TELogins, Model Catalog, Parallelism & CLI Drivers:** `server/lib/telogins-local.mjs`, `server/lib/model-catalog.mjs`, `server/lib/parallelism.mjs`, `server/lib/subscription-limits.mjs`, `server/lib/engine-drivers.mjs`, `server/lib/safety-guard.mjs`, `server/lib/worker-runner.mjs`
- **Unified Multi-Computer SSH & Guarded Git Worktrees:** `server/lib/computers.mjs`, `server/lib/connected-computers.mjs`, `server/lib/remote-shell.mjs`, `server/lib/git-worktree.mjs` (`docs/COMPUTERS.md`)
- **Checked Contract Client & Offload API Hooks:** `server/lib/fx-contract.mjs`, `server/lib/api-client.mjs` (opt-in hooks for `https://toolsenabled.ai/api/v1/teci` and optional local endpoints)
- **TEHarness GUI:** `web/` including `web/collective-field.js` and `web/state-stream.js` (Collective Dark `#050506` & Light `#fbfbfc` themes, ONE full-height Side Chat, live Tool-Call & Thinking dropdowns, Workers, Diffs & PR, Offload, Doctor)
- **TEHarness TUI:** `tui/teharness-tui.mjs`, `tui/lib/terminal-input.mjs` (locked Obsidian Dark & Porcelain Light themes, Unicode Braille Collective Field Hero, SGR mouse support, OSC-52 clipboard, real-time SSE sync)
- **Packaging, Verification & Preflight:** `tests/`, `scripts/release-preflight.sh`, `scripts/rebrand.mjs`, `scripts/hero-lock.mjs`, `docs/WINDOWS.md`

Hosted model weights, training pipelines, and proprietary placement solver internals live behind the `https://toolsenabled.ai/api/v1/teci` service boundary and are outside this repository.

## Development Setup

### Prerequisites

- **Node.js >= 20** (ESM native; zero external runtime npm dependencies)
- Optional for running verification suites:
  - Python 3 (for PTY TUI verification in `tests/test_tui_pty.py`)
  - Playwright + Chromium (for TEHarness GUI E2E checks in `tests/verify_and_shoot_gui.mjs`)
  - Go 1.20+ & Python 3.9+ (for building the Windows x64 portable ZIP — see [docs/WINDOWS.md](docs/WINDOWS.md))

### Running Locally

```bash
# Open the native desktop window + local hub using your installed CLIs
node bin/teharness.mjs app --live

# Launch TEHarness TUI directly
node bin/teharness.mjs tui --live

# Start the local hub in safe preview mode (127.0.0.1:45280)
node bin/teharness.mjs

# Run a one-shot prompt
node bin/teharness.mjs run "Check repo status" --json

# Check environment, detected local CLIs, git worktrees & Autonomous Doctor
node bin/teharness.mjs doctor
```

## Engineering Standards

1. **Zero External Runtime Dependencies:** Keep `bin/`, `desktop/`, `server/`, `web/`, and `tui/` dependency-free using Node.js built-ins and standard browser APIs.
2. **Terminal UI Rendering & Lock Invariants (`tui/`):**
   - Use strictly 1-cell geometric glyphs in built-in chrome so `charWidth()` matches glibc/VTE `wcwidth` (no `wcwidth=2` emojis in chrome).
   - Preserve explicit per-row differential rendering, DECAWM guards (`\x1b[?7l` / `\x1b[?7h`), and synchronized output (`\x1b[?2026h` / `\x1b[?2026l`).
   - Never break locked TUI theme tokens (`tests/test_tui_theme_lock.mjs`) or Hero lock (`scripts/hero-lock.mjs`).
   - Never exceed `process.stdout.columns`.
3. **TEHarness GUI & Collective Design Standards (`web/`):**
   - Follow the Collective Intelligence rule (*a hue is one mind; white light / black ink is the collective*), keeping `web/collective-field.js` low-CPU (`fps: 9`, pausing off-screen/hidden), avoiding `backdrop-filter` inside the app, and staying strictly within the typography, weight, radius, and spacing scales.
   - Maintain crisp contrast, unified `56px` topbar alignment, and zero clipping in both Dark (`#050506`) and Light (`#fbfbfc`) themes across `1440x900`, `1320x860`, `1280x800`, and `390x844` mobile with `0px` horizontal overflow.
4. **Security, Naming & Privacy Hygiene:**
   - Preserve `Direct CLIs (Hosted TECI Off)` as the default zero-phone-home behavior; never leak raw secrets in `/api/state`, `/api/telogins`, `/api/doctor`, SSE payloads, or logs.
   - Never commit personal names, personal email addresses, private hostnames, private/Tailscale IPs, local user paths, API keys, OAuth tokens, model weights, or runtime `state/` / `shots/` files; keep `node scripts/rebrand.mjs --check` green.

## Verification Checklist

Run these checks before opening a pull request:

```bash
# 1. Syntax checks + Hero lock
npm run check

# 2. Full Node unit test suite (20+ suites incl. Doctor, fork, tool trace, TUI theme lock, app launcher)
npm test

# 3. Rebrand check + full release preflight (privacy/secrets scan, npm pack dry-run)
node scripts/rebrand.mjs --check
bash scripts/release-preflight.sh

# 4. Verify TEHarness TUI PTY invariants (when editing tui/)
python3 tests/test_tui_pty.py

# 5. Verify TEHarness GUI E2E (when editing web/, with isolated server running)
node tests/verify_and_shoot_gui.mjs
```

## Pull Request Guidelines

- Keep pull requests focused on a single feature, bug fix, or documentation improvement.
- Describe the motivation, user-visible behavior change, and verification commands you ran.
- Include screenshots when modifying `web/` or `tui/` layouts.

## License

By contributing to TEHarness, you agree that your contributions will be licensed under the [Functional Source License, Version 1.1, MIT Future License (FSL-1.1-MIT)](LICENSE).
