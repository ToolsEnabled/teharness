# Changelog

All notable changes to **TEHarness** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-05

### Added
- **TE Orchestrator Thin Metadata-Only Client (`TE > TE Orch`):** Adds an opt-in thin HTTP client (`server/lib/te-orch/client.mjs`, `server/lib/te-orch/index.mjs`) that sends strictly non-sensitive turn metadata (available providers/models/efforts, mode, prompt length, session counters — zero prompt text, code, file paths, or account/seat IDs) to `https://toolsenabled.ai/api/v1/te-orch/decide` using the same unified ToolsEnabled account API key (`https://toolsenabled.ai/account/#teci-api`). Enforces a 1.5s bounded timeout and fail-open local fallback when offline, unconfigured, or on `401`/`5xx`, while keeping direct vendor leads 100% local with zero phone-home.
- **Per-Lead Fleet Mode Isolation:** Makes Fleet parallelism modes (`Off`, `Native`, `Twin`, `Standard`, `Efficient-Fast`, `Max-Ship`, and custom `<N>f` caps) lead-specific (`lead.parallelism` / `lead.fleetModePinned`) across server runtime routing, TUI (`/fleet`, `Alt+Left/Right`, `/fleet default`), Web UI, fork, and restart persistence — changing one lead's Fleet mode never alters other leads, and `TE > TE Orch` forwards each lead's resolved Fleet mode.
- **CLI Self-Update (`teharness --update` / `teharness update`):** Auto-detects install method (Homebrew, npm global, standalone `install.sh` / `install.ps1` with fail-closed `SHA256SUMS.txt` verification, or git checkout) with `--check`, `--force`, and `--json`, strictly pinned to `https://toolsenabled.ai` with zero shell interpolation.
- **macOS App-Bundle & Non-Login-Shell CLI Auto-Discovery:** Automatically discovers and executes `codex` (`/Applications/Codex.app`, `~/Applications/Codex.app`), `agy` (`/Applications/Antigravity.app`, `~/Applications/Antigravity.app`, `~/.antigravity`), `claude` (`~/.claude/local`), `grok`, and `gemini` in standard macOS Homebrew/user-local bin directories after `PATH`, with `.app/Contents/` symlink containment.

### Fixed
- **CPU-Blocked Worker Spillover:** When automatic compute management is enabled and the local host is at capacity, waiting, delegated, and dispatched workers can spill cleanly to healthy idle Connect peers even when Fleet mode is `Off` (while keeping healthy local `Fleet Off` leads strictly local and blocking untrusted `reach` overrides).
- **Direct TECI Effort Levels (`low`, `medium`, `high`):** Direct TECI leads strictly expose supported `low`, `medium` (default), and `high` effort levels across catalog, API, TUI, and Web UI and safely clamp legacy effort values (while keeping `TE > TE Orch` effort choices separate).
- **Antigravity Connect Model/Effort Normalization:** Aligns `antigravity` / `gemini` effort-suffixed models and `vendorEffort` across local CLI launch, Connect direct lead/worker dispatch, and `guest-connected-work.mjs`, preventing `--model <model>-xhigh conflicts with --effort=medium` failures and unnecessary failover on connected workstations.
- **Node 20.0+ ESM Compatibility & macOS Test Portability:** Replaces Node 20.11-only `import.meta.dirname` with `path.dirname(fileURLToPath(import.meta.url))` in `guest-connected-work.mjs` (honoring `engines >= 20.0.0`), guards prototype lookups in Connect normalization, and adds macOS BSD `stat -f '%Lp'` fallback to `tests/test_connect_network.mjs`.

## [0.2.4] - 2026-12-05

### Added
- **Fleet Mode `Twin`:** Independent hidden `READ`-mode peer verification alongside Standard `f(x)` execution across server, TUI, and Web UI without escalating to Max-Ship.
- **Max-Ship Burst Admission & Independent Fleet Hub Parity:** Content-addressed Fleet runtime staging, `teharness fleet-hub <status|stop>`, non-blocking Max-Ship burst admission (`<1.4s` slot-to-start under heavy concurrency), per-workspace remote Knowledge catalog routing with persisted submitter scope on contract mutations, and contract-completion lead-queue wake.
- **Local Operator Authentication & Vault Hardening:** 256-bit `0600` operator token (`thop_`), `/health/operator-proof` HMAC challenge-response, `HttpOnly; SameSite=Strict` port-scoped login redemption (with open-redirect normalization), strict private-key file permission checks, and cached OS keyring lookups in TEVault.
- **ToolsEnabled Connect Private Network CLI (`teharness connect network`):** Connects customer devices via single-use auth-key files (`0700`/`0600`, zero-filled and shredded on exit) without exposing keys in process arguments.
- **Windows Connect Gemini Reverse-MCP Hardening:** Fresh capability-probe synchronization on connected peers, immediate cache invalidation on peer downgrade, and fail-closed Connect worker fallback substitution.

