# TEHarness

**Source-Available Multi-Lead Terminal Agent Harness** — launch a native 24-bit Terminal UI (`teharness`) or the matching modern 1:1 desktop/browser app window (`teharness app`) to steer your own frontier CLIs, API keys, and local or rented GPUs side-by-side — with **TESolo** (`tesolo`) and unified **Instance Manager** (`instance-manager` / `te-instance-manager`) built in, live tool-call traces, real conversation forking, bundled Fleet V6 + TEVault + ToolsEngine, multi-computer workspaces, and optional hosted **TE Orchestrator (`TE Orch`)** routing.

[![License: FSL-1.1-MIT](https://img.shields.io/badge/License-FSL--1.1--MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](package.json)
[![Dependencies: Zero](https://img.shields.io/badge/Dependencies-0%20runtime-ffffff.svg)](package.json)

One install gives you `teharness`, `tesolo`, `instance-manager`, and `te-instance-manager`. The bundled Fleet V6 hub requires Node.js 22.19 or later (standalone archives bundle Node.js `24.22.1`); bundled `tesolo` and `instance-manager` use Python 3.10+ (auto-detected, skipping macOS Xcode and Windows Store stubs).

## 30-Second Quickstart

**Platforms:** **macOS** (Apple Silicon & Intel), **Windows** (x64), and **Linux** (x64). Standalone archives bundle Node.js `24.22.1` (zero Node prerequisites); npm installs use Node.js `>= 20` (`>= 22.19` for the bundled Fleet V6 hub) with zero external runtime npm dependencies.

### macOS (Apple Silicon & Intel) and Linux — Recommended Standalone Installer

Bundles Node.js `24.22.1`, verifies `SHA256SUMS.txt`, and installs `teharness`, `tesolo`, `instance-manager`, and `te-instance-manager`:

```bash
curl -fsSL https://toolsenabled.ai/install.sh | sh
teharness
```

```bash
# Or via Homebrew (macOS & Linux — installs Node 24 + Python 3.13 automatically)
brew install toolsenabled/tap/teharness
teharness
```

### Windows x64 — PowerShell (Authenticode-Verified Installer)

The first check verifies the ToolsEnabled, Inc. Authenticode signature; the installer then verifies the archive SHA-256 hash and installs `teharness`, `tesolo`, `instance-manager`, and `te-instance-manager`:

```powershell
$p = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + ".ps1")
Invoke-WebRequest -UseBasicParsing https://toolsenabled.ai/install.ps1 -OutFile $p
if ((Get-AuthenticodeSignature $p).Status -ne "Valid") { throw "Invalid installer signature" }
& $p -Version 0.4.1
teharness
```

### Universal npm Tarball (macOS, Windows & Linux)

```bash
npm install -g https://github.com/ToolsEnabled/teharness/releases/download/v0.4.1/toolsenabled-teharness-0.4.1.tgz
teharness

# Open the modern 1:1 desktop/browser app window (same screen, keys, and mouse)
teharness app

# Launch the bundled single-folder agent harness (TESolo)
tesolo

# Launch the unified GPU & compute manager (Instance Manager)
instance-manager

# Try the safe preview sandbox first (seeded demo leads, zero CLI quota spend)
teharness --preview

# Check Node, Python, local CLIs, git worktrees & Autonomous Doctor health
teharness doctor
```

Direct standalone downloads (with `SHA256SUMS.txt`) are also available for **macOS Apple Silicon (`arm64`)**, **macOS Intel (`x64`)**, **Windows x64 Portable (`.zip`)**, **Linux x64 (`.tar.gz`)**, and the universal **`.tgz`** tarball. See the [macOS guide](docs/MACOS.md) and [Windows instructions](docs/WINDOWS.md).

- **Live-First Terminal UI & Modern 1:1 App Window:** Running bare `teharness` (or `teharness tui`) in an interactive terminal automatically starts or attaches to the local hub in clean **`live-cli`** mode — zero fake demo leads, zero fake running workers, and `$0.00` real metrics — ready for your installed CLIs (`claude`, `codex`, `agy`, `grok`, `gemini`), API keys, or local/rented GPUs. Run `teharness app` to open the exact same live 24-bit interface in a dedicated desktop/browser window (`web/window.js`) with crisp vector box drawing, mouse, clipboard, and reconnect recovery. Pass `--preview` anytime for a seeded sandbox with zero quota spend, or `--no-tui` / `teharness serve` for the headless hub.
- **One-Shot Scripting:** `teharness run "Summarize uncommitted changes" --live` executes a single turn against a running or ephemeral hub (auto-spawning a lead if the hub has none) and prints the answer (supports `--url`, `--lead`, `--provider`, `--model`, `--mode`, `--effort`, `--live`, `--preview`, `--timeout`, `--json`).
- **Windows x64:** Install the release tarball with `npm.cmd` and run `teharness.cmd`, `tesolo.cmd`, or `instance-manager.cmd`. See the [Windows install instructions](docs/WINDOWS.md).

> **License & release status:** TEHarness (including bundled **TESolo**, **Instance Manager**, **Fleet V6** runtime, **TEVault**, and **Screen Control**) is source-available under [FSL-1.1-MIT](LICENSE) — free for individuals and companies to install, run, modify, and self-host, with a 2-year conversion to MIT; only competing commercial products or hosted services are restricted. Bundled ToolsEngine, Knowledge, and FRA core remain MIT. Find signed Windows launchers, standalone archives, and checksums in [GitHub Releases](https://github.com/ToolsEnabled/teharness/releases).

---

## Why TEHarness?

**TEHarness** gives you one fast, dependency-free local hub (`server/teharness-server.mjs`) paired with a native 24-bit **TEHarness Terminal UI** (`tui/teharness-tui.mjs`), its matching **modern 1:1 app window** (`teharness app`, `web/window.js`), bundled **TESolo** (`tesolo/`), and unified **Instance Manager** (`instance-manager/`), synced in real time over SSE:

- **TESolo Built In (`tesolo`):** TEHarness and **TESolo** ship as one unified program. Launch `tesolo` for a fast, single-folder local coding agent backed by your own NVIDIA GPU, a rented cloud GPU, or your existing Claude Code, Codex, Gemini, or Grok CLIs — or dock and detach live TESolo sessions straight into TEHarness (`/dock-TEHarness`, `/detach-TEHarness`, `/join-TEHarness`).
- **Unified Instance Manager Built In (`instance-manager` / `te-instance-manager`):** Manage local GPUs (NVIDIA, AMD ROCm/Vulkan, and Apple Silicon Metal), cloud rentals (Nebius and Vast.ai Secure Cloud with live pricing and safety confirmations before stopping), Colab runtimes, and optional generic HPC/SLURM targets directly inside TEHarness's embedded **Instances** tab or from your terminal (`instance-manager`). Includes RAM KV-cache headroom controls, truthful live model/slot introspection from the running server, and single-window **TE Orch** full-GPU zero-options setup.
- **Direct Multi-Lead Workspace Sidebar & Dynamic Vendor Model Lists:** Organize leads by real local or remote workspaces with instant filtering and exact Vendor + Model selectors. TEHarness queries your installed vendor CLIs dynamically so new Claude, Codex, Antigravity/Gemini, and Grok models appear automatically alongside **TE Orchestrator (`TE Orch`)**, **TE Instance Manager**, **Any OpenAI/Anthropic API Key**, and **Any Custom CLI** (`models.json` customizable).
- **ONE Full-Height Side Chat:** Pop any second lead into a dedicated, full-height Side Chat (`Tab` or `Alt+V`) so you can steer two parallel leads side-by-side without losing context or tab-hopping.
- **Rich Terminal Markdown, Live Tool-Call Traces & Mid-Turn Steering:** Inspect streaming reasoning and tool executions cleanly in your terminal or app window — rich Markdown tables and clickable links, `Ctrl+O` / `/trace` inline tool-call expansion, `Alt+C` / `/copy` OSC-52 clipboard copy across SSH, instant mid-turn steering and queue landing across local models and vendor CLIs, `↑` inline editing of queued follow-up prompts, `/pause` & `/unpause` turn suspension, and `/delay` one-shot scheduled prompts.
- **Real Conversation Forking (`Alt+F` / `/fork`):** Fork any conversation at any point into Main or Side Chat (`/fork --side`) — including cross-vendor handoff to continue the exact same context on another provider.
- **Unmodified Official CLIs from `PATH` — Never Extracts or Proxies OAuth Tokens:** TEHarness spawns your unmodified installed `claude`, `codex`, `agy`, and `grok` CLIs directly from `PATH` under your own local sessions (or lets you plug in custom CLIs and API keys). Zero credential extraction, zero token proxying, and zero ToolsEnabled phone-home requests in the default **`Direct CLIs`** local mode.
- **5 Fleet V6 Modes, Provider Fast Tiers & Vendor-Accurate Efforts:** Tune bundled **Fleet V6** (`Off | Native | Twin | Standard | Efficient-Fast | Max-Ship`, plus per-lead `/fleet <N>f` numeric caps and deterministic Fleet hooks), toggle conditional **`/fast` & `/ultrafast`** tiers (only shown on models that support them), steer active turns mid-flight (`Enter` to steer, `Alt+Q` to queue, `↑/↓` in-place queue editing), and step vendor-accurate per-model effort levels (`Alt+↑/↓`).
- **Bundled TEVault, Inline Opaque Cards, Computer Card & Passkey Sharing:** Encrypted local `vault.enc` with OS Keychain/DPAPI or `0600` file key custody and inline `[TEVault login: ...]` / ```` ```tevault-card ```` opaque capture directly inside chat (values never touch transcripts or models), operator-triggered ordinary Firefox Computer cards (`/computer`), and cross-device Linux FIDO2 Passkey sharing (`/passkey`, `--share-passkey`) with privacy-preserving RP-ID touch cues.
- **Local-TUI-over-Remote-Hub & Multi-Computer Workspaces:** Attach a zero-lag local Terminal UI or app window to a remote hub over SSH (`--ssh`) or sealed ToolsEnabled Connect (`teharness connect` / `/connect`), run direct leads and Fleet workers across Linux, macOS, and Windows workstations (`docs/COMPUTERS.md`), inspect live per-computer RAM/CPU/disk telemetry, and toggle `Work <-> Viewer only` roles live.
- **Local-Only TELogins, Crash-Safe Store & Privacy-First Default:** Non-blocking, `PATH`-keyed cached CLI detection (survives slow FUSE/NFS mounts without freezing the hub), TELogins priority reordering (`[/]` in TUI), and atomic `0600` state persistence with previous-good `.bak` recovery and `.corrupt-*` quarantine (`server/lib/store.mjs`). By default, TEHarness makes **zero** ToolsEnabled phone-home requests — your CLIs and local GPUs connect directly under your own sessions.
- **Unified Multi-Computer Workspaces & Guarded Git Worktrees:** Add remote Linux/macOS/Windows boxes over SSH or Connect ([docs/COMPUTERS.md](docs/COMPUTERS.md)) with zero credential copying, inspect live `.env`-fenced git diffs (`Alt+3`), spawn isolated `.teharness-wt-*` sibling worktrees, and stage PRs locally without auto-pushing.
- **3-Role Autonomous Doctor (`Alt+5` / `/doctor`) & Direct Multi-Lead Control:** Keep direct control over every lead, backed by an always-on 3-role local Doctor (`Lead Doctor`, `TELogins Route Watchdog`, `Runtime & Store Guard`) enforcing strong current-gen tiers with zero silent downgrades, model-server restart patience, and progress-aware stall protection.
- **Unattended Reliability & In-Turn Worker Delegation:** Built for long-running unattended workspaces — durable FIFO per-lead message queues with idempotent send receipts (`HTTP 202` queued while busy), crash-safe restart recovery & orphan-reaping CLI process journal (`restart-recovery.mjs`, `cli-process-journal.mjs`), progress-aware watchdog & Away Digest (`lead-watchdog.mjs`, `away-digest.mjs`), scoped in-turn `teharness worker` delegation (`bin/worker-command.mjs`, `worker-delegation.mjs`), automatic subscription-limit continuation (`subscription-continuation.mjs`), CPU resource admission & remote SSH leases (`resource-admission.mjs`, `remote-lease.mjs`), and fail-closed approval timeouts (`approvals.mjs`).
- **Optional Hosted TE Orchestrator (`TE Orch`):** Opt in anytime via TELogins (`Alt+O`) to connect the thin, metadata-only client (`server/lib/te-orch/`) to **`https://toolsenabled.ai/api/v1/te-orch`** using a ToolsEnabled account API key (`https://toolsenabled.ai/account/`). `TE Orch` routes across `Frontier`, `Local`, or `Mixed` pools using strictly non-sensitive metadata (available providers, models, efforts, mode, prompt length — zero prompt text, code, file paths, or account IDs) with a 1.5s bounded timeout and automatic fail-open local fallback.

---

## Common CLI Commands

```bash
# Launch the 24-bit Terminal UI (auto-starts or attaches local hub in live-cli mode)
teharness

# Open the same live 24-bit interface in its own modern 1:1 desktop/browser window
teharness app

# Launch the bundled single-folder agent harness (TESolo)
tesolo

# Manage local GPUs, cloud rentals, Colab, and HPC targets (Instance Manager)
instance-manager
te-instance-manager --help

# Launch the Terminal UI in safe preview sandbox mode (zero CLI quota spend)
teharness --preview

# Launch the Terminal UI explicitly or attach to an existing hub URL
teharness tui
teharness tui --url http://127.0.0.1:45280

# Start the foreground REST + SSE hub without launching the Terminal UI
teharness --no-tui --live
teharness serve --host 127.0.0.1 --port 45280 --live

# Run a one-shot prompt from any script or terminal
teharness run "Audit auth middleware for missing rate limits" --live
teharness run "Verify health" --url http://127.0.0.1:45280 --timeout 20 --json

# Inspect a single lead or the shared cross-lead board over REST
curl -s http://127.0.0.1:45280/api/leads/lead-api
curl -s http://127.0.0.1:45280/api/board

# Check Node, Python, git worktrees, detected local CLIs, TELogins & Autonomous Doctor
teharness doctor
teharness doctor --diagnose --json
teharness doctor --wake --escalate

# Show scoped in-turn worker delegation commands (used inside active Work lead turns)
teharness worker --help
```

*(From a local clone, use `npm run tui`, `npm start`, `npm run doctor`, `npm run check`, `npm test`, `bash scripts/stage-release.sh`, or `node bin/teharness.mjs`.)*

---

## Architecture Boundary

TEHarness maintains a strict boundary between the source-available (`FSL-1.1-MIT`) local harness running on your machine (including bundled **TESolo** and **Instance Manager**) and the optional hosted **TE Orchestrator (`TE Orch`)** API behind `https://toolsenabled.ai/api/v1/te-orch`:

```mermaid
flowchart LR
    subgraph SourceAvailable["TEHarness + TESolo + Instance Manager (Local · FSL-1.1-MIT)"]
        TUI["TEHarness 24-bit TUI & 1:1 App Window (tui/teharness-tui.mjs · web/window.js)"]
        SOLO["Bundled TESolo Single-Folder Harness (tesolo/)"]
        IM["Bundled Instance Manager (instance-manager/)"]
        SRV["Local REST + SSE Hub (server/teharness-server.mjs)"]
        DOC["3-Role Autonomous Doctor (doctor-engine.mjs)"]
        TL["Local TELogins (Priority · Load Balance · Custom CLI / BYOK)"]
        FX["Checked f(x) Contract Client & Thin TE Orch Client"]
        WT["Guarded Git Worktrees, Live Diffs & Multi-Computer SSH/Connect"]
        CLIS["Direct Local / SSH CLIs, BYOK Keys & Local/Rented GPUs"]
        TUI <--> SRV
        SOLO <--> SRV
        IM <--> SRV
        SRV --> DOC
        SRV --> TL
        SRV --> FX
        SRV --> WT
        TL --> CLIS
        IM --> CLIS
    end

    subgraph Hosted["Optional Hosted Service Boundary (https://toolsenabled.ai/api/v1/te-orch)"]
        ENGINE["TE Orchestrator (TE Orch) API"]
    end

    FX -->|"Opt-In Metadata-Only Hook (/decide · /health)"| ENGINE
```

1. **Source-Available TEHarness (this repo, `FSL-1.1-MIT`, converts to MIT after 2 years):**
   - Native 24-bit **TEHarness Terminal UI** (`tui/teharness-tui.mjs`), matching modern 1:1 **App Window** (`teharness app`, `web/window.js`), and local REST + SSE hub (`server/teharness-server.mjs`)
   - Bundled **TESolo** (`tesolo/`, `bin/tesolo.mjs`) and unified **Instance Manager** (`instance-manager/`, `bin/instance-manager.mjs`)
   - Workspace-grouped leads, ONE full-height Side Chat, live tool-call & thinking traces, mid-turn steering & queue landing, `/pause`/`/unpause`, `/delay`, real conversation forking, Fleet V6 (`Off | Native | Twin | Standard | Efficient-Fast | Max-Ship`), and conditional provider Fast/Ultrafast tiers
   - Local-only TELogins (priority reorder, load balancing, Custom CLI & OpenAI/Anthropic BYOK) with zero phone-home default
   - Unified Multi-Computer SSH & Connect workspaces ([docs/COMPUTERS.md](docs/COMPUTERS.md)), guarded git worktrees, crash-safe atomic store (`server/lib/store.mjs`), unattended reliability engine, 3-Role Autonomous Doctor (`server/lib/doctor-engine.mjs`), checked `f(x)` contract client, and thin metadata-only `TE Orch` client (`server/lib/te-orch/`)
2. **Optional Hosted TE Orchestrator (`https://toolsenabled.ai/api/v1/te-orch`):**
   - `TE Orch` hosted metadata-only routing API (`/decide`, `/health`)
   - Authenticated with a ToolsEnabled account API key (`https://toolsenabled.ai/account/`) while keeping server-side orchestration internals and proprietary weights strictly server-side

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/COMPUTERS.md](docs/COMPUTERS.md), [docs/MACOS.md](docs/MACOS.md), [docs/WINDOWS.md](docs/WINDOWS.md), [docs/WORKSPACE-ISOLATION.md](docs/WORKSPACE-ISOLATION.md), and [docs/ROLLOUT-CHECKLIST.md](docs/ROLLOUT-CHECKLIST.md).

---

## Design: Collective Intelligence

Every surface across **TEHarness TUI** and **TEHarness App** follows one visual rule:

> **A hue is one mind; white light (dark) / black ink (light) is the collective.**

- **Four Frontier Mind Hues + Collective Sum:** Each model family carries exactly one hue on its dot, wavefront, and row marker — Claude (`#ff9254` / `#d9622b`), Codex (`#48e09e` / `#0f9d6b`), Antigravity (`#569cff` / `#2b6fe0`), and Grok (`#b67cff` / `#7c3aed`), with **TE Orch** as their collective sum (`#ffffff` dark / `#0c0c0e` light). Only **amber** ("needs you") and **rose** ("failed") carry status color; passed checks and verified collective receipts render **white (lit)** / **black ink**.
- **Zero-Dep Braille Collective Field:** In `tui/teharness-tui.mjs`, the Hero view (`Alt+6`) renders a zero-dependency wave-interference lattice in **Unicode Braille** (`2×4` dots per cell, `wcwidth = 1`) only while Hero is open.
- **4×4 Quorum Verifier Glyph:** Checked receipts render a 16-dot 4×4 quorum grid (`16 of 16 checks passed`).

---

## Autonomous Doctor Supervisor (3-Role Rollout Architecture)

TEHarness ships with an always-on, crash-safe **Autonomous Doctor** (`server/lib/doctor-engine.mjs`) enabled by default with three non-overlapping roles and explicit hard boundaries:

| Role ID | Title | Responsibility | Hard Boundaries |
| --- | --- | --- | --- |
| `lead-doctor` | **Lead Doctor & Big Brother** | Detects genuinely silent/hung Lead turns via progress inactivity (`lastActivityAt`), tracks stale asks & failed workers, respects restarting model servers, and runs bounded strong-tier CLI escalation (`--escalate`). | Never interrupts a healthy actively-streaming Lead turn; never restarts paused or manually stopped leads; never downgrades model tiers; never deletes user files or rewrites git history. |
| `route-doctor` | **TELogins Route & Driver Watchdog** | Verifies Local TELogins CLI drivers (`claude`, `codex`, `antigravity`, `grok`), enforces current-generation strong model tiers, manages limit-aware cooldown circuit-breakers + automatic failover, and suppresses single-provider noise when another healthy provider exists. | Never reads/prints OAuth tokens or API keys; never mutates CLI login files; refuses legacy or worker-only models. |
| `host-doctor` | **Runtime & Store Integrity Guard** | Checks crash-safe atomic store durability, host memory/CPU margins, and persists Doctor journal, stats, and cooldowns across restarts. | Never monitors, alerts on, moves, or deletes user disk space unless `storageOffloadEnabled` is explicitly turned ON; zero cloud/workstation dependencies. |

- **Strong TELogins Model Tiers**: the newest leading model that each vendor offers, at `xhigh` — legacy and worker-only models are rejected automatically with zero silent downgrades.
- **Control Surfaces**: `GET /api/doctor`, `POST /api/doctor/diagnose`, `POST /api/doctor/wake` (`{ escalate }`), `POST /api/doctor/policy`, `POST /api/doctor/clear-cooldowns`, CLI `teharness doctor [--diagnose] [--wake] [--escalate] [--provider <name>] [--clear-cooldowns] [--json]`, and TUI `/doctor` + `System` view (`Alt+5`).

---

## Keyboard Shortcuts

In the chat, type `/sign-in sign me in to Cloudflare` to name a site. If you’re already discussing the site, type `/sign-in sign me in`. Each command uses the conversation where you send it, including Side Chat.

### TEHarness Terminal UI & App Window (`teharness` / `teharness app`)

| Shortcut / Command | Action |
| --- | --- |
| `↑` / `↓` | Edit queued prompts or recall prompt history |
| `Shift+↑` / `Shift+↓` | Walk the sidebar leads |
| `Shift+←` / `Shift+→` | Walk the top tabs and the open Side Chat |
| `Alt+←` / `Alt+→` | Select text in the message box, letter by letter from the cursor |
| `Shift+Alt+←` / `Shift+Alt+→` | Step backward / forward through the lead's Fleet modes |
| `Alt+↑` / `Alt+↓` | Raise or lower the focused lead's effort |
| `/fleet 12f` | Set a maximum of 12 Fleet agents for the focused lead (use `/fleet auto` for dynamic `f(x)` sizing) |
| `/pause` / `/unpause` | Suspend a lead mid-turn (stopping its running workers and deferring queues/loops) and resume cleanly later |
| `/delay <m> <prompt>` | Arm a one-shot delayed prompt (e.g. `/delay 15m run full test suite`; `/delay status` or `/delay cancel`) |
| `Tab` / `Alt+W` | Pop out / toggle focus between Main Chat and Side Chat |
| `Ctrl+B` / `Alt+B` / `Alt+L` | Toggle left workspace & leads sidebar |
| `Alt+V` / `Ctrl+\` | Toggle full-height **Side Chat** |
| `Ctrl+O` / `/trace` | Expand / collapse live tool-call & thinking trace |
| `Alt+F` / `/fork` *(or `/fork --side`)* | Fork active conversation (into Main or Side Chat, optional cross-vendor handoff) |
| `Alt+C` / `/copy` | Copy last reply (or active diff in Diffs view) via cross-SSH OSC-52 clipboard |
| `F2` / `/select` | Toggle mouse-select mode for native terminal text selection |
| `Alt+X` / `/close` | Close active lead (protects the last remaining lead) |
| `Alt+A` | Open **Local TELogins** modal (`[/]` reorder priority, load balancing, API keys) |
| `Alt+M` | Open **Model Picker** (live vendor lists, TE Orch, TE Instance Manager, type-to-filter search) |
| `Alt+N` | Spawn a new direct lead (choose workspace, computer, vendor, model) |
| `Alt+O` | Open Quota Saver & Routing settings (TE Orch on/off, `t(x)` preset, Fleet cap `f`) |
| `Alt+,` | Open **Settings** modal |
| `Alt+1` .. `Alt+8` | Switch views (`1` Leads · `2` Workers · `3` Diffs · `4` Offload · `5` System & Doctor · `6` Hero · `7` Instances · `8` ToolBuilder) |
| `Alt+?` | Open Keyboard Help overlay |
| `/` / `Ctrl+P` | Open Action Menu / filterable Command Palette (`/board`, `/theme dark\|light`, `/doctor`, `/pause`, `/delay`, `/stop`, `/fork`, `/trace`, `/copy`, `/select`, `/queue`) |
| `Alt+3` Diffs keys | `↑`/`↓` file · `y` copy diff (OSC-52) · `w` create worktree · `p` stage PR |
| `Alt+5` Doctor keys | `w` wake · `d` diagnose · `c` clear cooldowns · `a` toggle auto-heal · `p` pause/resume |
| `Ctrl+C` / `Esc` | Stop the active turn and stay in chat (`Esc` closes an open selector or dialog first) |
| `Ctrl+Shift+C` | Copy selected text from chat or the `/messages` selector (`Enter` also copies in `/messages`) |
| `Ctrl+V` *(+ `Ctrl+Shift+V` in TUI)* | Paste into the composer |
| `/quit` *(+ `Ctrl+Esc` where sent)* | Exit TEHarness cleanly |

*(SGR mouse clicks, drag-to-scroll selection, and scroll wheel are supported across rails, tabs, Doctor controls, worker DAG rows, Instances, and Side Chat.)*

---

## Security & Local Credentials

Your subscriptions stay on your machine:

- **`Direct CLIs` by default:** Zero ToolsEnabled phone-home requests while your local CLIs and local/rented GPUs connect directly under your own sessions.
- **Zero server-side credential pooling:** Consumer CLIs run locally under your own active sessions (`shell: false`, scrubbed environment); remote SSH computers run via `ssh -T -o BatchMode=yes -o ForwardAgent=no` with zero credential copying.
- **No OAuth cache scraping:** TELogins checks `PATH` availability and read-only `--version` only.
- **Masked local key storage:** Optional API keys are stored only in local state (`0600` on POSIX / user ACL on Windows) and masked on every read surface; `.env` and secret files are fenced out of live git diffs and worktrees.

Read [SECURITY.md](SECURITY.md) for full details and responsible disclosure (`security@toolsenabled.ai`).

---

## Published Research

TEHarness's checked-contract and mediation architecture builds on the following publicly released preprints:

- **TEAA:** [Zenodo 23757776](https://zenodo.org/records/23757776)
- **f(x):** [Zenodo 23757785](https://zenodo.org/records/23757785)
- **Head Gasket Bench:** [Zenodo 23439764](https://zenodo.org/records/23439764)
- **Byte-Interval Mediation:** [Zenodo 23439871](https://zenodo.org/records/23439871)

---

## Contributing & License

- Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and run `bash scripts/release-preflight.sh` (or `bash scripts/stage-release.sh` for an offline clean-room tarball + install check) before submitting a PR.
- Release rollout steps are documented in [docs/ROLLOUT-CHECKLIST.md](docs/ROLLOUT-CHECKLIST.md).
- Release history is tracked in [CHANGELOG.md](CHANGELOG.md).
- Licensed under the [Functional Source License, Version 1.1, MIT Future License (FSL-1.1-MIT)](LICENSE) (converts to MIT after 2 years; bundled ToolsEngine, Knowledge, and FRA core remain MIT).

### Interactive Firefox handoffs

When a website needs a person's input, run `teharness computer prepare https://example.org/` on the workspace host and place the returned card on the last line of the assistant reply. Preparing the card saves the request. The operator chooses **Open Firefox** in the main or side conversation, or types `/computer` in the active chat. Opening the card brings up a Firefox window on the terminal device. The framed viewer carries the keyboard, pointer and screen of the workspace's ordinary Firefox over a private desktop connection.

The Linux host uses a systemd user session, Python 3, Firefox, TigerVNC's Xtigervnc, XFCE (xfwm4, xfsettingsd and xfce4-panel), xauth, xdpyinfo, xprop, xhost, xsetroot, wmctrl, socat and dbus-run-session. A local terminal connects directly. For a separate viewer device, put the workspace host's SSH alias in `~/.config/teharness/computer-host` on that device and configure key-based SSH and a verified host key. Install TEHarness on both. Firefox data persists across handoffs in a per-workspace profile. A host can select its existing Firefox profile by name in `~/.config/teharness/computer-firefox-profile`. Close the hosted Firefox window to release its profile, or run `teharness computer close ID` on the host to end or cancel that handoff.

When the terminal itself runs inside an SSH login, pair its client address with a trusted SSH alias in the workspace host's `~/.config/teharness/computer-viewers.json`, for example `{"192.0.2.10":"my-terminal"}`. The terminal can then open the packaged `teharness-view` on that client. Run `teharness-view --check` from the same terminal to verify the configured graphical session and Firefox installation without opening a window.

For private answers that can be entered in the terminal, use the existing TEVault card template. Customize the title, site and fields for each task. The values go directly to encrypted TEVault.

```tevault-card
{"title":"Application details","site":"example.org","kind":"answers","fields":[{"key":"reference","label":"Private reference","type":"secret"},{"key":"delivery","label":"Delivery preference","type":"select","options":["Email","Phone"]}]}
```

**Where the TEVault key lives.** A new vault keeps its encryption key in the operating system's credential store on macOS (login Keychain) and Windows (DPAPI, bound to your Windows account) when that store answers without a prompt. Otherwise, and by default on Linux, the key is `vault.key` (mode 0600) beside `vault.enc`: agents reach TEVault headless over SSH, where the Linux Secret Service is usually locked, and a key held there would make the vault unreadable to them until someone signs in to the desktop. To use the Secret Service (GNOME Keyring, KWallet) on Linux anyway, set `TEVAULT_KEY_STORE=os` before the first use, or move an existing key:

```bash
teharness vault key-store status          # where the key is (never prints it)
teharness vault key-store migrate --to os # or --to file; add --vault-dir <dir> for another vault
```

A migration copies the key, proves the vault opens with the copy, and only then removes the old one; if anything fails, nothing changes. When the OS store is locked or missing the key, TEVault reports it (`VAULT_KEYSTORE_LOCKED`) and never creates a new key over existing records. `TEVAULT_KEY_STORE=file` keeps keys in files everywhere. A key file that other OS users can read is refused until you run `chmod 600` on it (replace the key if others could have copied it).
