# Contributing to TEHarness

Thank you for contributing to **TEHarness**!

## Repository Scope

This repository contains the source-available (`FSL-1.1-MIT`, converts to MIT after 2 years) local harness, including bundled **TESolo**, **Instance Manager**, **Fleet V6** runtime, **TEVault**, and **Screen Control** (bundled ToolsEngine, Knowledge, and FRA core remain MIT):

- **CLI, Bundled Launchers, Desktop Window & Local Server:** `bin/teharness.mjs`, `bin/tesolo.mjs`, `bin/instance-manager.mjs`, `bin/lib/resolve-python.mjs`, `desktop/teharness-window.js`, `server/teharness-server.mjs`, `server/lib/app-launcher.mjs`
- **Bundled TESolo & Unified Instance Manager:** `tesolo/` (single-folder agent harness) and `instance-manager/` (local GPU, Colab, cloud rental, and optional HPC manager)
- **Crash-Safe Store & 3-Role Autonomous Doctor:** `server/lib/store.mjs`, `server/lib/doctor-engine.mjs`
- **Local TELogins, Model Catalog, Parallelism & CLI Drivers:** `server/lib/telogins-local.mjs`, `server/lib/model-catalog.mjs`, `server/lib/parallelism.mjs`, `server/lib/subscription-limits.mjs`, `server/lib/engine-drivers.mjs`, `server/lib/safety-guard.mjs`, `server/lib/worker-runner.mjs`
- **Unified Multi-Computer SSH & Guarded Git Worktrees:** `server/lib/computers.mjs`, `server/lib/connected-computers.mjs`, `server/lib/remote-shell.mjs`, `server/lib/git-worktree.mjs` (`docs/COMPUTERS.md`)
- **Checked Contract Client & Thin TE Orch Client:** `server/lib/fx-contract.mjs`, `server/lib/te-orch/`, `server/lib/api-client.mjs` (opt-in thin metadata-only hooks for `https://toolsenabled.ai/api/v1/te-orch` and optional local endpoints)
- **TEHarness GUI (the TUI in a window):** `web/index.html`, `web/window.js`, `tui/lib/vt-screen.mjs` (the page), `server/lib/tui-window.mjs` (one TUI per window), `tui/lib/window-terminal.mjs` (the terminal that TUI finds), `server/lib/window-host.mjs` (the window of a hub on another computer)
- **TEHarness TUI:** `tui/teharness-tui.mjs`, `tui/lib/terminal-input.mjs` (locked Obsidian Dark & Porcelain Light themes, Unicode Braille Collective Field Hero, SGR mouse support, OSC-52 clipboard, real-time SSE sync)
- **Packaging, Verification & Preflight:** `tests/`, `scripts/release-preflight.sh`, `scripts/rebrand.mjs`, `scripts/hero-lock.mjs`, `docs/WINDOWS.md`

Hosted orchestration internals, model weights, and training pipelines live behind the `https://toolsenabled.ai/api/v1/te-orch` service boundary and are outside this repository.

## Development Setup

### Prerequisites

- **Node.js >= 20** (Node.js >= 22.19 for the bundled Fleet V6 hub; ESM native; zero external runtime npm dependencies)
- **Python >= 3.10** (for bundled `tesolo/`, `instance-manager/`, and PTY/packaging tests)
- Optional for running verification suites:
  - Python 3 (for PTY TUI verification in `tests/test_tui_pty.py`)
  - Playwright + Chromium (for the TEHarness window in a real browser, `tests/verify_window.mjs`)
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
3. **TEHarness GUI (`web/`):**
   - It is the TUI in a window: the same text, colours and keys, with lines, corners, bars and braille dots drawn as shapes. Change the TUI and the window follows. Do not give the window controls, panels, screens or colours of its own.
   - Its page uses only addresses relative to itself, so it also works below another path, and talks to one address, `api/window`.
   - Run `node tests/verify_window.mjs` after a change: it opens the window in a real browser, types, clicks, turns the wheel and changes its size.
4. **Security, Naming & Privacy Hygiene:**
   - Preserve `Direct CLIs (Hosted TECI Off)` as the default zero-phone-home behavior; never leak raw secrets in `/api/state`, `/api/telogins`, `/api/doctor`, SSE payloads, or logs.
   - Never commit personal names, personal email addresses, private hostnames, private/Tailscale IPs, local user paths, API keys, OAuth tokens, model weights, or runtime `state/` / `shots/` files; keep `node scripts/rebrand.mjs --check` green.

## Gated Contributor Submission Flow

Every contribution to **TEHarness** goes through a deterministic multi-gate submission pipeline ending with **required Owner approval**:

1. **Fork & Branch:** Fork `ToolsEnabled/teharness`, create a focused branch for one bug fix, feature, or doc improvement, and sign off every commit with DCO (`git commit -s`, adding `Signed-off-by: Your Name <you@example.com>`).
2. **Run Local Contributor Doctor (`npm run pr:doctor`):** Before opening a PR, run the deterministic contributor gate runner locally:
   ```bash
   # Fast pre-submission doctor gate (diff hygiene, security/boundary scan, locks, pack check, targeted tests)
   npm run pr:doctor:quick

   # Full pre-submission doctor gate (includes full test suite)
   npm run pr:doctor

   # Machine-readable or PR-ready Markdown scorecard
   node scripts/pr-doctor.mjs --quick --markdown
   node scripts/pr-doctor.mjs --quick --json
   ```
   Verify the scorecard ends with `READY_FOR_OWNER_GATE: true`.