### Fixed
- **TUI Hero Responsiveness & Web Canvas Timing:** Memoizes the TUI Hero view between animation ticks (24.5x faster keystroke latency on wide terminals while keeping the locked Hero bit-identical), coalesces `stdout` backpressure on slow links, and eliminates double `requestAnimationFrame` wakeups in `web/collective-field.js`.
- **Fleet Actor Alias Normalization & Computer Card Portal Isolation:** Normalizes `agy`/`antigravity`/`gemini`/`opencode`/`pi`/`local` in `teharness connector fleet` and `mapLeadProviderToFleetActor`, isolates native Firefox on `dbus-run-session`'s private D-Bus in `tui/computer/host.py`, and disables `xdg-desktop-portal` dialogs/notifications in both environment and `user.js`.
- **Documentation Hygiene:** Cleaned legacy research-preview comments in docs and `server/lib/api-client.mjs`.

## [0.2.3] - 2026-12-05

### Fixed
- **TECI API, Doctor, Savings & Workspace Diff Hardening:**
  - `server/lib/api-client.mjs` classifies `401`/`403` responses with a configured API key as `invalid-key` instead of `key-required`.
  - `server/lib/teci-workspace-assist.mjs` raises `readSafeLocalGitDiff` `maxBuffer` to 8 MB, excludes lockfiles with a `--stat` fallback on `ENOBUFS`, enforces strict UTF-8 byte caps (`sliceToUtf8Bytes`), rejects non-NUL invalid-UTF-8 binary blobs, and XML-escapes `<teci-pre-inspect>` attributes.
  - `teharness savings` keeps offline reads strictly read-only (`readOnly: true`, `deferCliDiscovery: true`) and enforces the hosted API key gate; `teharness doctor` inspects live `/api/state` with bounded timeouts, displays a truthful `✗` unhealthy indicator, and directs operators to `https://toolsenabled.ai/account/#teci-api`.
  - `/api/savings`, CLI output, and `acc-teci-api` health/notes consistently report `INVALID KEY`, `KEY REQUIRED`, and `UNREACHABLE` states and migrate legacy saved notes.
- **Process Lifecycle, Teardown & Event-Storm Stability:**
  - Stops non-reattachable (`cancelled`/`failed`/`stopped`/`missing`) prior Connect reverse-MCP muxes on hub restart, registers `SIGTERM`/`SIGUSR2` handlers before readiness emission, makes mux report writes write-once and `ENOENT`-safe, and awaits stopped muxes cleanly on `hub.close()`.
  - Deduplicates unchanged `telogins` add/upsert syncs to avoid unnecessary state saves, event-log writes, and SSE state broadcasts while preserving real edits.
  - Tracks live spawned CLI child processes cross-platform and cleanly drains/terminates them on `hub.close()` without affecting independent Fleet hub survival.
- **Cross-OS Test & CI Reliability:**
  - Prevents leaked detached Fleet hub processes during `tests/test_tui_pty.py` launcher shutdown checks, surfaces `terminal.log` tails on macOS qualification failures, introduces shared LIFO `t.after` cleanup (`tests/helpers/cleanup.mjs`) with resilient directory removal across 17 test suites, and widens the cold Node+Python `computer prepare` test timeout.

## [0.2.2] - 2026-12-05

### Added
- **Cross-Workstation Execution Rail (`D324`):** Leads automatically dispatch work directly onto authorized remote Connect/SSH workstations instead of deferring to the user, with bounded continuation rounds, viewer-only and cross-workspace isolation, `READ`-mode preservation, scoped/fenced folder enforcement, and accurate offline-computer status handling.
- **Hub-Owned `/sign-in` & `/reset-password` Cards (`TUI` + `Web`):** Unified local-operator sign-in and password-reset cards across TUI and browser clients with strict `cardId`/account validation, double-submit protection, preview-mode side-effect guard, and pasted cursor-glyph (`U+258F`) stripping.

### Fixed
- **macOS APFS Teardown Stability:** Added bounded retry backoff (`maxRetries: 10, retryDelay: 50`) to Connect and hub-reliability temp-directory cleanup hooks to prevent transient APFS `ENOTEMPTY` teardown races.

