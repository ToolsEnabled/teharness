# Security Policy

## Local-Only Credentials Guarantee

TEHarness is designed so that your provider subscriptions and credentials remain strictly under your local control:

1. **`Direct CLIs` by Default (Zero Phone-Home):** Out of the box, TEHarness makes **zero** ToolsEnabled phone-home requests. Your installed CLIs, BYOK keys, and local/rented GPUs connect directly under your own sessions; optional hosted **TE Orchestrator (`TE Orch`)** routing (`https://toolsenabled.ai/api/v1/te-orch`) is strictly opt-in via TELogins.
2. **No Server-Side Pooling of Consumer Logins:** TEHarness never uploads, pools, proxies, or shares user consumer subscription logins (`agy`, `codex`, `claude`, `grok`, or custom CLIs) on any remote server. All provider CLIs run directly on your own machine (or on your own remote SSH machines via `ssh -T -o BatchMode=yes -o ForwardAgent=no` with zero credential copying — see [docs/COMPUTERS.md](docs/COMPUTERS.md)).
3. **Zero Extraction of Vendor OAuth Caches & Non-Blocking `PATH` Probing:** The local TELogins router (`server/lib/telogins-local.mjs`) detects installed CLIs via bounded, `PATH`-keyed cached `PATH` lookups (15s TTL, timeout-guarded async refresh so slow FUSE/NFS mounts never freeze the hub) and read-only `--version` only. It does not read, copy, or export private vendor OAuth token files or browser cookies.
4. **Crash-Safe Local Storage & Permissions:** Optional user-configured API keys (such as `TECI_API_KEY` for the hosted offload API or BYOK provider keys) and failover preferences are persisted solely in local `state/telogins-local.json` with owner-only `0600` permissions on POSIX or the state directory’s inherited ACL on Windows (`%LOCALAPPDATA%\teharness`). Runtime state (`state/harness-state.json`) is written atomically via `server/lib/store.mjs` alongside a single previous-good backup (`.bak`, `0600`); unreadable or corrupt primary files are durably quarantined to `.corrupt-<timestamp>-<id>` before recovering from `.bak`. Active CLI PIDs are journaled locally (`server/lib/cli-process-journal.mjs`) so orphan processes from crashed hubs are reaped cleanly on restart, secret-scrubbed audit logs (`state/events.jsonl`) use the same platform permissions, `state/` is excluded by `.gitignore` and `npm pack`, and `scripts/release-preflight.sh` verifies world-readable modes on every packed release file.
5. **Strict Read Masking & Safe Execution:** All HTTP read surfaces (`GET /api/state`, `GET /api/telogins`, `GET /api/doctor`, and SSE `GET /api/events` snapshots) return masked key indicators only and never emit raw API keys. Local CLI drivers (`server/lib/engine-drivers.mjs`, `server/lib/safety-guard.mjs`) launch with `shell: false`, scrubbed environment variables, and workspace boundary checks; `server/lib/git-worktree.mjs` fences `.env` and secret files out of live diffs and `.teharness-wt-*` worktrees.
6. **Single-User Loopback API Boundary:** The local HTTP/SSE hub API is designed for single-user local operation on `127.0.0.1:45280` and does **not** implement multi-user/multi-tenant API authentication. Cross-origin browser reads and DNS-rebinding `Host` headers are blocked (`server/lib/local-request-guard.mjs`), and binding to any non-loopback address is refused unless `TEHARNESS_ALLOW_NETWORK_BIND=1` is explicitly set. Never expose the raw hub port to an untrusted network or shared multi-user host; if remote access is required, tunnel over SSH or place it behind authenticated TLS termination. Local state files and keyfiles (`state/telogins-local.json`, TEVault `vault.key`) rely on OS user isolation (`0600` / user ACLs) and host disk encryption.
7. **Fail-Closed High-Stakes Routing & Hardened Opt-In TE Orch Client:** The `TEAA`/`f(x)` checked contract client enforces fail-closed guards for high-stakes operations (deployments, authentication, billing, secrets, credential changes, and wide multi-file refactors), keeping sensitive work on your direct frontier lead rather than offloading to external lightweight workers. When hosted **TE Orchestrator (`TE Orch`)** routing (`https://toolsenabled.ai/api/v1/te-orch`) is opted in, the thin metadata-only client (`server/lib/te-orch/`) sends strictly non-sensitive routing metadata (zero prompt text, code, file paths, or account IDs) with a bounded 1.5s timeout and fail-open local fallback, while `server/lib/api-client.mjs` enforces `Retry-After` cooldowns, bounded timeouts, and fail-closed error handling.
8. **Desktop Window Origin Containment (`desktop/teharness-window.js`):** The native WebKitGTK desktop wrapper restricts top-frame navigation strictly to the local hub origin (blocking cross-origin redirects, `file://`, and `data:` navigations), delegates only explicit user clicks on `http(s)`/`mailto` links to the system browser, isolates web data/cache directories under mode `0700`, bounds renderer crash restarts, and exits cleanly on `SIGHUP`/`SIGINT`/`SIGTERM`.
9. **Scoped Delegation, Cross-Workstation Reach, Resource Admission & Approval Timeouts:** When a lead delegates subtasks via `teharness worker` (`bin/worker-command.mjs`, `server/lib/worker-delegation.mjs`), the server derives a scoped `TEHARNESS_RUN_TOKEN` (HMAC of the operator token over mode, workspace, and lead) bound to that lead, workspace, and loopback hub URL: delegation (`worker-command`) is accepted only while a turn of that lead is active, while cross-workstation reach (`workstation-exec`) remains valid for that lead across api-only turns and hub restarts within its mode and placement. Local CPU admission (`server/lib/resource-admission.mjs`) and remote SSH worker leases (`server/lib/remote-lease.mjs`) respect per-workspace computer allowlists and concurrency caps, while pending approval requests (`server/lib/approvals.mjs`) enforce bounded fail-closed timeouts so unattended runs never hang or auto-approve destructive actions.
10. **3-Tier Workspace Isolation (`standard`, `encrypted-folder` shown as *Fenced Folder* + `bwrap`, `microvm-luks2`):** Protected workspaces enforce upward-only isolation bindings (`409 ISOLATION_DOWNGRADE_REFUSED`), per-workspace isolated Knowledge & TEVault stores, a Tier-2 *Fenced Folder* with Linux `bwrap` mount/PID/IPC/UTS namespace fencing (`server/lib/portal-fence.mjs`) and a per-workspace key with per-member envelopes (`server/lib/workspace-encryption.mjs`). **Tier 2 does not encrypt the folder's files on disk:** the AES-256-GCM folder sealing in `workspace-encryption.mjs` is not wired into runs, so its files rely on host disk encryption (`GET /api/workspaces/isolation-host` reports `atRestEncryption` per tier). Encryption at rest is Tier 3: opt-in KVM + guest-side LUKS2 (`AES-256-XTS` 512-bit, Argon2id) MicroVMs (`server/lib/workspace-microvm.mjs`, `server/lib/workspace-microvm-runtime.mjs`, `server/lib/microvm-mcp.mjs`). MicroVMs prohibit plaintext memory snapshots (`403 PLAINTEXT_SNAPSHOT_PROHIBITED`, `-monitor none -no-reboot`), run with zero guest network (`-nic none`), unlink their one-shot LUKS2 unlock channel immediately after guest unlock, and run clean `sync -> umount -> cryptsetup close -> poweroff` on stop or hub shutdown. Hardware telemetry honestly distinguishes KVM VT-x/AMD-V EPT isolation from datacenter confidential RAM silicon (`confidentialRamSupported` for AMD SEV-SNP / Intel TDX). See [docs/WORKSPACE-ISOLATION.md](docs/WORKSPACE-ISOLATION.md).
11. **Operator Sign-In for the Hub API:** Every `/api/*` request needs the operator token (`<state>/operator-token`, 0600, sent by the TUI and CLI as `Authorization: Bearer`) or a browser session that a one-time sign-in code (`teharness gui`, `teharness auth login-url`) turned into an `HttpOnly; SameSite=Strict` cookie (`server/lib/operator-auth.mjs`). A TEHarness program sends its token only after the hub answers a fresh challenge with it (`/health/operator-proof`), so a program that takes over the port cannot collect it. Worker run tokens and per-lead TECI capabilities authorize only their own routes. A new install requires sign-in at once; an upgraded install gets a recorded 14-day transition (`teharness auth status`, `teharness auth enforce`). Limits: the token protects the hub from other OS accounts, not from programs running as the same user that can read the state folder; and browser cookies are scoped by host, not port, so the session cookie is also sent to other web servers on 127.0.0.1 visited by the same browser.
12. **TEVault Key Custody:** New vaults keep their key in the OS credential store on macOS (Keychain) and Windows (DPAPI, CurrentUser) when it answers without a prompt; otherwise, and by default on Linux, in `vault.key` (0600) beside the vault, because agents reach TEVault headless over SSH where the Linux Secret Service is usually locked. `TEVAULT_KEY_STORE=auto|os|file` chooses; `tevault key-store migrate --to os|file` moves an existing key after proving the vault opens with the new copy. Key and settings files that other OS users could read (`vault.key`, `telogins-local.json`) are refused, not used, until made private.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.4.x` | Yes |

## Reporting a Vulnerability

If you discover a security vulnerability in TEHarness, please report it privately rather than opening a public issue:

- **Contact:** `security@toolsenabled.ai`
- **Include:** Affected component or file path, reproduction steps or proof of concept, potential impact, and any suggested remediation.

### Response Expectations

- We aim to acknowledge vulnerability reports within **48 hours**.
- Confirmed vulnerabilities will be prioritized for a fix and coordinated disclosure.
- Please allow reasonable time to investigate and release a patch before publishing exploit details.

## Scope & Safe Harbor Boundary

ToolsEnabled enforces an explicit **two-tier security research boundary**:

### 1. In-Scope (Good-Faith Safe Harbor — Public Local Codebase ONLY)

Good-faith security research is welcome and protected under safe harbor **strictly** when conducted locally against this public `ToolsEnabled/teharness` (`FSL-1.1-MIT`) codebase running on your own machine or isolated local clone, and reported responsibly before public disclosure via **GitHub Private Vulnerability Reporting** on `ToolsEnabled/teharness` or by emailing `security@toolsenabled.ai`:

- Local HTTP/SSE server, authentication, and request guards (`server/teharness-server.mjs`, `server/lib/*`)
- CLI, bundled launchers (`tesolo`, `instance-manager`), self-updater, and desktop launcher (`bin/teharness.mjs`, `bin/tesolo.mjs`, `bin/instance-manager.mjs`, `bin/worker-command.mjs`, `tesolo/`, `instance-manager/`, `server/lib/self-update.mjs`, `desktop/teharness-window.js`, `server/lib/app-launcher.mjs`)
- Local TELogins credential storage, TEVault key handling, permission enforcement, and secret masking (`server/lib/telogins-local.mjs`, `server/lib/store.mjs`, `server/vendor/connectors/tevault/`)
- CLI driver safety guard, remote SSH quoting, git worktree fencing, and Autonomous Doctor boundaries (`server/lib/safety-guard.mjs`, `server/lib/remote-shell.mjs`, `server/lib/git-worktree.mjs`, `server/lib/doctor-engine.mjs`)
- Checked contract guard bypasses and thin-client metadata boundaries (`server/lib/fx-contract.mjs`, `server/lib/te-orch/`)
- TEHarness GUI (`web/`, `server/lib/tui-window.mjs`, `server/lib/window-host.mjs`) XSS, injection, or origin handling
- TEHarness TUI (`tui/teharness-tui.mjs`) escape-sequence injection or terminal safety bugs
- Standalone packaging installers and CI/PR gate integrity (`packaging/`, `scripts/`, `.github/`)

### 2. Strictly Out-of-Scope (Explicitly NO Safe Harbor — Hosted Servers, APIs & Infrastructure)

**There is NO safe harbor and NO authorization** to scan, probe, fuzz, load-test, credential-stuff, scrape, bypass authentication, or run security testing of any kind against:

- `https://toolsenabled.ai` or any ToolsEnabled domains, subdomains, or hosted web properties
- Any hosted ToolsEnabled API endpoints (including `/api/v1/te-orch`, authentication, billing, relay, or download endpoints)
- Any hosted cloud infrastructure, databases, or third-party hosting providers operated by ToolsEnabled
- Any other users' accounts, workspaces, sessions, or data
- Third-party provider CLIs (`agy`, `codex`, `claude`, `grok`), which should be reported directly to their respective vendors

Testing against hosted ToolsEnabled servers, APIs, or infrastructure is **explicitly unauthorized**. Always run security research exclusively against a local checkout or local mock endpoints on `127.0.0.1`.
