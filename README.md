# TEHarness

**Source-Available Multi-Lead Terminal Agent Harness** — launch a native 24-bit Terminal UI straight from your shell to steer your own frontier CLIs and API keys side-by-side with live tool-call traces, real conversation forking, bundled Fleet V6 + TEVault + ToolsEngine, unified multi-computer workspaces, and optional hosted **TECI** offload.

[![License: FSL-1.1-MIT](https://img.shields.io/badge/License-FSL--1.1--MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](package.json)
[![Dependencies: Zero](https://img.shields.io/badge/Dependencies-0%20runtime-ffffff.svg)](package.json)

The bundled Fleet V6 hub requires Node.js 22.19 or later.

## 30-Second Quickstart

**Platforms:** **macOS** (Apple Silicon & Intel), **Windows** (x64), and **Linux** (x64). Standalone archives bundle Node.js `24.22.1` (zero prerequisites); npm installs use Node.js `>= 20` (`>= 22.19` for the bundled Fleet V6 hub) with zero external runtime npm dependencies.

```bash
# macOS (Apple Silicon & Intel) & Linux — zero-prerequisite standalone install (bundles Node 24.22.1, verifies SHA-256)
curl -fsSL https://toolsenabled.ai/install.sh | sh
teharness
```

On Windows x64, run these commands in PowerShell. The first check verifies the installer signature. The installer then checks the archive’s SHA-256 hash.

```powershell
$p = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + ".ps1")
Invoke-WebRequest -UseBasicParsing https://toolsenabled.ai/install.ps1 -OutFile $p
if ((Get-AuthenticodeSignature $p).Status -ne "Valid") { throw "Invalid installer signature" }
& $p -Version 0.3.1
teharness
```

```bash
# Or via Homebrew (macOS / Linux)
brew install toolsenabled/tap/teharness

# Or via npm (macOS, Linux & Windows)
npm install -g https://github.com/ToolsEnabled/teharness/releases/download/v0.3.1/toolsenabled-teharness-0.3.1.tgz
teharness

# Try the safe preview sandbox first (seeded demo leads, zero CLI quota spend)
teharness --preview

# Check Node, local CLIs, git worktrees & Autonomous Doctor health
teharness doctor
```

Direct standalone downloads (with `SHA256SUMS.txt`) are also available for **macOS Apple Silicon (`arm64`)**, **macOS Intel (`x64`)**, **Windows x64 Portable (`.zip`)**, **Linux x64 (`.tar.gz`)**, and the universal **`.tgz`** tarball. See the [macOS guide](docs/MACOS.md) and [Windows instructions](docs/WINDOWS.md).

- **Live-First Terminal UI vs. Safe `--preview` Sandbox:** Running bare `teharness` (or `teharness tui`) in an interactive terminal automatically starts or attaches to the local hub in clean **`live-cli`** mode — zero fake demo leads, zero fake running workers, and `$0.00` real metrics — ready for your own installed CLIs (`claude`, `codex`, `agy`, `grok`, `gemini`) or API keys. Pass `--preview` (or `TEHARNESS_EXEC_MODE=preview`) anytime to explore a seeded local sandbox with zero CLI quota spend, or `--no-tui` / `teharness serve` to run the headless hub without opening the Terminal UI.
- **One-Shot Scripting:** `teharness run "Summarize uncommitted changes" --live` executes a single turn against a running or ephemeral hub (auto-spawning a lead if the hub has none) and prints the answer (supports `--url`, `--lead`, `--provider`, `--model`, `--mode`, `--effort`, `--live`, `--preview`, `--timeout`, `--json`).
- **Windows x64:** Install the release tarball with `npm.cmd` and run `teharness.cmd`. See the [Windows install instructions](docs/WINDOWS.md).

> **License & release status:** TEHarness (including bundled Fleet V6 runtime and TEVault) is source-available under [FSL-1.1-MIT](LICENSE) — free for individuals and companies to install, run, modify, and self-host, with a 2-year conversion to MIT; only competing commercial products or hosted services are restricted. Bundled ToolsEngine remains MIT. Find signed Windows launchers, standalone archives, and checksums in [GitHub Releases](https://github.com/ToolsEnabled/teharness/releases).

---

## Why TEHarness?

**TEHarness** gives you one fast, dependency-free local hub (`server/teharness-server.mjs`) paired with a native 24-bit **TEHarness Terminal UI** (`tui/teharness-tui.mjs`), synced in real time over SSE:

- **Direct Multi-Lead Workspace Sidebar & Current-Gen Models:** Organize leads by real local or remote workspaces with instant filtering and exact Vendor + Model selectors. The list follows the vendors' own programs, so new Claude, GPT, Gemini and Grok models appear by themselves, next to **`TECI 1`** — plus **Any OpenAI/Anthropic API Key** and **Any Custom CLI** (`models.json` customizable).
- **ONE Full-Height Side Chat:** Pop any second lead into a dedicated, full-height Side Chat (`Tab` or `Alt+V`) so you can steer two parallel leads side-by-side without losing context or tab-hopping.
- **Rich Terminal Markdown, Live Tool-Call Traces & Queued-Message Editing:** Inspect streaming reasoning and tool executions cleanly in your terminal — rich Markdown tables and clickable links, `Ctrl+O` / `/trace` inline tool-call expansion, `Alt+C` / `/copy` OSC-52 clipboard copy across SSH, and `↑` inline editing of queued follow-up prompts while a lead is busy.
- **Real Conversation Forking (`Alt+F` / `/fork`):** Fork any conversation at any point into Main or Side Chat (`/fork --side`) — including cross-vendor handoff to continue the exact same context on another provider.
- **Unmodified Official CLIs from `PATH` — Never Extracts or Proxies OAuth Tokens:** TEHarness spawns your unmodified installed `claude`, `codex`, `agy`, and `grok` CLIs directly from `PATH` under your own local sessions (or lets you plug in custom CLIs and API keys). Zero credential extraction, zero token proxying, and zero ToolsEnabled phone-home requests in the default **`Direct CLIs (Hosted TECI Off)`** mode.
- **5 Fleet V6 Modes, Provider Fast Tiers & Vendor-Accurate Efforts:** Tune bundled **Fleet V6** (`Off | Native | Standard | Efficient-Fast | Max-Ship`, plus hub-wide `/fleet <N>f` numeric caps and deterministic Fleet hooks), toggle conditional **`/fast` & `/ultrafast`** tiers (only shown on models that support them), steer active turns mid-flight in chronological bottom order (`Enter` to steer, `Alt+Q` to queue, `↑/↓` in-place queue editing), and step vendor-accurate per-model effort levels (`Alt+←/→`).
- **Bundled TEVault, Inline Opaque Cards, Computer Card & Passkey Sharing:** Encrypted local `vault.enc` with inline `[TEVault login: ...]` / ```` ```tevault-card ```` opaque capture directly inside chat (values never touch transcripts or models), operator-triggered ordinary Firefox Computer cards (`/computer`), and cross-device Linux FIDO2 Passkey sharing (`/passkey`, `--share-passkey`) with privacy-preserving RP-ID touch cues.
- **Local-TUI-over-Remote-Hub & Multi-Computer Workspaces:** Attach a zero-lag local Terminal UI to a remote hub over SSH (`--ssh`) or sealed ToolsEnabled Connect (`teharness connect` / `/connect`), run direct leads and Fleet workers across Linux, macOS, and Windows workstations (`docs/COMPUTERS.md`), inspect live per-computer RAM/CPU/disk telemetry, and toggle `Work <-> Viewer only` roles live.
- **Local-Only TELogins, Crash-Safe Store & `Direct CLIs (Hosted TECI Off)` Privacy:** Non-blocking, `PATH`-keyed cached CLI detection (survives slow FUSE/NFS mounts without freezing the hub), TELogins priority reordering (`[/]` in TUI), and atomic `0600` state persistence with previous-good `.bak` recovery and `.corrupt-*` quarantine (`server/lib/store.mjs`). In **`Direct CLIs (Hosted TECI Off)`** mode (default), TEHarness makes **zero** ToolsEnabled phone-home requests — your CLIs connect directly to their own providers under your active local sessions.
- **Unified Multi-Computer Workspaces & Guarded Git Worktrees:** Add remote Linux/macOS boxes over SSH (`docs/COMPUTERS.md`) with zero credential copying, inspect live `.env`-fenced git diffs (`Alt+3`), spawn isolated `.teharness-wt-*` sibling worktrees, and stage PRs locally without auto-pushing.
- **3-Role Autonomous Doctor (`Alt+5` / `/doctor`) & Direct Multi-Lead Control:** Keep direct control over every lead, backed by an always-on 3-role local Doctor (`Lead Doctor`, `TELogins Route Watchdog`, `Runtime & Store Guard`) enforcing strong current-gen tiers with zero silent downgrades and progress-aware stall protection.
- **Unattended Reliability & In-Turn Worker Delegation:** Built for long-running unattended workspaces — durable FIFO per-lead message queues with idempotent send receipts (`HTTP 202` queued while busy), crash-safe restart recovery & orphan-reaping CLI process journal (`restart-recovery.mjs`, `cli-process-journal.mjs`), progress-aware watchdog & Away Digest (`lead-watchdog.mjs`, `away-digest.mjs`), scoped in-turn `teharness worker` delegation (`bin/worker-command.mjs`, `worker-delegation.mjs`), automatic subscription-limit continuation (`subscription-continuation.mjs`), CPU resource admission & remote SSH leases (`resource-admission.mjs`, `remote-lease.mjs`), and fail-closed approval timeouts (`approvals.mjs`).
- **Optional Hosted TECI Free Research Preview & Real Measured Savings Meter:** Opt in anytime via TELogins (`Alt+O`) or `--teci-api` to offload checkable micro-contracts through **`https://toolsenabled.ai/api/v1/teci`** (free ToolsEnabled account API key at `https://toolsenabled.ai/account/#teci-api`) while checked `f(x)` contract guards fail closed to your frontier leads on high-stakes ops (deploy, auth, billing, secrets, wide refactors). The savings meter starts honestly at **`$0.00 / 0% / 1.00×`** and increments strictly from measured live `/api/v1/teci` responses and real frontier CLI token usage (zero fake seed numbers; preview turns and fallbacks add `$0.00`).

---

## Common CLI Commands

```bash
# Launch the 24-bit Terminal UI (auto-starts or attaches local hub in live-cli mode)
teharness

# Open the same screen in a window of its own instead of a terminal
teharness app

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

# Check Node, git worktrees, detected local CLIs, TELogins & Autonomous Doctor
teharness doctor
teharness doctor --diagnose --json
teharness doctor --wake --escalate

# Show scoped in-turn worker delegation commands (used inside active Work lead turns)
teharness worker --help
```

*(From a local clone, use `npm run tui`, `npm start`, `npm run doctor`, `npm run check`, `npm test`, `bash scripts/stage-release.sh`, or `node bin/teharness.mjs`.)*

---

## Architecture Boundary

TEHarness maintains a strict boundary between the source-available (`FSL-1.1-MIT`) local harness running on your machine and the optional hosted **TECI** model API behind `https://toolsenabled.ai/api/v1/teci`:

```mermaid
flowchart LR
    subgraph SourceAvailable["TEHarness (Local · FSL-1.1-MIT)"]
        TUI["TEHarness Terminal UI (tui/teharness-tui.mjs)"]
        SRV["Local REST + SSE Hub (server/teharness-server.mjs)"]
        DOC["3-Role Autonomous Doctor (doctor-engine.mjs)"]
        TL["Local TELogins (Priority · Load Balance · Custom CLI / BYOK)"]
        FX["Checked f(x) Contract Client & Safety Guard"]
        WT["Guarded Git Worktrees, Live Diffs & Multi-Computer SSH"]
        CLIS["Direct Local / SSH CLIs & BYOK Keys (Claude · Codex · Antigravity · Grok · Custom)"]
        TUI <--> SRV
        SRV --> DOC
        SRV --> TL
        SRV --> FX
        SRV --> WT
        TL --> CLIS
    end

    subgraph Hosted["Optional Hosted Model API (https://toolsenabled.ai/api/v1/teci)"]
        ENGINE["TECI Model API"]
    end

    FX -->|"Opt-In Offload Hook (/complete · /place-worker · /health)"| ENGINE
```

1. **Source-Available TEHarness (this repo, `FSL-1.1-MIT`, converts to MIT after 2 years):**
   - Native 24-bit **TEHarness Terminal UI** (`tui/teharness-tui.mjs`) and local REST + SSE hub (`server/teharness-server.mjs`)
   - Workspace-grouped leads, ONE full-height Side Chat, live tool-call & thinking traces, queued-message editing, real conversation forking, Parallelism (`Off | Auto | Extra | Max | Native`), and conditional provider Fast/Ultrafast tiers
   - Local-only TELogins (priority reorder, load balancing, Custom CLI & OpenAI/Anthropic BYOK) with `Direct CLIs (Hosted TECI Off)` default
   - Unified Multi-Computer SSH workspaces ([docs/COMPUTERS.md](docs/COMPUTERS.md)), guarded git worktrees, crash-safe atomic store (`server/lib/store.mjs`), unattended reliability engine (FIFO queue + receipts, restart recovery + CLI process journal, progress watchdog + Away Digest, scoped `teharness worker` delegation, subscription-limit continuation, CPU resource admission + remote leases, approval timeouts), 3-Role Autonomous Doctor (`server/lib/doctor-engine.mjs`), and checked `f(x)` contract client
2. **Optional Hosted Model API (`https://toolsenabled.ai/api/v1/teci`):**
   - `TECI` (ToolsEnabled Collective Intelligence) hosted model API (`/complete`, `/place-worker`, `/health`)
   - Free-tier ToolsEnabled account API key (`https://toolsenabled.ai/account/#teci-api`) with real measured token/savings accounting while keeping model weights and training strictly server-side

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/COMPUTERS.md](docs/COMPUTERS.md), [docs/WINDOWS.md](docs/WINDOWS.md), and [docs/ROLLOUT-CHECKLIST.md](docs/ROLLOUT-CHECKLIST.md).

---

## Design: Collective Intelligence

Every surface across **TEHarness TUI** follows one visual rule:

> **A hue is one mind; white light (dark) / black ink (light) is the collective.**

- **Four Frontier Mind Hues + TECI as Their Sum:** Each model family carries exactly one hue on its dot, wavefront, and row marker — Claude (`#ff9254` / `#d9622b`), Codex (`#48e09e` / `#0f9d6b`), Antigravity (`#569cff` / `#2b6fe0`), and Grok (`#b67cff` / `#7c3aed`). **TECI** is their sum (`#ffffff` dark / `#0c0c0e` light), not a fifth hue. Only **amber** ("needs you") and **rose** ("failed") carry status color; passed checks and verified collective receipts render **white (lit)** / **black ink**.
- **Zero-Dep Braille Collective Field:** In `tui/teharness-tui.mjs`, the Hero view (`Alt+6`) renders a zero-dependency wave-interference lattice in **Unicode Braille** (`2×4` dots per cell, `wcwidth = 1`) only while Hero is open.
- **4×4 Quorum Verifier Glyph:** Checked TECI receipts render a 16-dot 4×4 quorum grid (`16 of 16 checks passed`).

---

## Autonomous Doctor Supervisor (3-Role Rollout Architecture)

TEHarness ships with an always-on, crash-safe **Autonomous Doctor** (`server/lib/doctor-engine.mjs`) enabled by default with three non-overlapping roles and explicit hard boundaries:

| Role ID | Title | Responsibility | Hard Boundaries |
| --- | --- | --- | --- |
| `lead-doctor` | **Lead Doctor & Big Brother** | Detects genuinely silent/hung Lead turns via progress inactivity (`lastActivityAt`), tracks stale asks & failed workers, and runs bounded strong-tier CLI escalation (`--escalate`). | Never interrupts a healthy actively-streaming Lead turn; never downgrades model tiers; never deletes user files or rewrites git history. |
| `route-doctor` | **TELogins Route & Driver Watchdog** | Verifies Local TELogins CLI drivers (`claude`, `codex`, `antigravity`, `grok`), enforces current-generation strong model tiers, manages limit-aware cooldown circuit-breakers + automatic failover, and suppresses single-provider noise when another healthy provider exists. | Never reads/prints OAuth tokens or API keys; never mutates CLI login files; refuses legacy or worker-only models. |
| `host-doctor` | **Runtime & Store Integrity Guard** | Checks crash-safe atomic store durability, host memory/CPU margins, and persists Doctor journal, stats, and cooldowns across restarts. | Never monitors, alerts on, moves, or deletes user disk space unless `storageOffloadEnabled` is explicitly turned ON; zero cloud/workstation dependencies. |

- **Strong TELogins Model Tiers**: the newest leading model that each vendor offers, at `xhigh` — legacy and worker-only models are rejected automatically with zero silent downgrades.
- **Control Surfaces**: `GET /api/doctor`, `POST /api/doctor/diagnose`, `POST /api/doctor/wake` (`{ escalate }`), `POST /api/doctor/policy`, `POST /api/doctor/clear-cooldowns`, CLI `teharness doctor [--diagnose] [--wake] [--escalate] [--provider <name>] [--clear-cooldowns] [--json]`, and TUI `/doctor` + `System` view (`Alt+5`).

---

## Keyboard Shortcuts

In the chat, type `/sign-in sign me in to Cloudflare` to name a site. If you’re already discussing the site, type `/sign-in sign me in`. Each command uses the conversation where you send it, including Side Chat.

### TEHarness Terminal UI (`teharness`)

| Shortcut / Command | Action |
| --- | --- |
| `↑` / `↓` | Edit queued prompts or recall prompt history |
| `Shift+↑` / `Shift+↓` | Walk the sidebar leads |
| `Shift+←` / `Shift+→` | Walk the top tabs and the open Side Chat |
| `Alt+←` / `Alt+→` | Select text in the message box, letter by letter from the cursor |
| `Shift+Alt+←` / `Shift+Alt+→` | Step backward / forward through the hub's Fleet modes |
| `Alt+↑` / `Alt+↓` | Raise or lower the focused lead's effort |
| `/fleet 12f` | Set a hub-wide maximum of 12 Fleet agents (also configurable in Quota Saver / Offload settings via `Alt+4` or `Alt+O`). Use `/fleet auto` for dynamic `f(x)` sizing. |
| `Alt+S` | Step the global TECI scheduler concurrency cap (`1n..256n`; `0n` when TECI API is off). Per-request TECI reasoning depth is set solely by `Low / Medium / High` effort. |
| `Tab` / `Alt+W` | Pop out / toggle focus between Main Chat and Side Chat |
| `Ctrl+B` / `Alt+B` / `Alt+L` | Toggle left workspace & leads sidebar |
| `Alt+V` / `Ctrl+\` | Toggle full-height **Side Chat** |
| `Ctrl+O` / `/trace` | Expand / collapse live tool-call & thinking trace |
| `Alt+F` / `/fork` *(or `/fork --side`)* | Fork active conversation (into Main or Side Chat, optional cross-vendor handoff) |
| `Alt+C` / `/copy` | Copy last reply (or active diff in Diffs view) via cross-SSH OSC-52 clipboard |
| `F2` / `/select` | Toggle mouse-select mode for native terminal text selection |
| `Alt+X` / `/close` | Close active lead (protects the last remaining lead) |
| `Alt+A` | Open **Local TELogins** modal (`[/]` reorder priority, load balancing, `TECI_API_KEY`) |
| `Alt+M` | Open **Model Picker** (with live type-to-filter search) |
| `Alt+N` | Spawn a new direct lead (choose workspace, computer, vendor, model) |
| `Alt+O` | Open Quota Saver & Offload settings (TECI API on/off, `t(x)` preset, Fleet cap `f`, and TECI concurrency cap `n`) |
| `Alt+,` | Open **Settings** modal |
| `Alt+1` .. `Alt+6` | Switch views: `1` Leads · `2` Workers · `3` Diffs · `4` Offload · `5` System & Doctor · `6` Hero |
| `Alt+?` | Open Keyboard Help overlay |
| `/` / `Ctrl+P` | Open Action Menu / filterable Command Palette (`/board`, `/theme dark\|light`, `/doctor`, `/stop`, `/fork`, `/trace`, `/copy`, `/select`, `/queue`) |
| `Alt+3` Diffs keys | `↑`/`↓` file · `y` copy diff (OSC-52) · `w` create worktree · `p` stage PR |
| `Alt+5` Doctor keys | `w` wake · `d` diagnose · `c` clear cooldowns · `a` toggle auto-heal · `p` pause/resume |
| `Ctrl+C` / `Esc` | Stop the active turn and stay in chat (`Esc` closes an open selector or dialog first) |
| `Ctrl+Shift+C` | Copy selected text from chat or the `/messages` selector (`Enter` also copies in `/messages`) |
| `Ctrl+V` *(+ `Ctrl+Shift+V` in TUI)* | Paste into the composer |
| `/quit` *(+ `Ctrl+Esc` where sent)* | Exit TEHarness cleanly |

*(SGR mouse clicks and scroll wheel are supported across rails, tabs, Doctor controls, worker DAG rows, and Side Chat.)*

---

## Security & Local Credentials

Your subscriptions stay on your machine:

- **`Direct CLIs (Hosted TECI Off)` by default:** Zero ToolsEnabled phone-home requests while your local CLIs connect directly to their own providers.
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
- Licensed under the [Functional Source License, Version 1.1, MIT Future License (FSL-1.1-MIT)](LICENSE) (converts to MIT after 2 years; bundled ToolsEngine remains MIT).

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