## [0.2.1] - 2026-12-05

### Fixed
- **Windows & ToolsEnabled Connect Restart Reattach:** Added clean pending Connect worker reattach (`reattachPendingConnectWorker`), reverse-MCP mux open-channel adoption (`adoptOrphanChannels` with fail-closed tombstones), `SIGUSR2` handover / `SIGTERM` clean stop, operator Stop cancellation during in-flight submit, Windows Antigravity `reverseMcpCapabilities.gemini`, double-restart recovery lineage, and zero leaked temp state directories on shutdown.
- **Machine-Agnostic Host Knowledge Discovery & Isolation:** Discovers local Knowledge MCP installs cleanly via `$XDG_DATA_HOME` and `~/.local/share/knowledge-mcp/<install>/server.json` without hardcoded paths, while strictly honoring custom `env.HOME` / `env.USERPROFILE` without leaking host `/etc/passwd` entries.
- **Cross-OS Installer Hardening:** Hardened `packaging/install.sh` to enforce HTTPS-only (with exact loopback allowance and `--proto-redir '=https'`) and hardened `packaging/install.ps1` with program-only orphan `.prev`/`.new` cleanup, ancestor junction/reparse-point traversal guards, non-FileSystem PSProvider refusal, strict NTFS manifest validation, and `REG_EXPAND_SZ` user `PATH` preservation with `WM_SETTINGCHANGE`.
- **Shutdown & Cross-OS Test Stability:** Guarded Fleet independent hub respawn during shutdown, added retry backoff on APFS temp-dir teardown in feature-lock preview checks, and raised bare-`PATH` delegation poll headroom.

## [0.2.0] - 2026-12-05

### Added
- **Hosted TECI API Account Key Auth:** Opt-in hosted TECI API (`toolsenabled.ai/api/v1/teci`) now uses free ToolsEnabled account API keys (`https://toolsenabled.ai/account/#teci-api`) with zero anonymous calls, clear `Key Required (0n)` UX, and clean fail-closed fallback on `401`/`403`.
- **TECI Workflow Offload & Real Savings Meter:** Multi-shard subtask offloading, fail-closed context-digest compression, strict `0n` off-mode invariant, `GET /api/savings`, and `teharness savings [--json]`.
- **Shared Board (`/board`) Auto-Context:** Lightweight unread inter-lead board context injection (0 tokens when quiet).
- **Independent Fleet Hub Lifecycle & Doctor Worker-Restart Recovery:** Fleet hub survives TEHarness hub restarts with zero worker/contract drops; Doctor actively verifies restarted local, SSH, Connect, and Fleet workers and auto-recovers crashed Fleet hubs.
- **TUI Look & Layout Polish:** Responsive width-aware terminal rendering across 385 menu frames while keeping the TEHarness Terminal Hero locked.

### Fixed
- **Uncapped Fleet Delegation:** Removed artificial 3/lead and 6/turn worker caps while preserving Fleet Off (`0`), Native (`1`), and explicit user caps.
- **ToolsEnabled Connect Reliability & Knowledge Isolation:** Preserved long-running Connect turns during Doctor checks, removed hidden 30-min/10-min overrides, restored reverse-MCP workspace Knowledge on restart reattach, bound routed contract resumes to the contract's own workspace Knowledge, removed the 4h silent Knowledge drop, and held paired-computer queued continuations across hub restarts.
- **Security Hardening:** Enforced TEVault 16-byte GCM tags + private key file permissions, truthful Tier-2 fenced-folder labels, `telogins-local.json` private-file checks, remote SSH lead lease persistence, passkey SSH opt-in allowlists, and Knowledge git SSH host-key pinning.
- **Explicit TECI Lead & Cross-OS Polish:** Fixed explicit TECI Ask leads refusing consecutive turns or forcing low effort; fixed admission-blocked Connect spillover queueing and macOS 15 reliability.

## [0.1.0] - 2026-12-02

### Added

