# TEHarness Architecture

This document describes the system architecture, open-core boundary, local-only credential model (`Direct CLIs`), unified multi-computer & git-worktree layer, live tool-call & thinking traces, and REST/SSE contract for **TEHarness**.

For the complete multi-computer, dynamic `models.json` catalog, per-computer subscriptions, and subscription limit-handling schema, see [docs/COMPUTERS.md](COMPUTERS.md). For Windows x64 portable ZIP packaging and per-user storage details, see [docs/WINDOWS.md](WINDOWS.md).

## 1. Source-Available Boundary

TEHarness is intentionally structured around a clean boundary between the **source-available (`FSL-1.1-MIT`) local developer harness** (including bundled **TESolo** and **Agent Launcher**) and the **optional hosted TE Orchestrator (`TE Orch`) API (`https://toolsenabled.ai/api/v1/te-orch`)**:

| Layer | License / Location | Components | Responsibilities |
| --- | --- | --- | --- |
| **TEHarness + TESolo + Agent Launcher (Local)** | `FSL-1.1-MIT` (converts to MIT after 2 years; bundled ToolsEngine, Knowledge, and FRA core remain MIT) | `bin/{teharness,tesolo,instance-manager}.mjs`, `tesolo/`, `instance-manager/`, `desktop/teharness-window.js`, `server/teharness-server.mjs`, `server/lib/*`, `server/vendor/*`, `web/` (incl. `web/window.js`, `web/collective-field.js`, `web/state-stream.js`), `tui/teharness-tui.mjs` | **TEHarness 24-bit TUI** and matching **modern 1:1 app window** (`teharness app`), bundled **TESolo** single-folder agent harness, unified **Agent Launcher** (local NVIDIA GPUs, Colab, Nebius & Vast.ai Secure Cloud rentals, optional HPC), ONE full-height Side Chat, deduplicated live CLI tool-call & thinking traces, mid-turn steering & queue landing, `/pause`/`/unpause`, `/delay`, real conversation forking, Fleet V6 (`Off \| Native \| Twin \| Standard \| Efficient-Fast \| Max-Ship`), bundled Fleet V6 Hub + FRA bridge, TEVault & ToolsEngine connectors, crash-safe atomic store, 3-Role Autonomous Doctor supervisor, local-only TELogins (`Direct CLIs` zero-phone-home default), unified multi-computer SSH/Connect workspaces, guarded git worktrees & live diffs, `TEAA`/`f(x)` checked contract client, and opt-in thin `TE Orch` client. |
| **Optional Hosted TE Orchestrator (`TE Orch`)** | Proprietary Service (`https://toolsenabled.ai/api/v1/te-orch`) | `TE Orch` hosted metadata-only routing API | Opt-in routing API (`/decide`, `/health`) accessed with a ToolsEnabled account API key (`https://toolsenabled.ai/account/`) sending strictly non-sensitive turn metadata (available providers, models, efforts, mode, prompt length — zero prompt text, code, file paths, or account IDs) with a 1.5s bounded timeout and fail-open local fallback. |

> Proprietary model weights, training recipes, and server-side orchestration internals remain behind the `https://toolsenabled.ai/api/v1/te-orch` service boundary. The local harness defaults to **`Direct CLIs`** (zero ToolsEnabled phone-home) and communicates with hosted `TE Orch` strictly when opted in.

## 2. System Topology

```mermaid
flowchart LR
    subgraph Local["Developer Machine (TEHarness · FSL-1.1-MIT)"]
        CLI["CLI & Bundled Launchers (bin/{teharness,tesolo,instance-manager}.mjs)"]
        SOLO["Bundled TESolo Harness (tesolo/)"]
        IM["Bundled Agent Launcher (instance-manager/)"]
        APP["Modern 1:1 Desktop Window (desktop/teharness-window.js)"]
        WEB["Window page: draws the TUI (web/window.js)"]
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
        TEORCH["TE Orchestrator API (https://toolsenabled.ai/api/v1/te-orch)"]
    end

    CLI --> API
    CLI --> APP
    CLI --> TUI
    CLI --> SOLO
    CLI --> IM
    SOLO <--> API
    IM <--> API
    APP --> WEB
    WEB <-->|"screen and keys (/api/window)"| TUI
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
    CLIENT -->|"Opt-In Metadata-Only HTTPS API Key (/decide · /health)"| TEORCH
```

## 3. Core Subsystems

### 3.1 One Interface, in a Terminal and in a Window

