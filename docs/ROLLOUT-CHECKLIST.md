# TEHarness Release & Rollout Checklist

Use this step-by-step playbook before making `@toolsenabled/teharness` public on npm/GitHub or deploying the `toolsenabled.ai` launch page. Every external publish or production deploy step requires explicit owner sign-off.

---

## 1. Automated Preflight & Verification Gate

- [ ] **Run syntax checks, Hero lock & Feature lock** (must exit `0`):
  ```bash
  npm run check
  ```
  Confirm every `.mjs`/`.js` file passes `node --check`, `scripts/hero-lock.mjs` reports `unchanged`, and `scripts/feature-lock.mjs` passes.
- [ ] **Run the full Node unit test suite (27+ suites)** (must exit `0`, `0` fail):
  ```bash
  npm test
  ```
  Confirm Doctor 3-role + no-false-kills, real measured savings meter (`tests/test_real_savings_meter.mjs`), API client rate-limit/timeout hardening (`tests/test_api_client_hardening.mjs`), atomic store crash recovery & diff parity (`tests/test_store_and_diff_resilience.mjs`), non-blocking CLI detection (`tests/test_cli_detect_nonblocking.mjs`), live tool-call & thinking traces + deduped trace rows (`tests/test_trace_rows.mjs`, `tests/test_thinking_view.mjs`, `tests/test_thinking_tail.mjs`, `tests/test_live_panel_scroll.mjs`), GUI & TUI Markdown tables/links (`tests/test_gui_markdown.mjs`, `tests/test_tui_markdown.mjs`), conversation forking, TUI theme lock (`tests/test_tui_theme_lock.mjs`), Codex protocol & notices, parallelism & speed tiers, app launcher & desktop containment (`tests/test_app_launcher.mjs`), multi-computer SSH & remote shell, automated site shots manifest (`tests/test_site_shots.mjs`), and CLI `run` / `GET /api/leads/:id` / `GET /api/board` suites (`tests/test_cli_run_and_api.mjs`) all pass cleanly.
- [ ] **Refresh automated current-build site screenshots when GUI/TUI changes:**
  ```bash
  npm run site:shots
  ```
  Confirm `site-preview/assets/shots/shots-manifest.json` and all 5 PNGs (`gui-dark.png`, `gui-light.png`, `tui-dark.png`, `tui-light.png`, `tui-hero.png`) update cleanly with matching SHA-256 checksums.
- [ ] **Run the repository release preflight & rebrand gates** (must exit `0`):
  ```bash
  node scripts/rebrand.mjs --check
  bash scripts/release-preflight.sh
  ```
  Confirm all sections pass:
  - Node.js `>= 20` and npm toolchain present.
  - Required release files (`README.md`, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `.gitignore`, `docs/ARCHITECTURE.md`, `docs/COMPUTERS.md`, `docs/MACOS.md`, `docs/WINDOWS.md`, `docs/ROLLOUT-CHECKLIST.md`, `package.json`, `bin/teharness.mjs`, `desktop/teharness-window.js`, `server/teharness-server.mjs`, `tui/teharness-tui.mjs`, `web/collective-field.js`, `scripts/refresh-site-shots.mjs`, `scripts/stage-release.sh`, and `site-preview/{index.html,styles.css,app.js,robots.txt,sitemap.xml}`) present and valid.
  - Zero retired product names (`retiredNamesLeft=0`).
  - Zero personal strings, local user paths, private/Tailscale IPs, non-allowlisted emails, secrets, model weights, or non-allowlisted Zenodo IDs across the entire repository (including `site-preview/`).
  - `npm pack --dry-run` succeeds cleanly and excludes `site-preview/`, `state/`, `shots/`, `.env`, logs, and credentials.
  - Step `5b` verifies `site-preview/assets/shots/shots-manifest.json` matches `package.json` version and all 5 PNG SHA-256 digests.
- [ ] **Run CLI smoke & diagnostics:**
  ```bash
  node bin/teharness.mjs --help
  node bin/teharness.mjs doctor
  node bin/teharness.mjs doctor --json
  node bin/teharness.mjs run "Verify one-shot preview" --timeout 20 --json
  ```
- [ ] **Run full TEHarness TUI PTY & `wcwidth` suite:**
  ```bash
  python3 tests/test_tui_pty.py
  ```
  Verify `0` line overflows across all terminal sizes (`144x40`, `120x34`, `100x28`, `80x24`), `0` wide-emoji chrome hits, real `$0.00 / 0% / 1.00x` savings baseline (zero fake seed numbers), `Ctrl+O` tool trace toggle, `Alt+F` fork, `/board` modal, `Alt+5` Doctor hotkeys, `Alt+M` & `Ctrl+P` live type-to-filter, OSC-52 copy, spatial nav, and clean interactive PTY exit (`0`).
- [ ] **Run full TEHarness GUI Playwright E2E suite:**
  ```bash
  node tests/verify_and_shoot_gui.mjs
  ```
  Verify `0` console/page/HTTP>=400 errors, `0px` horizontal overflow across `1440x900` (Collective Dark `#050506` & Light `#fbfbfc`), `1366x900`, `1320x860`, `1280x800`, and `390x844` mobile, unified `56px` topbar, real `$0.00 / 0% / 1.00×` savings baseline, Markdown tables/links rendering, live low-CPU Collective Field, deduped collapsible Thinking & Tool-Call dropdowns, zero composer overlap, and zero off-scale CSS values.
- [ ] **Windows x64 portable ZIP verification (when shipping Windows build):** Follow [docs/WINDOWS.md](WINDOWS.md) (`npm.cmd run package:windows` + `python tests/windows_package.py <zip>`).

---

## 2. Source-Available IP & Licensing Boundary Check