2b. **Complete the `Quality pass:` (`Q1`–`Q5`) & Independent 10-Rubric Review:**
   - Fill out all five `Quality pass:` lines (`Q1`–`Q5`) in `.github/PULL_REQUEST_TEMPLATE.md` (`changed`, `checked`, `declined`, or `n/a` plus concrete evidence); CI checks this unconditionally and fails closed when missing.
   - `pr-doctor` enforces deterministic hard gates for cross-platform safety (local Windows `win32` skip guards for strict POSIX mode checks, POSIX `/` `path.relative` normalization, CRLF `/\r?\n/` splits), zero unguarded skipped/todo/only tests plus execution-proof verification on changed suites, zero duplicated 8+ line code blocks, zero bare single-line or multiline empty `catch {}` / `debugger` / `TODO`s / redundant shims in code or comments, and factored function length (`<=100` lines).
   - For non-trivial or agent-authored PRs, generate an independent adversarial review packet covering all 10 rubrics in `.github/review-rubrics/` and validate it before opening the PR:
     ```bash
     npm run pr:rubric-packet > review-packet.md
     node scripts/pr-doctor.mjs --quick --pr-body pr-body.md --require-quality-pass --check-review review.json --author "<author-name>" --markdown
     ```
3. **Cross-Platform PR Gates CI:** Opening a pull request triggers `.github/workflows/pr-gates.yml` (read-only `pull_request` workflow) across Linux, macOS, and Windows plus `bash scripts/release-preflight.sh`. All required status checks must pass cleanly.
4. **Final Owner Approval Gate (`.github/CODEOWNERS`):**
   - **Outside contributors & external forks:** Every PR from an outside contributor or external fork MUST wait on thorough manual Owner review (`@ToolsEnabled-Inc`) for security, supply-chain/dependency, workflow, and boundary auditing before merge (never auto-approved).
   - **Owner same-repo pushes/PRs:** Verified owner same-repo pushes/PRs (identified via GitHub `OWNER` association, global `*` handles in the trusted base-ref `.github/CODEOWNERS`, or repo-configured `PR_DOCTOR_OWNER_HANDLES` / `--owner-handles`, strictly on same-repo branches) are eligible for auto-approval and merge once all automated PR Doctor gates, cross-platform CI, and independent 10-rubric review pass green. High-sensitivity areas (`tui/`, `server/lib/te-orch/`, `packaging/`, `.github/`, `package.json`, `scripts/`, `SECURITY.md`) are automatically flagged in the PR Doctor blast-radius scorecard.

## Hard Repository Boundaries

Contributions that violate these locked boundaries will fail automated gates and cannot be merged:

- **Zero External Runtime Dependencies:** `package.json` must not add `dependencies`, `optionalDependencies`, or `peerDependencies` without explicit prior Owner approval.
- **Locked TUI Hero & Feature Budgets:** `node scripts/hero-lock.mjs --check` and `node scripts/feature-lock.mjs` must pass unchanged.
- **Public vs. Closed Boundary:** Only the open `FSL-1.1-MIT` local harness and thin metadata-only API clients belong in this repository. Never add model weights, training pipelines, server-side orchestration core logic, or closed enterprise modules.
- **Security & Safe Execution:** Never introduce `shell: true` subprocess execution in shipped code, never commit secrets, personal paths/emails, private hostnames/IPs, binary blobs, or `.pyc` files, and keep all tests 100% offline using local `127.0.0.1` mocks.
- **Responsible Security Research:** Follow the explicit two-tier boundary in [SECURITY.md](SECURITY.md) (local codebase in-scope under safe harbor; hosted `https://toolsenabled.ai` servers and APIs strictly out of scope with no safe harbor).

## Additional Verification Commands

```bash
# 1. Syntax checks + Hero lock + Feature lock
npm run check

# 2. Full Node unit test suite
npm test

# 3. Rebrand check + full release preflight (privacy/secrets scan, npm pack dry-run)
node scripts/rebrand.mjs --check
bash scripts/release-preflight.sh

# 4. Verify TEHarness TUI PTY invariants (when editing tui/)
python3 tests/test_tui_pty.py

# 5. Verify the TEHarness window in a real browser (when editing web/)
PLAYWRIGHT_PATH=/path/to/playwright node tests/verify_window.mjs
```

## Pull Request Guidelines

- Keep pull requests focused on a single feature, bug fix, or documentation improvement.
- Complete the checklist in `.github/PULL_REQUEST_TEMPLATE.md` and attach the `npm run pr:doctor` scorecard.
- Include screenshots when modifying `web/` or `tui/` layouts.

## License & Developer Certificate of Origin

By contributing to TEHarness, you certify under the Developer Certificate of Origin (`Signed-off-by`) that you have the right to submit the work and agree that your contributions will be licensed under the [Functional Source License, Version 1.1, MIT Future License (FSL-1.1-MIT)](LICENSE).