**TEHarness TUI** (`tui/teharness-tui.mjs`, locked Obsidian Dark & Porcelain Light ANSI) is the one interface. It is a reactive client of the local server (`server/teharness-server.mjs`, preview unit `teharness-preview.service`). A window shows the same program:

- `server/lib/tui-window.mjs` runs one TUI for each window and carries its screen, keys, mouse and size over one web socket (`/api/window`). `web/window.js` draws that screen, with lines, corners and bars as real shapes. `tui/lib/window-terminal.mjs` takes the place of the terminal. The TUI ends with its window; after a lost connection it waits up to ten minutes for the page.
- `teharness app` (`server/lib/app-launcher.mjs` + `desktop/teharness-window.js`) opens the GUI (`/`) or TUI (`/terminal/` with `--tui`) in its own desktop window (`Gtk.HeaderBar` on Linux, Chromium/WebKit/browser fallback via `TEHARNESS_APP`) and starts a local hub automatically if none answers. With a hub on another computer the window host (`server/lib/window-host.mjs` + `server/lib/hub-proxy.mjs`) runs locally and keeps the hub token off the page. See [docs/GUI.md](GUI.md).
- A browser that is signed in at toolsenabled.ai can open the GUI or TUI from anywhere, once `teharness connect --browser on` (or `/connect browser on`) has been allowed on this computer and the browser's 6-digit code is confirmed once. `server/lib/online-window.mjs` keeps one outgoing connection to the website and opens one E2E-encrypted (`server/lib/window-seal.mjs`) connection per browser window, supporting both TUI sessions and a sealed loopback GUI bridge (`{ open: { mode: 'gui' } }`).
- On connect, the TUI subscribes to `GET /api/events` via incremental state-diff streaming (`server/lib/state-diff.mjs` + `web/state-stream.js`), receiving full snapshots plus compact deltas and 15-second `: ping` keepalives.
- HTTP snapshots and streamed states carry `snapshotVersion`. Its `instance` identifies the running hub and its `sequence` increases each time that hub captures a snapshot. Clients can use these fields to discard a delayed update after they have displayed newer state. Stream patches also carry `base` and `seq` to identify the exact frame they modify.
- The TUI renders at low steady-state bandwidth (`~1.6 KiB/s`) with cross-SSH OSC-52 clipboard support (`Alt+C` / `/copy`) and `F2` / `/select` native selection mode.

### 3.2 Direct Multi-Lead Mode, Full-Height Side Chat, Forking, Rich Markdown & Tool Traces