- [ ] **Verify license & proprietary separation:** Confirm the repository contains ONLY the source-available `FSL-1.1-MIT` harness (Desktop launcher, GUI, TUI, local server, bundled Fleet V6 runtime, TEVault 0.3.5, MIT ToolsEngine, local TELogins router with `Direct CLIs (Hosted TECI Off)` default, `TEAA`/`f(x)` contract client, multi-computer SSH & guarded git-worktree helpers, local CLI drivers, Autonomous Doctor, and clean opt-in offload API hooks) — zero model weights, zero training recipes, and zero proprietary hosted routing or model internals.
- [ ] **Verify published preprint citations:** Confirm all Zenodo references are strictly within the published set:
  - `TEAA` (`Zenodo 23757776`)
  - `f(x)` (`Zenodo 23757785`)
  - `Head Gasket Bench` (`Zenodo 23439764`)
  - `Byte-Interval Mediation` (`Zenodo 23439871`)
- [ ] **Verify clean public Git history:** Never publish pre-FSL (`Apache-2.0`) commit history publicly; publish from a clean orphan `FSL-1.1-MIT` release tree so every public commit carries `FSL-1.1-MIT`.

---

## 3. Offline Clean-Room Release Pack & Smoke Install

- [ ] **Inspect manifest (`package.json`):** Confirm `"name": "@toolsenabled/teharness"`, `"version": "0.1.0"`, `"private": false`, `"license": "FSL-1.1-MIT"`, `"dependencies": {}`, and `"files"` whitelist includes `desktop/` and excludes `site-preview/`, `state/`, `shots/`, and `tests/`.
- [ ] **Run the automated offline clean-room release packager (`scripts/stage-release.sh`):**
  ```bash
  bash scripts/stage-release.sh --out /tmp/teharness-release-stage
  ```
  Confirm every stage exits `0`:
  - Re-runs `npm run check`, `node scripts/rebrand.mjs --check`, and `bash scripts/release-preflight.sh` (refuses to pack if any gate fails).
  - Writes `toolsenabled-teharness-0.1.0.tgz`, `SHA256SUMS.txt`, and `RELEASE-MANIFEST.json` (`version`, tarball bytes, file count, SHA-256, `shots-manifest.json` `uiBuildId`, tree stamp).
  - Performs an offline global install (`npm install -g --prefix <tmp>`) into a throwaway prefix and verifies `teharness --version`, `--help`, `doctor --json`, ephemeral `serve --port 0` (`/health`, `/`, `/api/state` with `measured: true` & `$0.00 / 0% / 0`, `/api/leads/:id`, `/api/board`), and `teharness run --timeout 20 "Smoke check"`, tearing down all temp artifacts on exit.
- [ ] **Owner sign-off before npm publish:** Hold the staged tarball locally until explicit owner approval, then run `npm publish ./toolsenabled-teharness-0.1.0.tgz --access public`.

---

## 4. GitHub Repository & Release Publication

- [ ] **Audit full Git history (all reachable commits & tags):** Confirm zero personal strings, credentials, OAuth tokens, local paths, or private hostnames exist in commit history or commit messages.
- [ ] **Verify `LICENSE` (`FSL-1.1-MIT`), `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `README.md`, and `docs/*.md`** render cleanly on GitHub (including Mermaid diagrams and quickstart snippets).
- [ ] **Owner sign-off for public visibility / push:** Push `main` and tag `v0.1.0`, create the GitHub Release from `CHANGELOG.md` (with optional Windows x64 portable ZIP + checksums), and flip repository visibility to public only after explicit owner approval.

---

## 5. `toolsenabled.ai` Launch Hero Deploy (Guarded Path)

- [ ] **Inspect `site-preview/` locally across desktop & mobile:**
  - Verify `1440x900` (Collective Dark `#050506` and Light `#fbfbfc`) and `390x844` mobile render with `0` console errors, `0px` horizontal overflow, live `web/collective-field.js` hero canvas, and strict mind-hue + white/black-ink collective + amber/rose palette.
  - Verify hero-first single-page layout (zero broken or unlinked subpages).
  - Verify copyable quickstart commands (`npx @toolsenabled/teharness app --live`, `npx @toolsenabled/teharness tui --live`, `npx @toolsenabled/teharness doctor`).
  - Verify Feedback modal requires no email or sign-in, marks email optional, and routes owner-review submissions cleanly to `support@toolsenabled.ai`.
- [ ] **Capture rollback snapshot & deploy via guarded production pipeline:** Snapshot the current live `toolsenabled.ai` bundle before deployment and deploy strictly through the established guarded deploy workflow after explicit owner sign-off.

---

## 6. Post-Launch Health Checks

- [ ] **Verify npm install from public registry:**
  ```bash
  npx @toolsenabled/teharness@0.1.0 --version
  npx @toolsenabled/teharness@0.1.0 doctor
  ```
- [ ] **Verify `toolsenabled.ai` production site:**
  - HTTP `200`, valid TLS certificate, Collective Dark (`#050506`) & Light (`#fbfbfc`) toggle working, zero 404 assets.
  - Submit one end-to-end test note through the Feedback modal and verify delivery to `support@toolsenabled.ai`.
- [ ] **Verify opt-in hosted TECI API health:** Confirm `https://toolsenabled.ai/api/v1/teci/health` responds `200` (`live_backend_available: true`, `$0` Free Research Preview with free ToolsEnabled account API key) and enabling Hosted TECI in TELogins transitions cleanly from `Direct CLIs` to `free-tier` with real measured savings accounting starting from `$0.00`.
- [ ] **Monitor channels:** Watch `security@toolsenabled.ai`, `support@toolsenabled.ai`, and GitHub Issues for first-24h onboarding friction or regressions.