- **Zero-Dependency CLI & Native Desktop Window (`bin/teharness.mjs`, `desktop/teharness-window.js`, `@toolsenabled/teharness`):**
  - `teharness app` (and `--live`, `--teci-api`) opens TEHarness in its own native desktop window with a dynamic dark/light `Gtk.HeaderBar` title bar on Linux (tracking the active Collective theme, with Chromium/WebKit/browser fallback via `TEHARNESS_APP`) and starts a local hub automatically if none answers.
  - `teharness run "<prompt>"` one-shot CLI subcommand (`--url`, `--lead`, `--provider`, `--model`, `--mode`, `--effort`, `--live`, `--timeout`, `--json`) for scripts and headless workflows, paired with `GET /api/leads/:id` and `GET /api/board` (`?limit=&q=`) REST endpoints.
  - `teharness` / `teharness serve` (`127.0.0.1:45280` default, `--port 0` ephemeral support, actionable `EADDRINUSE` guidance, `TEHARNESS_STATE_DIR` per-user state resolution) and `teharness tui` (`--live`, `--url`).
  - `teharness doctor` (`--diagnose`, `--wake`, `--escalate`, `--provider`, `--clear-cooldowns`, `--json`) reporting honest `PATH` CLI detection, git worktree support, local TELogins health, Autonomous Doctor status, and optional TECI API health.
  - **Windows x64 Portable ZIP (`docs/WINDOWS.md`):** Native `TEHarness.exe` launcher with bundled Node runtime, `%LOCALAPPDATA%\teharness` per-user storage, checksum manifest, and offline build support (`npm run package:windows`).