- **Direct Multi-Lead Mode (Default):** Users organize leads by real local or remote workspaces (collapsible groups) and can pop **ONE full-height Side Chat** (`Tab`) alongside Main Chat to steer two leads side-by-side cleanly.
- **Rich Markdown & Deduped Live CLI Tool-Call / Thinking Traces:** The TUI renders structured Markdown tables, clickable/labeled links, lists, and fenced code blocks. Streaming turns emit structured `thinking` and `toolEvents[]` across Claude (`stream-json`), Codex (`app-server`), Antigravity (`stream-json`), and Grok (`acp stdio`) — rendered once each, with `Ctrl+O` / `/trace` inline expansion.
- **Real Conversation Forking (`POST /api/leads/:id/fork`):** Clones a lead's conversation history cleanly into a new lead (Main or Side Chat via `/fork --side`, with optional cross-vendor handoff to switch providers mid-thread).
- **Team Size, Provider Fast Tiers & Dynamic Model Catalog:** `server/lib/parallelism.mjs` controls worker fan-out (`Off | Auto | Extra | Max | Native`; Native tells the lead to use its CLI's own subagents for parallel work, with one TEHarness worker at a time); `server/lib/model-lists.mjs` keeps the one list of models, which it asks the vendors' own programs for (`server/lib/model-discovery.mjs`), per account; `server/lib/model-catalog.mjs` holds vendor-accurate efforts and conditional `Fast` / `Ultrafast` provider tiers (overridable via `models.json`).

### 3.3 Local-Only TELogins (`Direct CLIs`), Real CLI Drivers & Multi-Computer SSH

- **`Direct CLIs` Default (Zero Phone-Home):** Out of the box, TEHarness makes zero ToolsEnabled phone-home calls — local CLIs and local/rented GPUs talk directly under your own sessions. Opt in to hosted `TE Orch` routing anytime via TELogins.
- **Local TELogins (`server/lib/telogins-local.mjs`, `server/lib/subscription-limits.mjs`):** Detects local CLIs via `PATH` + read-only `--version` without inspecting vendor OAuth token stores; supports reordering by priority (`[` and `]`), load balancing, Any OpenAI/Anthropic API Key, and Any Custom CLI. Persists locally in `state/telogins-local.json` (`0600` POSIX / user ACL Windows) with strict read masking.
- **Execution Modes (`execMode`):** Safe `"preview"` default vs. `"live-cli"` (`--live`, `TEHARNESS_EXEC_MODE=live`, `Alt+E`). In `live-cli` mode, `server/lib/engine-drivers.mjs` + `server/lib/safety-guard.mjs` launch CLIs with `shell: false`, scrubbed environment, workspace checks, provider safety refusal detection, and secret scrubbing.
- **Unified Multi-Computer Workspaces (`server/lib/computers.mjs`, `server/lib/connected-computers.mjs`, `server/lib/remote-shell.mjs`):** Connects remote machines via `ssh -T -o BatchMode=yes -o ForwardAgent=no` with strict `shellQuote` escaping and zero credential copying (full contract in [docs/COMPUTERS.md](COMPUTERS.md)).

### 3.4 Guarded Git Worktrees & Live Diffs (`server/lib/git-worktree.mjs`)

- Real local (or remote SSH) git workspaces populate live diffs (`isGitRepo: true`) while fencing `.env` and secret files (`gitExcludedCredentialsCount`).
- `POST /api/leads/:id/worktree` creates an isolated sibling `.teharness-wt-*` worktree stamped with `.teharness-worktree-owner.json` and `.env` fencing.
- `POST /api/leads/:id/pr` stages a verified local PR summary (`git-staged` / `local-preview`) — never auto-pushing to any remote.

### 3.5 `TEAA` / `f(x)` Contract Client, Autonomous Doctor, Store & Offload API

- **`server/lib/fx-contract.mjs`:** Grounded in published preprints (`TEAA`, Zenodo `23757776`; `f(x)`, Zenodo `23757785`). Runs preflight validation, enforces fail-closed high-stakes markers (deployments, authentication, billing, secrets/credentials, wide multi-file refactors), and emits structured `teaa.fx.receipt.v1` receipts.
- **`server/lib/te-orch/` & `server/lib/api-client.mjs`:** Opt-in thin metadata-only client targeting `TE_ORCH_URL` (default **`https://toolsenabled.ai/api/v1/te-orch`** with `/decide` and `/health`) authenticated with a ToolsEnabled account API key (`https://toolsenabled.ai/account/`), enforcing a 1.5s timeout and fail-open local fallback. Also supports optional local GPU / OpenAI-compatible `/health` probing when explicitly configured via `TECI_LOCAL_URL` / `--llm-url` (off by default). `offloadPolicy.metrics` starts honestly at zero (`measured: true`, `$0.00 / 0% / 1.00× / 0 tok`, UTC `dayKey` rollover) and records strictly measured live usage.
- **`server/lib/doctor-engine.mjs`:** Always-on 3-role Autonomous Doctor (`lead-doctor`, `route-doctor`, `host-doctor`) with no-false-kill progress inactivity checks (`lastActivityAt`), strong current-gen tier enforcement (the newest leading model that each vendor offers), zero silent downgrades, limit-aware cooldown failover, and persisted journal.
- **`server/lib/store.mjs`:** Serialized atomic-write queue (`tmp -> fsync -> 0600 -> rename`), automatic corrupt-JSON recovery backups, and secret-scrubbed bounded `state/events.jsonl` audit log.
- A running hub holds a claim in `.teharness-writers/` inside its state directory. Exclude this runtime directory when making a portable backup. A same-machine copy can distinguish its own physical directory from the source. A hub that finds a foreign-machine claim on a shared filesystem preserves that claim.
- **Release & Site Automation (`scripts/refresh-site-shots.mjs`, `scripts/stage-release.sh`):** `npm run site:shots` captures current-build window/TUI/Hero PNGs and checksummed `site-preview/assets/shots/shots-manifest.json`; `scripts/stage-release.sh` gates on syntax/locks/rebrand/preflight, packs the zero-dep tarball + `SHA256SUMS.txt` + `RELEASE-MANIFEST.json`, and runs an offline clean-room global install + `teharness run` smoke test.

### 3.6 Design: Collective Intelligence

TEHarness enforces one visual rule across **TEHarness TUI** and the launch site:

> **A hue is one mind; white light (dark) / black ink (light) is the collective.**

- **Mind Hues & Status Colors:** Five individual hues identify model families — Claude (`#ff9254`/`#d9622b`), Codex (`#48e09e`/`#0f9d6b`), Antigravity (`#569cff`/`#2b6fe0`), Grok (`#b67cff`/`#7c3aed`), and Local GPU (`#ff6eaa`/`#d6367f`). **TECI** is their white (`#ffffff`) / black-ink (`#0c0c0e`) sum, not a fifth hue. Only **amber** ("needs you") and **rose** ("failed") carry status color; passed checks and verified receipts render white (lit) in dark mode / black ink in light mode.
- **Zero-Dep Collective Field & Braille Hero:** `web/collective-field.js` mounts a zero-dependency 2D canvas wave-interference lattice on the launch site (`fps: 9`, pauses off-screen, in hidden tabs, and under `prefers-reduced-motion`). In `tui/teharness-tui.mjs`, the Hero view (`Alt+6`) renders the same math in Unicode Braille (`2×4` dots per cell, `wcwidth = 1`, guarded by `scripts/hero-lock.mjs`) only while Hero is active.
- **4×4 Quorum Glyph, Top-Lit Glass & Strict Scales:** Verified TECI receipts display a 4×4 quorum verifier dot grid (`16 of 16 checks passed`). The launch site uses strict scales for typography, weights, radii, and spacing.

## 4. Request & Offload Lifecycle

```mermaid
sequenceDiagram
    participant User as Developer (TUI or teharness run)
    participant Server as Local Harness Server
    participant FX as TEAA / f(x) Contract Client
    participant API as Opt-In TE Orch API (toolsenabled.ai/api/v1/te-orch)
    participant Lead as Direct Local / SSH CLI or BYOK Key

    User->>Server: POST /api/leads/:id/message
    Server->>FX: Run contract preflight & high-stakes marker check
    Server-->>User: SSE delta (streaming thinking, toolEvents[], steps[])
    alt Direct CLIs mode, High-Stakes, or Frontier-Only
        FX-->>Server: Fail-closed -> Direct Frontier Lead
        Server->>Lead: Route via engine-drivers (local or SSH)
        Lead-->>Server: Live tool traces + answer + live git diffs
    else Hosted TE Orch opted-in (Frontier / Local / Mixed)
        FX-->>Server: Preflight green -> Metadata-only routing request
        Server->>API: POST /decide (providers, models, efforts, mode, prompt length)
        API-->>Server: Routing decision (or 1.5s fail-open local fallback)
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
| `GET` / `POST` | `/api/tesolo/sessions` & `/api/tesolo/dock` | List live bundled TESolo sessions or dock/detach them inside TEHarness. |
| `GET` / `POST` | `/api/instances/*` | Embedded Agent Launcher routes for local GPUs, Colab, cloud rentals, and optional HPC targets. |
| `POST` | `/api/teci-api/health` | Probe configured opt-in hosted routing endpoint health. |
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
| `GET` (web socket) | `/api/window?id=&cols=&rows=&view=&lead=` | One TUI in a window: its screen to the page, keys, mouse and size back. |
| `GET` / `POST` | `/api/connect/browser` | Inspect or control signed-in website browser access (`allowed`, 6-digit approval `digits`, `forget`, `refuse`). |
| `GET` / `HEAD` | `/*` | Serves the GUI (`/` from `web/app/`) and TUI window (`/terminal/` from `web/`). |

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
| `TE_ORCH_URL` | `https://toolsenabled.ai/api/v1/te-orch` | Opt-in hosted TE Orchestrator (`TE Orch`) base URL. |
| `TECI_API_KEY` | *(unset)* | ToolsEnabled account API key for opt-in hosted TE Orch (`https://toolsenabled.ai/account/`; never leaked in `/api/state`). |
| `TECI_LOCAL_URL` | *(unset / off)* | Optional local GPU / Ollama inference endpoint probed for `/health` only when explicitly set (`--llm-url` overrides). |

## 7. Published Research References

The harness design builds on the following publicly available preprints:

- **TEAA:** [Zenodo 23757776](https://zenodo.org/records/23757776)
- **f(x):** [Zenodo 23757785](https://zenodo.org/records/23757785)
- **Head Gasket Bench:** [Zenodo 23439764](https://zenodo.org/records/23439764)
- **Byte-Interval Mediation:** [Zenodo 23439871](https://zenodo.org/records/23439871)
