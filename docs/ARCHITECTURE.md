# TEHarness Architecture

This document describes the system architecture, open-core boundary, local-only credential model (`Direct CLIs`), unified multi-computer & git-worktree layer, live tool-call & thinking traces, and REST/SSE contract for **TEHarness**.

For the complete multi-computer, dynamic `models.json` catalog, per-computer subscriptions, and subscription limit-handling schema, see [docs/COMPUTERS.md](COMPUTERS.md). For Windows x64 portable ZIP packaging and per-user storage details, see [docs/WINDOWS.md](WINDOWS.md).

## 1. Source-Available Boundary

TEHarness is intentionally structured around a clean boundary between the **source-available (`FSL-1.1-MIT`) local developer harness** and the **optional hosted offload engine (`https://toolsenabled.ai/api/v1/teci`)**:

| Layer | License / Location | Components | Responsibilities |
| --- | --- | --- | --- |
| **TEHarness (Local)** | `FSL-1.1-MIT` (converts to MIT after 2 years; bundled ToolsEngine remains MIT) | `bin/teharness.mjs`, `desktop/teharness-window.js`, `server/teharness-server.mjs`, `server/lib/*`, `server/vendor/fleet/*`, `server/vendor/connectors/*`, `web/` (incl. `web/collective-field.js`, `web/state-stream.js`), `tui/teharness-tui.mjs` | Native desktop launcher (`teharness app` with dynamic light/dark GTK title bar), **TEHarness GUI** & **TEHarness TUI** (Collective Intelligence theme, rich Markdown tables/links), ONE full-height Side Chat, deduplicated live CLI tool-call & thinking traces, real conversation forking, real measured savings accounting (`$0.00 / 0% / 1.00×` baseline), Team Size (`Off \| Auto \| Extra \| Max \| Native`), bundled Fleet V6 Hub + FRA bridge, TEVault & ToolsEngine connectors, crash-safe atomic store, 3-Role Autonomous Doctor supervisor, local-only TELogins (priority drag-reorder, load balancing, Custom CLI & BYOK API keys, `Direct CLIs` zero-phone-home default), unified multi-computer SSH workspaces, guarded git worktrees & live diffs, `TEAA`/`f(x)` checked contract client, and pluggable offload API hooks. |
| **Optional Hosted Model & Engine** | Proprietary Service (`https://toolsenabled.ai/api/v1/teci`) | `TECI 1` (ToolsEnabled Collective Intelligence) + `TECI harness` + calibrated `t(x)` / placement engine | Opt-in worker offload (`/complete`, `/place-worker`, `/health`) and calibrated wake/sleep activation decisions served behind a keyless `$0` Free Research Preview (or optional API key) so developers can measure real frontier quota savings without exposing weights or solver internals. |

> Proprietary model weights, training recipes, and internal placement/activation solver implementations remain behind the `https://toolsenabled.ai/api/v1/teci` service boundary. The local harness defaults to **`Direct CLIs (Hosted TECI Off)`** (zero ToolsEnabled phone-home) and communicates with the hosted engine strictly when opted in via documented REST hooks.

## 2. System Topology