- **Workspace-Grouped Leads, Current-Gen Models, Side Chat & Forking:**
  - Workspace-grouped left sidebar with collapsible workspace headers, inline `+` workspace spawn, `#lead-search` filter, quick stop on working leads, and remove-folder controls.
  - Dynamic vendor-accurate model & effort catalog (`server/lib/model-catalog.mjs`, customizable via `models.json` + `POST /api/models/reload`) covering **`Opus 5.5`**, **`Sonnet 5.5`**, **`Haiku 5.5`**, **`Fable 5.2`**, **`GPT-6.2 Sol`**, **`GPT-6.2 Astra`**, **`GPT-6.1 Sol`**, **`Gemini 4 Neon`**, **`Gemini 4 Carbon`**, **`Grok 4.7`**, and **`TECI 1`**, plus **Any OpenAI/Anthropic API Key**, **Any Custom CLI**, and local Ollama / OpenAI-compatible endpoints.
  - **ONE full-height Side Chat** (`Tab` in TUI, `Alt+S` persisted in GUI) for side-by-side multi-lead steering, plus **Real Conversation Forking** (`POST /api/leads/:id/fork`, `Alt+F`, `/fork`, `/fork --side`, cross-vendor handoff).
  - **Team Size (`Off | Auto | Extra | Max | Native`)** (`server/lib/parallelism.mjs`; Native sends parallel work to the lead CLI's own subagents), conditional provider **`Fast` / `Ultrafast`** tiers with transparent cost notes, **Lead Interrupt & Delete** (`POST /api/leads/:id/interrupt`, `DELETE /api/leads/:id` with last-lead guard), `GET /api/leads/:id`, and `GET /api/board`.
- **Rich Markdown Rendering & Deduplicated Live CLI Tool-Call / Thinking Traces:**
  - Rich Markdown tables, clickable/labeled links, lists, and fenced code blocks rendered natively across both TEHarness GUI (`tests/test_gui_markdown.mjs`) and TEHarness TUI (`tests/test_tui_markdown.mjs`).
  - Real-time streaming tool-call events and reasoning traces across Codex (`codex app-server`), Claude (`claude stream-json`), Antigravity (`agy stream-json`), and Grok (`grok acp stdio`).
  - Deduplicated collapsible Thinking & Tool-Call rows (`tests/test_trace_rows.mjs`) with 1-click Input/Output Copy in GUI and `Ctrl+O` / `/trace` inline expansion in TUI.
- **Unified Multi-Computer Workspaces & Guarded Git Worktrees (`docs/COMPUTERS.md`):**
  - `server/lib/computers.mjs`, `server/lib/connected-computers.mjs`, `server/lib/remote-shell.mjs`: connect remote Linux/macOS machines over `ssh -T -o BatchMode=yes -o ForwardAgent=no` with zero credential copying, per-computer CLI probing, and remote workspace browsing.
  - `server/lib/git-worktree.mjs`: live git diffs for local and remote repositories with `.env`/secret fencing, guarded `.teharness-wt-*` sibling worktree creation (`POST /api/leads/:id/worktree`), and local PR staging (`POST /api/leads/:id/pr`, zero auto-push).
- **Local-Only TELogins (`Direct CLIs (Hosted TECI Off)` Default), Store & 3-Role Autonomous Doctor:**
  - `server/lib/telogins-local.mjs` & `server/lib/subscription-limits.mjs`: drag-to-reorder TELogins priority (`[/]` in TUI), load balancing, limit-aware failover, zero vendor OAuth scraping, and **`Direct CLIs (Hosted TECI Off)`** privacy default (zero ToolsEnabled phone-home while your CLIs connect directly to their own providers).
  - `server/lib/doctor-engine.mjs`: always-on 3-role Autonomous Doctor (`lead-doctor`, `route-doctor`, `host-doctor`) with no-false-kill progress-aware stall protection (`lastActivityAt`), strong current-gen tier enforcement, zero silent downgrades, safe auto-heal, and persisted journal across `/api/doctor*`, GUI `Doctor` tab (`Alt+5`), and TUI `Alt+5` System & Doctor view.
  - `server/lib/store.mjs`, `server/lib/engine-drivers.mjs`, `server/lib/safety-guard.mjs`: serialized atomic-write state store (`0600` on POSIX / user ACL on Windows), automatic corrupt-JSON recovery, secret-scrubbed bounded `state/events.jsonl`, `shell: false` execution, active child PID registry with tree cleanup on exit, and workspace safety boundaries.
- **`TEAA` / `f(x)` Checked Contract Client, Real Measured Savings Meter & Hosted TECI Free Research Preview:**
  - `server/lib/fx-contract.mjs`: preflight validation, fail-closed high-stakes marker guard, `teaa.fx.receipt.v1` receipts, live `steps[]` timeline, and streaming `worker.logs[]`.
  - `server/lib/api-client.mjs` & `tests/test_real_savings_meter.mjs`: opt-in integration with **`https://toolsenabled.ai/api/v1/teci`** (`/complete`, `/place-worker`, `/health`; keyless `$0` Free Research Preview or optional API key) plus optional local GPU inference health probing when explicitly configured (`TECI_LOCAL_URL` / `--llm-url`).
  - **Real Measured Savings Meter:** Starts honestly at **`$0.00 / 0% / 1.00× / 0 tok`** across server, GUI, and TUI (with automatic migration of any unmeasured legacy state and UTC daily rollover). Increments strictly from measured live `/api/v1/teci` responses and real frontier CLI token usage; preview turns and API fallbacks record `$0.00` and `0` saved tokens.
- **Design: Collective Intelligence (`web/collective-field.js`, `web/*`, `tui/teharness-tui.mjs`):**
  - Unified visual rule across GUI, TUI, and launch site: *"A hue is one mind; white light (dark) / black ink (light) is the collective."* Five mind hues with **TECI** as their white (`#ffffff`) / black-ink (`#0c0c0e`) sum, amber/rose reserved strictly for needs-you/failed status, and passed checks lit white / black ink.
  - Zero-dependency 2D canvas wave-interference field (`web/collective-field.js`, low-CPU `fps: 9`, pauses off-screen/hidden) in the unified left-rail Collective Card and locked Unicode Braille collective field in `tui/teharness-tui.mjs` Hero view (`Alt+6`, verified by `scripts/hero-lock.mjs`).
  - 4×4 quorum verifier glyph, top-lit glass surfaces (`#050506` dark / `#fbfbfc` light, zero `backdrop-filter` in app), unified `56px` topbar, strict CSS scales, and full-argument GUI slash commands + Copy everywhere + selection protection during SSE updates.
- **TEHarness TUI (`tui/teharness-tui.mjs`):**
  - Locked Obsidian Dark & Porcelain Light themes (`tests/test_tui_theme_lock.mjs`), strict single-cell `wcwidth` parity (`85/85` frames verified), low-bandwidth differential rendering (`~1.6 KiB/s`), and cross-SSH OSC-52 clipboard copy (`Alt+C` / `/copy`, `F2` / `/select` mouse-select toggle).
  - Full spatial navigation (`↑/↓` history, `Shift+↑/↓` leads, `Shift+←/→` top tabs & Side Chat, `Tab` Side Chat, `Ctrl+B`/`Alt+B`/`Alt+L` sidebar, `Alt+V`/`Ctrl+\` Side Chat, `Ctrl+O`/`/trace`, `Alt+F`/`/fork`, `Alt+X`/`/close`, `/theme dark|light`, `Alt+A`, `Alt+M` with live type-to-filter, `Ctrl+P` with live type-to-filter, `/board` modal, `Alt+5` Doctor 1-key controls, `Alt+3` Diffs hotkeys).
- **Round 28–31 Resilience, Hardening & First-Run Onboarding:**
  - **Complete CLI `--help` Parity & Migration:** All 5 CLI subcommands and 26 parser flags documented cleanly (`0` feature-lock help warnings), plus `teharness migrate-state` and [docs/MACOS.md](docs/MACOS.md).
  - **Empty-State & First-Run Onboarding (GUI & TUI):** Calm 0-lead, 0-CLI, 0-board, and 0-match filter empty states with direct Spawn / TELogins / Clear-Filter CTAs, pixel-audited TUI mouse hitboxes across `80×24`–`144×40`, and WAI-ARIA keyboard-accessible tablet/mobile website with `robots.txt` & `sitemap.xml`.
  - **Crash-Safe Store & Streaming Fidelity:** Atomic previous-good `.bak` (`0600`) backup + durable `.corrupt-*` quarantine recovery (`server/lib/store.mjs`), JSON-semantic `state-diff` parity (`tests/test_store_and_diff_resilience.mjs`), Main & Side Chat scrollback anchoring (`↓ Bottom · End`), selection-safe per-code-block Copy, and Side Chat wide Markdown containment.
  - **API Client, Multi-Line Paste, Non-Blocking CLI Probing & Desktop Containment:** `Retry-After` cooldown & bounded header+body timeout handling in `server/lib/api-client.mjs` (`tests/test_api_client_hardening.mjs`), multi-line bracketed paste `+N lines` badge & `Alt+A` inline toasts in TUI, non-blocking `PATH`-keyed TTL cached CLI detection in `server/lib/telogins-local.mjs` (`tests/test_cli_detect_nonblocking.mjs`), portable local-disk `NPM_BIN` resolution in preflight/staging scripts, and strict same-origin navigation containment + POSIX signal cleanup + renderer crash-backoff in `desktop/teharness-window.js`.
- **Unattended Reliability, Clean `--live` Fresh Start & Packaging Hardening:**
  - **Unattended Execution Engine:** Durable per-lead FIFO message queues with idempotent send receipts (`HTTP 202` queued while busy), crash-safe restart recovery & orphan-reaping CLI process journal (`server/lib/restart-recovery.mjs`, `server/lib/cli-process-journal.mjs`), progress-aware watchdog & Away Digest (`server/lib/lead-watchdog.mjs`, `server/lib/away-digest.mjs`), scoped in-turn `teharness worker` delegation (`bin/worker-command.mjs`, `server/lib/worker-delegation.mjs`), automatic subscription-limit continuation (`server/lib/subscription-continuation.mjs`), CPU resource admission & remote SSH computer leases (`server/lib/resource-admission.mjs`, `server/lib/remote-lease.mjs`), and bounded fail-closed approval timeouts (`server/lib/approvals.mjs`).
  - **Clean `--live` Fresh-Start Onboarding:** Fresh `live-cli` hubs now start clean with `0` leads, `0` fake running workers, empty board/workspaces, and `$0.00 / 0% / 1.00×` real metrics (while `preview` mode stays richly seeded for demos and screenshot verification); empty `--live` state reloads cleanly across restarts without corrupt quarantine, and `teharness run --live` auto-spawns a fresh `CLI Run` lead when no leads exist yet.
  - **Release File-Mode Guard:** Added a world-readable (`(mode & 0o444) === 0o444`) and owner-writable check over all `npm pack --dry-run` entries in `scripts/release-preflight.sh` so restrictive `0400`/`0444` modes can never enter a release tarball.
- **Source-Available Packaging (`FSL-1.1-MIT`), Automated Site Screenshots & Clean-Room Release Packager:**
  - `FSL-1.1-MIT` `LICENSE` (for TEHarness, bundled Fleet V6 runtime, and TEVault; bundled ToolsEngine remains MIT), `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `docs/ARCHITECTURE.md`, `docs/COMPUTERS.md`, `docs/WINDOWS.md`, `docs/ROLLOUT-CHECKLIST.md`, `.gitignore`, isolated `site-preview/` (excluded from npm builds), and executable `scripts/release-preflight.sh`.
  - Automated current-build screenshot capture (`npm run site:shots` / `scripts/refresh-site-shots.mjs` + `tests/test_site_shots.mjs`) maintaining SHA-256 verified `site-preview/assets/shots/shots-manifest.json` (checked by `scripts/release-preflight.sh`).
  - Offline clean-room release packager (`scripts/stage-release.sh`): enforces all pre-pack gates, produces the npm tarball + `SHA256SUMS.txt` + `RELEASE-MANIFEST.json`, and verifies a real global install + live hub + `teharness run` smoke test in a throwaway prefix.