```mermaid
flowchart LR
    subgraph Local["Developer Machine (TEHarness · FSL-1.1-MIT)"]
        CLI["CLI & One-Shot Runner (bin/teharness.mjs)"]
        APP["Native Desktop Window (desktop/teharness-window.js)"]
        WEB["TEHarness GUI (web/ · collective-field.js · state-stream.js)"]
        TUI["TEHarness TUI (tui/teharness-tui.mjs)"]

        subgraph Server["Shared Local State Server (127.0.0.1:45280 · teharness-preview.service)"]
            API["REST + SSE Engine (server/teharness-server.mjs)"]
            DOC["3-Role Autonomous Doctor (doctor-engine.mjs)"]
            TL["Local TELogins & Limits (telogins-local.mjs · subscription-limits.mjs)"]
            CAT["Model Catalog & Parallelism (model-catalog.mjs · parallelism.mjs)"]
            DRV["Local CLI Drivers & Safety Guard (engine-drivers.mjs · safety-guard.mjs)"]
            COMP["Multi-Computer SSH & Workers (computers.mjs · remote-shell.mjs · worker-runner.mjs)"]
            WT["Guarded Git Worktree & Live Diffs (git-worktree.mjs)"]
            FX["TEAA / f(x) Contract Client (fx-contract.mjs)"]
            CLIENT["Pluggable Offload Client (api-client.mjs)"]
            STATE["Crash-Safe Atomic Store (store.mjs · state/ 0600)"]
        end

        BYO["Direct Local / SSH CLIs & BYOK Keys (Claude · Codex · Antigravity · Grok · Custom)"]
        REPO["Local & Remote Git Repos + .teharness-wt-* Worktrees"]
        LOCALLM["Optional Local Endpoint / Ollama (off by default)"]
    end

    subgraph Hosted["Optional Hosted Service Boundary"]
        TECIAPI["TECI 1 + TECI harness + t(x) Engine (https://toolsenabled.ai/api/v1/teci)"]
    end

    CLI --> API
    CLI --> APP
    CLI --> TUI
    APP --> WEB
    WEB <-->|"REST + SSE (/api/events)"| API
    TUI <-->|"REST + SSE (/api/events)"| API
    API --> DOC
    API --> TL
    API --> CAT
    API --> DRV
    API --> COMP
    API --> WT
    API --> FX
    API --> CLIENT
    API --> STATE
    DRV -->|"shell:false + env scrub (no OAuth extraction)"| BYO
    COMP -->|"ssh -T -o BatchMode=yes -o ForwardAgent=no"| BYO
    WT -->|".env/secret fenced diffs & PR staging"| REPO
    CLIENT -->|"Optional local /health probe"| LOCALLM
    CLIENT -->|"Opt-In HTTPS API Key (/complete · /place-worker · /health)"| TECIAPI
```

## 3. Core Subsystems

### 3.1 Dual-UI Real-Time Synchronization & Desktop Launcher

Both **TEHarness GUI** (`web/`, Collective Intelligence dark `#050506` & light `#fbfbfc` themes) and **TEHarness TUI** (`tui/teharness-tui.mjs`, locked Obsidian Dark & Porcelain Light ANSI) are reactive clients connected to the same local server (`server/teharness-server.mjs`, preview unit `teharness-preview.service`):

- `teharness app` (`server/lib/app-launcher.mjs` + `desktop/teharness-window.js`) opens TEHarness in its own native desktop window (dynamic dark/light `Gtk.HeaderBar` on Linux tracking the active theme, Chromium/WebKit/browser fallback via `TEHARNESS_APP`) and starts a local hub automatically if none answers.
- On connect, both clients subscribe to `GET /api/events` via incremental state-diff streaming (`server/lib/state-diff.mjs` + `web/state-stream.js`), receiving full snapshots plus compact deltas and 15-second `: ping` keepalives.
- HTTP snapshots and streamed states carry `snapshotVersion`. Its `instance` identifies the running hub and its `sequence` increases each time that hub captures a snapshot. The GUI uses these fields to discard a delayed update after it has displayed newer state. Stream patches also carry `base` and `seq` to identify the exact frame they modify.
- GUI protects active text selections during SSE updates (deferring DOM repaint until copy/selection finishes); TUI renders at low steady-state bandwidth (`~1.6 KiB/s`) with cross-SSH OSC-52 clipboard support (`Alt+C` / `/copy`) and `F2` / `/select` native selection mode.

### 3.2 Direct Multi-Lead Mode, Full-Height Side Chat, Forking, Rich Markdown & Tool Traces

- **Direct Multi-Lead Mode (Default):** Users organize leads by real local or remote workspaces (`#lead-search` filter, collapsible groups) and can pop **ONE full-height Side Chat** (`Tab` in TUI, `Alt+S` persisted in GUI) alongside Main Chat to steer two leads side-by-side cleanly.
- **Rich Markdown & Deduped Live CLI Tool-Call / Thinking Traces:** Both GUI and TUI render structured Markdown tables, clickable/labeled links, lists, and fenced code blocks. Streaming turns emit structured `thinking` and `toolEvents[]` across Claude (`stream-json`), Codex (`app-server`), Antigravity (`stream-json`), and Grok (`acp stdio`) — rendered as deduplicated collapsible dropdowns with Input/Output Copy in GUI and `Ctrl+O` / `/trace` inline expansion in TUI.
- **Real Conversation Forking (`POST /api/leads/:id/fork`):** Clones a lead's conversation history cleanly into a new lead (Main or Side Chat via `/fork --side`, with optional cross-vendor handoff to switch providers mid-thread).
- **Team Size, Provider Fast Tiers & Dynamic Model Catalog:** `server/lib/parallelism.mjs` controls worker fan-out (`Off | Auto | Extra | Max | Native`; Native tells the lead to use its CLI's own subagents for parallel work, with one TEHarness worker at a time); `server/lib/model-catalog.mjs` defines current-gen models (`Opus 5.5`, `Sonnet 5.5`, `Haiku 5.5`, `Fable 5.2`, `GPT-6.2 Sol`, `GPT-6.2 Astra`, `GPT-6.1 Sol`, `Gemini 4 Neon`, `Gemini 4 Carbon`, `Grok 4.7`, `TECI 1`, plus Any OpenAI/Anthropic API Key & Any Custom CLI), vendor-accurate efforts, and conditional `Fast` / `Ultrafast` provider tiers (overridable via `models.json`).

### 3.3 Local-Only TELogins (`Direct CLIs`), Real CLI Drivers & Multi-Computer SSH

- **`Direct CLIs (Hosted TECI Off)` Default:** Out of the box, TEHarness makes zero ToolsEnabled phone-home calls — local CLIs talk directly to their own providers. Opt in to hosted TECI offload anytime via TELogins or `--teci-api`.
- **Local TELogins (`server/lib/telogins-local.mjs`, `server/lib/subscription-limits.mjs`):** Detects local CLIs via `PATH` + read-only `--version` without inspecting vendor OAuth token stores; supports drag-to-reorder priority (`[/]` in TUI), load balancing, Any OpenAI/Anthropic API Key, and Any Custom CLI. Persists locally in `state/telogins-local.json` (`0600` POSIX / user ACL Windows) with strict read masking.
- **Execution Modes (`execMode`):** Safe `"preview"` default vs. `"live-cli"` (`--live`, `TEHARNESS_EXEC_MODE=live`, `Alt+E`). In `live-cli` mode, `server/lib/engine-drivers.mjs` + `server/lib/safety-guard.mjs` launch CLIs with `shell: false`, scrubbed environment, workspace checks, provider safety refusal detection, and secret scrubbing.
- **Unified Multi-Computer Workspaces (`server/lib/computers.mjs`, `server/lib/connected-computers.mjs`, `server/lib/remote-shell.mjs`):** Connects remote machines via `ssh -T -o BatchMode=yes -o ForwardAgent=no` with strict `shellQuote` escaping and zero credential copying (full contract in [docs/COMPUTERS.md](COMPUTERS.md)).

### 3.4 Guarded Git Worktrees & Live Diffs (`server/lib/git-worktree.mjs`)

- Real local (or remote SSH) git workspaces populate live diffs (`isGitRepo: true`) while fencing `.env` and secret files (`gitExcludedCredentialsCount`).
- `POST /api/leads/:id/worktree` creates an isolated sibling `.teharness-wt-*` worktree stamped with `.teharness-worktree-owner.json` and `.env` fencing.
- `POST /api/leads/:id/pr` stages a verified local PR summary (`git-staged` / `local-preview`) — never auto-pushing to any remote.

### 3.5 `TEAA` / `f(x)` Contract Client, Autonomous Doctor, Store & Offload API

- **`server/lib/fx-contract.mjs`:** Grounded in published preprints (`TEAA`, Zenodo `23757776`; `f(x)`, Zenodo `23757785`). Runs preflight validation, enforces fail-closed high-stakes markers (deployments, authentication, billing, secrets/credentials, wide multi-file refactors), and emits structured `teaa.fx.receipt.v1` receipts.
- **`server/lib/api-client.mjs` & Real Measured Savings Accounting:** Opt-in client targeting `TECI_API_URL` (default **`https://toolsenabled.ai/api/v1/teci`** with `/complete`, `/place-worker`, `/health`) supporting the keyless `$0` Free Research Preview or optional `TECI_API_KEY`, plus optional local GPU / Ollama `/health` probing when explicitly configured via `TECI_LOCAL_URL` / `--llm-url` (off by default). `offloadPolicy.metrics` starts honestly at zero (`measured: true`, `$0.00 / 0% / 1.00× / 0 tok`, migrating any legacy unmeasured state on load with UTC `dayKey` rollover) and records savings strictly from real live `/api/v1/teci` responses and real frontier CLI token usage — simulated preview turns and fallbacks never inflate savings.
- **`server/lib/doctor-engine.mjs`:** Always-on 3-role Autonomous Doctor (`lead-doctor`, `route-doctor`, `host-doctor`) with no-false-kill progress inactivity checks (`lastActivityAt`), strong current-gen tier enforcement (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon-xhigh`, `grok-4.7`), zero silent downgrades, limit-aware cooldown failover, and persisted journal.
- **`server/lib/store.mjs`:** Serialized atomic-write queue (`tmp -> fsync -> 0600 -> rename`), automatic corrupt-JSON recovery backups, and secret-scrubbed bounded `state/events.jsonl` audit log.
- A running hub holds a claim in `.teharness-writers/` inside its state directory. Exclude this runtime directory when making a portable backup. A same-machine copy can distinguish its own physical directory from the source. A hub that finds a foreign-machine claim on a shared filesystem preserves that claim.
- **Release & Site Automation (`scripts/refresh-site-shots.mjs`, `scripts/stage-release.sh`):** `npm run site:shots` captures current-build GUI/TUI/Hero PNGs and checksummed `site-preview/assets/shots/shots-manifest.json`; `scripts/stage-release.sh` gates on syntax/locks/rebrand/preflight, packs the zero-dep tarball + `SHA256SUMS.txt` + `RELEASE-MANIFEST.json`, and runs an offline clean-room global install + `teharness run` smoke test.

### 3.6 Design: Collective Intelligence

TEHarness enforces one visual rule across **TEHarness GUI**, **TEHarness TUI**, and the launch site:

> **A hue is one mind; white light (dark) / black ink (light) is the collective.**

- **Mind Hues & Status Colors:** Five individual hues identify model families — Claude (`#ff9254`/`#d9622b`), Codex (`#48e09e`/`#0f9d6b`), Antigravity (`#569cff`/`#2b6fe0`), Grok (`#b67cff`/`#7c3aed`), and Local GPU (`#ff6eaa`/`#d6367f`). **TECI** is their white (`#ffffff`) / black-ink (`#0c0c0e`) sum, not a fifth hue. Only **amber** ("needs you") and **rose** ("failed") carry status color; passed checks and verified receipts render white (lit) in dark mode / black ink in light mode.
- **Zero-Dep Collective Field & Braille Hero:** `web/collective-field.js` mounts a zero-dependency 2D canvas wave-interference lattice in the left-rail Collective Card (`fps: 9`, pauses off-screen, in hidden tabs, and under `prefers-reduced-motion`). In `tui/teharness-tui.mjs`, the Hero view (`Alt+6`) renders the same math in Unicode Braille (`2×4` dots per cell, `wcwidth = 1`, guarded by `scripts/hero-lock.mjs`) only while Hero is active.
- **4×4 Quorum Glyph, Top-Lit Glass & Strict Scales:** Verified TECI receipts display a 4×4 quorum verifier dot grid (`16 of 16 checks passed`). Surfaces use top-lit glass gradients without `backdrop-filter` in the app, unified `56px` topbars, and strict scales for typography, weights, radii, and spacing.

## 4. Request & Offload Lifecycle

```mermaid
sequenceDiagram
    participant User as Developer (GUI, TUI, or teharness run)
    participant Server as Local Harness Server
    participant FX as TEAA / f(x) Contract Client
    participant API as Opt-In TECI API (toolsenabled.ai/api/v1/teci)
    participant Lead as Direct Local / SSH CLI or BYOK Key

    User->>Server: POST /api/leads/:id/message
    Server->>FX: Run contract preflight & high-stakes marker check
    Server-->>User: SSE delta (streaming thinking, toolEvents[], steps[])
    alt Direct CLIs mode, High-Stakes, or Frontier-Only
        FX-->>Server: Fail-closed -> Direct Frontier Lead
        Server->>Lead: Route via engine-drivers (local or SSH)
        Lead-->>Server: Live tool traces + answer + live git diffs
    else Hosted TECI opted-in & checkable micro-task
        FX-->>Server: Preflight green -> Placement check
        Server->>API: POST /place-worker or /complete
        API-->>Server: Placement decision + checked worker output
    end
    Server-->>User: HTTP 200 + SSE update (receipt + completed trace)
```

## 5. REST & SSE API Reference

All local endpoints are served from `http://127.0.0.1:45280` by default.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Service health, version, `execMode`, uptime, active child PIDs, `storeHealthy`, driver & Doctor summaries. |
| `GET` | `/api/state` | Complete harness state snapshot (`execMode`, `leads`, `sideLeadIds`, `computers`, `workspaces`, `telogins` masked summary, `doctor`, `apiStatus`, `board`). |
| `GET` | `/api/events` | Real-time SSE stream emitting `event: state` / incremental `delta` JSON payloads and 15s `: ping` keepalives. |
| `GET` / `POST` | `/api/telogins` | Read masked local TELogins status or mutate accounts (`toggle`, `reorder`, `add`, `update`, `remove`, `test`, `set_api_key`, `clear_api_key`, load-balancing / custom CLI / BYOK keys). |
| `POST` | `/api/teci-api/health` | Probe opt-in hosted TECI API (`https://toolsenabled.ai/api/v1/teci/health`). |
| `POST` | `/api/byo-local/health` | Probe optional local GPU / Ollama OpenAI-compatible endpoint. |
| `GET` / `POST` | `/api/computers` | List, add, probe, or update local & remote SSH computers ([docs/COMPUTERS.md](COMPUTERS.md)). |
| `GET` / `POST` / `DELETE` | `/api/workspaces` & `/api/workspaces/:id` | List, register, browse, or remove workspace folders across computers. |
| `GET` / `POST` | `/api/models` & `/api/models/reload` | Inspect dynamic vendor/model/effort/speed catalog or reload custom `models.json`. |
| `GET` / `POST` | `/api/settings` | Read or update `execMode`, `activeLeadId`, `sideLeadIds`, `offloadMode`, turn timeout, act permissions, or reset demo state. |
| `POST` | `/api/leads` | Spawn a new direct lead (workspace, computer, vendor, model, effort, parallelism, optional Side Chat pin). |
| `GET` | `/api/leads/:id` | Read a single lead view plus `totalMessages` (`404 lead_not_found` if missing). |
| `PATCH` / `DELETE` | `/api/leads/:id` | Update lead settings (`mode`, `model`, `effort`, `parallelism`, `speed`, `workspace`, `active`, `pinnedSide`, `clearUnread`) or delete a lead (`400 last_lead_protected` on last lead). |
| `GET` | `/api/leads/:id/messages` | Paginated message history for a lead. |
| `POST` | `/api/leads/:id/message` | Send a prompt to a lead (streams live `thinking`, `toolEvents[]`, `steps[]`, and receipt). |
| `POST` | `/api/leads/:id/fork` | Fork conversation into a new lead (Main or Side Chat, optional cross-vendor handoff). |
| `POST` | `/api/leads/:id/interrupt` | Interrupt a running turn and terminate its active child PID tree cleanly. |
| `POST` | `/api/leads/:id/dispatch-worker` | Dispatch a checked worker (`teci` or `frontier`) under the lead's DAG; `POST /api/leads/:id/workers/:wid/stop` stops a worker. |
| `POST` | `/api/leads/:id/worktree` | Create a guarded `.teharness-wt-*` sibling git worktree with `.env` fencing (`201`). |
| `POST` | `/api/leads/:id/pr` | Stage a verified local PR summary (`git-staged` / `local-preview`; zero auto-push). |
| `POST` | `/api/leads/:id/asks/:askId/resolve` | Resolve a pending worker ask and resume execution. |
| `GET` / `POST` | `/api/board` | Read (`?limit=&q=` filterable) or post shared cross-lead coordination notes. |
| `POST` | `/api/broadcast` | Accept a prompt for all target leads in one durable write. |
| `GET` / `POST` | `/api/doctor` & `/api/doctor/{diagnose,wake,policy,clear-cooldowns}` | Inspect or control the 3-Role Autonomous Doctor supervisor. |
| `POST` / `PATCH` | `/api/tx` & `/api/activations/:id` | Update `t(x)` activation preset (`saver`, `auto`, `frontier`), `riskContext`, or manual unit threshold. |
| `GET` / `HEAD` | `/*` | Serves static TEHarness GUI assets from `web/`. |

Direct sends and broadcasts accept an optional `requestId`. Generate a fresh UUID for each intended send. If the connection drops, retry the same request body with the same ID. The hub returns the original recipients with `replayed: true`, including after a restart. A direct send also returns the original user and assistant message IDs. Reusing the ID with different text, recipients or options returns HTTP 409. Requests without an ID create a new turn on every POST.

Board notes accept the same optional `requestId`. A new note returns HTTP 201. A retry returns HTTP 200 with the original entry and `replayed: true`, including after restart. Changing the note text, author, provider, tag or kind while reusing the ID returns HTTP 409. Use a fresh ID to add an intentional second note with identical content.

The Board keeps user notes and records from earlier versions. It keeps the 60 most recent generated Doctor notes and the 30 most recent other harness activities. `GET /api/board` searches the stored history before applying its 50-entry default or a requested limit of up to 300. An explicit demo reset starts a fresh Board and clears its request receipts.

## 6. Configuration & Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TEHARNESS_HOST` | `127.0.0.1` | Bind host for the local harness server (`--host` / `-H` overrides). |
| `TEHARNESS_PORT` | `45280` | Bind port for the local harness server (`--port` / `-p` overrides). |
| `TEHARNESS_URL` | `http://127.0.0.1:45280` | Target server URL for `teharness tui` / `app` / `run` / `doctor` (`--url` overrides). |
| `TEHARNESS_EXEC_MODE` | `preview` | Execution mode: `preview` (default) or `live` / `live-cli` (`--live` overrides). |
| `TEHARNESS_STATE_DIR` | *(auto)* | Override local state directory (`./state` in source checkout, `%LOCALAPPDATA%\teharness` on Windows, `$XDG_STATE_HOME/teharness` when installed). One running hub owns each directory. Concurrent standalone commands using the same directory take turns. Use `--url` to send a command to an existing hub, or select a different directory for an independent hub. |
| `TEHARNESS_TURN_TIMEOUT_SEC` | `180` | Turn timeout in seconds until saved in Settings. |
| `TEHARNESS_ACT_PERMISSION` | `accept-edits` | Default act permission (`ask` \| `accept-edits` \| `full`) until saved in Settings. |
| `TEHARNESS_APP` | *(auto)* | Window backend for `teharness app` (`chromium` \| `webkit` \| `browser`). |
| `TECI_API_URL` | `https://toolsenabled.ai/api/v1/teci` | Opt-in hosted TECI API base URL (`--api-url` overrides). |
| `TECI_API_KEY` | *(unset)* | Optional API key for hosted TECI offload (keyless `$0` Free Research Preview works without a key; never leaked in `/api/state`). |
| `TECI_LOCAL_URL` | *(unset / off)* | Optional local GPU / Ollama inference endpoint probed for `/health` only when explicitly set (`--llm-url` overrides). |

## 7. Published Research References

The harness design builds on the following publicly available preprints:

- **TEAA:** [Zenodo 23757776](https://zenodo.org/records/23757776)
- **f(x):** [Zenodo 23757785](https://zenodo.org/records/23757785)
- **Head Gasket Bench:** [Zenodo 23439764](https://zenodo.org/records/23439764)
- **Byte-Interval Mediation:** [Zenodo 23439871](https://zenodo.org/records/23439871)
