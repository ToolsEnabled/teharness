# Computers, Models, Subscriptions, Workers & Limit Handling — Backend API Contract

This document defines the HTTP and SSE state contract for multi-computer leads and workers, the dynamic model/effort catalog, per-computer subscriptions (`accountId`), and subscription limit handling.

**Status markers:**
- `[built]` — implemented and tested on this branch.

**Zero-config defaults:**
- `"This computer"` (`id: "local"`) always exists and requires no setup.
- All optional fields on lead and worker creation have sensible defaults (`computerId: "local"`, first installed vendor on that computer, `accountId: null` = Automatic, first model for that vendor, model's `defaultEffort`).
- Error responses use `{ ok: false, error: "<machine_code>", message: "<one-line actionable guidance>" }`.

---

## 1. Computers (`[built]`)

Remote computers are stored in `<stateDir>/computers.json` (mode `0600`), never in shipped code. TEHarness connects over SSH using `ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ForwardAgent=no -x <sshTarget> -- <command>`, with every remote value quoted via `shellQuote`. Credentials are never copied between computers.

### `Computer` object

Returned in `GET /api/computers` (`computers[]`), `POST /api/computers` (`computer`, `computers[]`), `GET /api/state` (`state.computers[]`), and SSE `state` events.

```json
{
  "id": "buildbox",
  "name": "Build Box",
  "local": false,
  "sshTarget": "buildbox",
  "addedAt": "2026-12-01T20:00:00.000Z",
  "reachable": true,
  "home": "/srv/dev",
  "clis": { "claude": true, "codex": true, "grok": false, "agy": true },
  "vendors": ["antigravity", "codex", "claude"],
  "probe": {
    "at": "2026-12-01T20:00:02.000Z",
    "reachable": true,
    "clis": { "claude": true, "codex": true, "grok": false, "agy": true },
    "home": "/srv/dev",
    "folder": "~/repo",
    "folderExists": true,
    "error": null,
    "elapsedMs": 312
  }
}
```

For `"This computer"`: `id` is `"local"`, `name` is `"This computer"`, `local` is `true`, `sshTarget` is `null`, `reachable` is `true`, `home` is `"~"`. `"ollama"` appears in `vendors` only on `"local"` when BYO Local is enabled. For an unprobed or unreachable remote computer, `reachable` is `false`, `clis` is `null`, and `vendors` is `[]`.

### `GET /api/computers`

Returns all computers (`"local"` first, followed by saved remote computers):

```json
{
  "ok": true,
  "computers": [ /* Computer[] */ ],
  "loadError": null
}
```

### `POST /api/computers`

Dispatches by `action`:

1. **Upsert (`action: "upsert"`)** — add a new remote computer or update an existing one by `id`.
   - Request:
     ```json
     {
       "action": "upsert",
       "id": "buildbox",
       "name": "Build Box",
       "sshTarget": "buildbox",
       "probe": true,
       "folder": "~/repo"
     }
     ```
     `id`, `probe`, and `folder` are optional. `sshTarget` must be an SSH config alias or `user@host` (letters, digits, `.`, `_`, `-`, `@`; cannot start with `-`).
   - Response `200`:
     ```json
     {
       "ok": true,
       "action": "upsert",
       "computer": { /* Computer */ },
       "probe": { /* ProbeResult | null */ },
       "computers": [ /* Computer[] */ ],
       "state": { /* full state snapshot */ }
     }
     ```

2. **Remove (`action: "remove"`)** — remove a saved remote computer (refused if any lead still uses it).
   - Request: `{ "action": "remove", "id": "buildbox" }`
   - Response `200`: `{ "ok": true, "action": "remove", "removedId": "buildbox", "computers": [], "state": {} }`

3. **Probe (`action: "probe"`)** — read-only check of reachability, installed CLIs (`claude`, `codex`, `grok`, `agy`), home folder, and optionally whether `folder` exists there.
   - Request: `{ "action": "probe", "id": "buildbox", "folder": "~/repo" }` (`id` defaults to `"local"`, `folder` is optional).
   - Response `200`:
     ```json
     {
       "ok": true,
       "action": "probe",
       "computer": { /* Computer */ },
       "probe": { /* ProbeResult */ },
       "computers": [ /* Computer[] */ ],
       "state": { /* full state snapshot */ }
     }
     ```
     When a remote computer cannot be reached, the HTTP status is still `200` and `probe.reachable` is `false` with a one-line `probe.error` (`"Could not be checked: ..."`).

### Computer error codes

| HTTP | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid_action` | `action` is not `upsert`, `remove`, or `probe`. |
| 400 | `name_required` | Missing or empty computer name. |
| 400 | `name_reserved` | Name `"This computer"` is reserved for `"local"`. |
| 400 | `ssh_target_required` | Missing `sshTarget`. |
| 400 | `ssh_target_invalid` | Invalid characters or leading `-` in `sshTarget`. |
| 400 | `local_protected` | Attempted to remove `"local"`. |
| 404 | `computer_not_found` | No saved computer with that `id`. |
| 409 | `name_taken` | Another computer already uses that name. |
| 409 | `too_many_computers` | Maximum of 32 remote computers reached. |
| 409 | `computer_in_use` | One or more leads are still assigned to that computer. |
| 409 | `computers_file_invalid` | `computers.json` on disk is corrupt JSON; refused to overwrite. |

---

## 2. Model Catalog & Honest Effort (`[built]`)

### `GET /api/models` (`[built]`)

The hub asks the vendors' own programs (`claude`, `codex`, `agy`, `grok`) which models each signed-in account may use, and keeps the last good answer in `<stateDir>/model-lists.json`. The terminal, the browser view and TESolo read this one list, so a model that a vendor adds appears by itself and one that it removes leaves the choice. The programs are asked in the background: when the hub starts, after a program was updated, when somebody opens the model list and every four hours. No turn is started and nothing is charged.

- `models`: the newest version of every model family, first the one that a new lead gets. `isNew` marks a model for its first week.
- `moreModels`: earlier versions, and models of another vendor. The lists do not show them; `/model NAME` and typing in the terminal's list find them.
- `modelCatalog.lists[vendor]`: `source` is `program`, or `release` until the program has answered; `at` is the time of the answer; `reading` and `failed` say whether the program is being asked now or did not answer. A program that does not answer changes nothing: its last list stays, with its age.
- A lead whose model was removed keeps it. Its `modelGone` names the model and its `successor`, and a note in its chat says so. A request for a removed model is refused with `400 model_removed` and names the successor.

The same data is part of `GET /api/state` as `state.modelCatalog` and `state.providers[vendor]`.

```json
{
  "ok": true,
  "modelCatalog": {
    "source": "built-in",
    "file": "models.json",
    "loadedAt": "2026-12-22T20:00:00.000Z",
    "error": null,
    "replacedVendors": [],
    "lists": {
      "claude": { "source": "program", "at": "2026-12-22T20:00:04.000Z", "reading": false, "failed": false }
    }
  },
  "providers": {
    "claude": {
      "id": "claude",
      "name": "Claude Code",
      "short": "CLD",
      "models": [
        {
          "id": "claude-opus-5-6",
          "label": "Claude Opus 5.6",
          "short": "Opus 5.6",
          "efforts": ["low", "medium", "high", "xhigh", "max"],
          "defaultEffort": "high",
          "effortInModelId": false,
          "isNew": true
        }
      ],
      "moreModels": []
    }
  }
}
```

### `POST /api/models/renew` (`[built]`)

Asks the programs whose list is older than ten minutes. It answers at once with the vendors that are being asked (`"reading": ["codex"]`); the new list follows with the next state. The windows send this when the model list opens.

### `POST /api/models/reload` (`[built]`)

Re-reads `<stateDir>/models.json`. If valid, updates the active catalog and broadcasts state. If invalid, returns `400` and leaves the previous catalog untouched.

- Success `200`: `{ "ok": true, "modelCatalog": {}, "providers": {}, "state": {} }`
- Failure `400`: `{ "ok": false, "error": "models_json_invalid", "message": "...", "modelCatalog": {} }`

### `<stateDir>/models.json` format

An object keyed by vendor (`claude`, `codex`, `antigravity`, `grok`, `ollama`). Top-level keys starting with `$` and `"comment"` are ignored. You only need it to fix a list yourself: a vendor that is present keeps exactly this list, and the others follow their programs.

```json
{
  "claude": [
    {
      "id": "claude-opus-5-5",
      "label": "Claude Opus 5.5",
      "short": "Opus 5.5",
      "efforts": ["low", "medium", "high", "xhigh", "max"],
      "defaultEffort": "high"
    }
  ],
  "antigravity": [
    {
      "id": "gemini-4-neon",
      "label": "Gemini 4 Neon",
      "short": "Gem 4 Neon",
      "efforts": ["low", "medium", "high", "xhigh"],
      "defaultEffort": "high",
      "effortInModelId": true
    },
    {
      "id": "gemini-4-hydrogen",
      "label": "Gemini 4 Hydrogen",
      "short": "Gem 4 Hydro",
      "efforts": ["low", "medium", "high", "xhigh"],
      "defaultEffort": "high",
      "effortInModelId": true
    },
    {
      "id": "gemini-pro-orchestrator-neon",
      "label": "Gemini Orchestrator Neon",
      "short": "Gem Orch Neon",
      "efforts": [],
      "defaultEffort": null
    }
  ]
}
```

**Model entry fields:**
- `id` (required): 1–80 chars matching `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$`, unique per vendor.
- `label` (optional): display label (defaults to `id`, max 60 chars).
- `short` (optional): short badge label (defaults to first 16 chars of `label`).
- `efforts` (optional, default `[]`): subset of `["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]`.
- `defaultEffort` (optional): must be in `efforts` or `null`. Defaults to `"high"` if present in `efforts`, else `efforts[0]`, else `null`.
- `effortInModelId` (optional boolean, default `false`): when `true`, the CLI receives `<id>-<effort>` as the model ID and no separate effort flag.

### Effort delivery per CLI & honest validation

- `claude`: `--effort <effort>`
- `codex`: `effort` field in `turn/start`
- `grok`: `--reasoning-effort <effort>`
- `antigravity`: `<id>-<effort>` when `effortInModelId: true`
- `ollama`: no effort setting (`efforts: []`)

**Honest effort rule:** Effort is never silently clamped. Passing `null`, `""`, or `"auto"` picks `model.defaultEffort` (which is `null` if `model.efforts` is empty). Passing any other value not in `model.efforts` (including any non-empty value on a model with `efforts: []`) is refused with:

- HTTP `400`: `{ "ok": false, "error": "invalid_effort", "message": "<Model> accepts effort: ..." }` (or `"<Model> does not accept an effort setting."`)

Status: `[built]` across `POST /api/leads`, `PATCH /api/leads/:id`, `POST /api/leads/:id/message`, `POST /api/broadcast`, and `POST /api/leads/:id/dispatch-worker` (including models with `efforts: []`).

---

## 3. Subscriptions per Computer (`GET /api/telogins`, `POST /api/telogins`)

Subscriptions are scoped to a single computer via `computerId` (`"local"` or a saved remote computer ID). Credentials never move between computers.

### TEVault and ToolsEngine in a live Codex lead

TEHarness launches Codex with the selected account’s `profileDir` as `CODEX_HOME`. Codex loads MCP servers from that profile on the execution computer. A terminal using a different profile can therefore offer a different set of tools. TEHarness bundles both stdio connectors. Run `teharness connectors "/path/to/workspace"` on the execution computer to generate MCP entries using the installed Node and launcher paths. Use those entries for missing registrations in the selected local provider profile. Keep its existing connectors, tool approvals and permission mode. For Codex, check each registration with `codex mcp get` using the lead’s `CODEX_HOME`.

ToolsEngine requires Node 22.14 or later and system tar. It verifies and extracts the shipped archive into the user cache on first use. The selected directory is its workspace. It discovers a local Chrome, Edge or Chromium executable, or uses `TEHARNESS_BROWSER_EXECUTABLE`. Without a browser, workspace tools remain available. Call `system_status` to check the workspace and browser mode.

TEVault requires Node 22.13 or later. It uses the user’s application data directory or the store selected by `TEVAULT_HOME`. Set `TEVAULT_GROUPS` in the registration when limiting the tool groups. Call `vault_list` to check the opaque inventory. The portable runtime paths and ToolsEngine archive checksum are in `server/vendor/connectors/manifest.json`, relative to that file.

### Account fields (`[built]`)

Each entry in `GET /api/telogins` (`accounts[]`) and `state.telogins.accounts[]` includes:

```json
{
  "id": "acc-claude-local",
  "provider": "claude",
  "short": "CLD",
  "label": "Claude Code (claude)",
  "authKind": "local-cli",
  "cliBin": "claude",
  "cliDetected": true,
  "cliLocation": "~/.local/bin/claude",
  "enabled": true,
  "priority": 1,
  "health": "healthy",
  "computerId": "local",
  "profileDir": null,
  "isLimited": false,
  "limitedUntil": null,
  "limitedReason": null,
  "limitedResetText": null
}
```

- `health` values: `"healthy"`, `"cli-not-found"`, `"disabled"`, `"not-checked"`, `"rate-limited"`, `"key-missing"`, `"unknown"`.
- For remote accounts (`computerId !== "local"`):
  - `authKind` must be `"local-cli"` and `provider` must be one of `antigravity`, `codex`, `grok`, `claude`.
  - `profileDir` (optional) must start with `/` or `~/` and is expanded on the remote computer.
  - If no accounts are configured for a vendor on a remote computer, leads/workers run using that computer's own default CLI sign-in, shown as `"default sign-in on <computerName>"`.

### `POST /api/telogins` additions

- `action: "add"` / `"upsert"` (`[built]`): accepts optional `computerId` (defaults to `"local"`) and `profileDir`.
  - Errors: `400 invalid_computer_id`, `404 computer_not_found`, `400 remote_needs_cli`, `400 invalid_profile_dir`.
- `action: "update"` (`[built]`): updates `label`, `enabled`, `note`, `profileDir`.
- `action: "clear_limit"` (`[built]`): `{ "action": "clear_limit", "id": "<accountId>" }` clears `limitedUntil` / `limitedReason` / `limitedResetText` manually.
  - Errors: `404 account_not_found`.

---

## 4. Leads (`POST /api/leads`, `PATCH /api/leads/:id`, `POST /api/leads/:id/interrupt`)

### `POST /api/leads` (`[built]`)

Request body (all fields optional; sensible zero-config defaults apply):

```json
{
  "computerId": "local",
  "provider": "claude",
  "accountId": null,
  "model": "claude-sonnet-5-5",
  "effort": "high",
  "name": "API Lead",
  "workspace": "~/project",
  "folder": "(alias for workspace)",
  "mode": "ACT",
  "branch": "feat/api-lead",
  "pinToSide": false,
  "speed": "normal"
}
```

- `accountId`: `null`, `""`, or `"auto"` means **Automatic** (first enabled, non-limited subscription of that vendor on `computerId`). Otherwise must be an enabled `local-cli` subscription ID belonging to `(provider, computerId)`.
- `workspace` / `folder`: accepted interchangeably (`workspace` takes precedence if both are provided; `[built]`). Defaults to server workspace on `"local"`, or `computer.probe.home || "~"` on remote computers.
- Response `201`: `{ "ok": true, "lead": { /* Lead */ }, "state": { /* full state */ } }`.

### New fields on `Lead` (`[built]`)

```json
{
  "computerId": "buildbox",
  "computerName": "Build Box",
  "accountId": null,
  "accountLabel": "default sign-in on Build Box",
  "accountInfo": {
    "accountId": null,
    "mode": "auto",
    "label": "default sign-in on Build Box",
    "effectiveId": null,
    "effectiveLabel": "default sign-in on Build Box",
    "isDefaultSignIn": true,
    "isLimited": false,
    "limitedUntil": null,
    "limitedResetText": null
  },
  "model": "claude-sonnet-5-5",
  "modelLabel": "Claude Sonnet 5.5",
  "modelShort": "Sonnet 5.5",
  "modelEfforts": ["low", "medium", "high", "xhigh", "max"],
  "effort": "high",
  "remoteDiskNotice": "Git diffs, worktrees, and PR staging are not available for leads on another computer yet."
}
```

`remoteDiskNotice` is present only when `computerId !== "local"`.

### `PATCH /api/leads/:id` (`[built]`)

Accepts any subset of: `provider`, `accountId`, `model`, `effort`, `mode`, `name`, `workspace` (or `folder`), `active`, `clearUnread`, `pinnedSide`, `agents`, `speed`.

- `computerId` cannot be changed after spawn (spawn a new lead instead).
- Changing `provider` resets `accountId` to `null` (unless a valid `accountId` for the new vendor is included) and resets `cliSession`.
- Changing `accountId` resets `cliSession`.
- Response `200`: `{ "ok": true, "lead": { /* Lead */ }, "state": { /* full state */ } }`.

### Lead error codes

| HTTP | `error` | Meaning |
| --- | --- | --- |
| 400 | `unknown_provider` | `provider` is not in the catalog. |
| 400 | `remote_provider_unsupported` | `ollama` selected on a remote computer. |
| 400 | `computer_unreachable` | Remote computer's last probe reported unreachable. |
| 400 | `cli_not_installed` | Remote computer's last probe confirmed that vendor CLI is missing. |
| 400 | `invalid_account` | Non-automatic `accountId` supplied for `ollama`. |
| 400 | `account_not_found` | `accountId` does not match any `local-cli` subscription. |
| 400 | `account_vendor_mismatch` | `accountId` belongs to a different vendor. |
| 400 | `account_computer_mismatch` | `accountId` belongs to a different computer. |
| 400 | `account_disabled` | `accountId` is disabled in TELogins. |
| 400 | `invalid_effort` | `effort` is not accepted by the chosen model. |
| 400 | `remote_not_available` | Called `/pr` or `/worktree` on a remote lead. |
| 404 | `computer_not_found` | `computerId` is not `"local"` and not saved. |
| 404 | `lead_not_found` | Unknown lead ID. |

### `POST /api/leads/:id/interrupt` (`[built]`)

Stops an active turn on `"local"` or a remote computer (awaiting remote process-group cleanup over SSH).

When the state snapshot advertises `targetedLeadStop`, a client may include
`assistantMessageId` to stop the displayed turn, or `submittedRequestId`
to stop a particular direct send. The latter accepts the original message
request ID on the addressed lead, follows automatic routing, and removes the
prompt if it is still queued. A completed turn leaves its successor running.
`stopResult` reports `removed_from_queue`, `already_finished`, or
`not_accepted` when the request did not interrupt a running turn.

- Response `200`:
  ```json
  {
    "ok": true,
    "interrupted": true,
    "killedPid": 12345,
    "remoteStop": { "result": "clean", "pid": 43210 },
    "lead": { /* Lead */ },
    "state": { /* full state */ }
  }
  ```
  `remoteStop` is `null` for local leads; for remote leads `result` is `"clean"`, `"left"`, or `"not-ours"`.

---

## 5. Named workspaces

A workspace groups leads and computers under a stable ID. A computer can belong to more than one workspace and can have different worker permissions in each. Leads in the same workspace can use different folders. Opening a lead in another folder keeps its workspace selection.

Create a workspace using `POST /api/workspaces`. Save the returned ID and use it as `workspaceId` when creating a lead. For example, this request attaches two computers and lets only the build box run workers.

```json
{
  "name": "Backend",
  "computerId": "buildbox",
  "passkeySharing": "inherit",
  "computers": [
    { "computerId": "local", "allowWorkers": false },
    { "computerId": "buildbox", "allowWorkers": true }
  ]
}
```

Use `GET /api/workspaces` to list the saved workspaces and `PATCH /api/workspaces/:id` (or `POST /api/workspaces` with `action: "upsert"`) to change one. Optional `passkeySharing` (`"inherit"` default, `"on"`, or `"off"`) sets workspace-level hardware passkey policy (for example, `"off"` blocks hardware passkey assertions inside that workspace even on a computer where passkey sharing is enabled). The optional `path` gives a starting folder. Each lead records its own execution folder in `workspace`. Worker placement also requires an available execution connection to the target computer.

---

## 6. Workers on Any Computer (`[built]`)

A worker is a single CLI run with its own `objective`, targeting any saved computer and folder, using the same local/remote SSH runner as leads.

### `POST /api/leads/:id/dispatch-worker`

Request body (all fields optional except `objective` / `prompt` / `title` defaults):

```json
{
  "objective": "Run unit tests and summarize any failures",
  "prompt": "(alias for objective)",
  "title": "Test check",
  "computerId": "buildbox",
  "folder": "~/repo",
  "workspace": "(alias for folder)",
  "provider": "claude",
  "model": "claude-sonnet-5-5",
  "effort": "high",
  "accountId": null,
  "mode": "READ",
  "kind": "local",
  "touchedFiles": [],
  "checks": []
}
```

Defaults:
- `computerId`: parent `lead.computerId` (`"local"`)
- `folder` (or `workspace`): parent `lead.workspace` (or remote `probe.home || "~"` when dispatching onto a different remote computer without an explicit folder)
- `provider`: parent `lead.provider`
- `model`: parent `lead.model` (if `provider` unchanged) or first model of `provider`
- `effort`: parent `lead.effort` (if accepted by model) or `model.defaultEffort`
- `accountId`: parent `lead.accountId` (if `provider` and `computerId` unchanged) else `null` (Automatic)
- `mode`: parent `lead.mode` (`"ACT"` or `"READ"`)

#### Fail-closed preflight in `live-cli` mode (when `kind !== "teci-api"`)

Before starting a live worker, the backend verifies every precondition and refuses with `400` / `404` if any fails (nothing is started, no worker is added):

| HTTP | `error` | Condition |
| --- | --- | --- |
| 404 | `lead_not_found` | Unknown lead ID. |
| 404 | `computer_not_found` | `computerId` does not exist. |
| 400 | `unknown_provider` | Unknown `provider`. |
| 400 | `remote_provider_unsupported` | `ollama` on a remote computer. |
| 400 | `invalid_effort` | `effort` not accepted by `model`. |
| 400 | `invalid_account` / `account_*` | Invalid, mismatched, or disabled `accountId`. |
| 400 | `computer_unreachable` | Remote SSH probe failed. |
| 400 | `folder_not_found` | `folder` does not exist on the target computer. |
| 400 | `cli_not_installed` | Vendor CLI is not installed on the target computer (or BYO Local URL not configured). |
| 400 | `subscription_limited` | Pinned subscription or all enabled subscriptions for that vendor on that computer are rate-limited. |
| 400 | `subscription_unavailable` | Pinned subscription unavailable or all subscriptions for that vendor on that computer are disabled. |

#### Response `201` & `Worker` object

Existing worker fields are preserved so existing UIs keep rendering, with placement and result fields added:

```json
{
  "ok": true,
  "worker": {
    "id": "w_a1b2c3",
    "name": "worker-buildbox-1b2",
    "role": "Remote Worker (Build Box)",
    "placement": "remote",
    "provider": "claude",
    "model": "claude-sonnet-5-5",
    "modelLabel": "Claude Sonnet 5.5",
    "effort": "high",
    "accountId": null,
    "accountLabel": "default sign-in on Build Box",
    "computerId": "buildbox",
    "computerName": "Build Box",
    "folder": "~/repo",
    "mode": "READ",
    "objective": "Run unit tests and summarize any failures",
    "nodes": 1,
    "status": "running",
    "elapsedSec": 0,
    "checks": ["preflight-0-open", "read-only-guard"],
    "kvSavings": "Build Box · ~/repo",
    "failClosed": false,
    "preview": false,
    "output": null,
    "error": null,
    "usage": null,
    "limitInfo": null,
    "remoteStop": null,
    "logs": [ "..." ],
    "receipt": null
  },
  "preflight": { /* fx preflight object */ },
  "state": { /* full state */ }
}
```

Terminal `status` values for a live worker:
- `"done"` — CLI completed cleanly (`output` has the answer, `usage` has `{ inputTokens, outputTokens, cachedTokens }` when reported by the CLI).
- `"failed"` — CLI exited with error, timed out, or refused (`error` has the plain reason).
- `"stopped"` — stopped by operator (`POST .../stop`) or stopped by subscription limit (`limitInfo` populated; never marked verified).

#### Preview mode honesty

When `state.execMode === "preview"` (and not calling opt-in TECI API):
- No CLI is started.
- `worker.preview` is `true`, `worker.placement` is `"preview"`, `worker.kvSavings` is `"Preview only (not executed)"`.
- `worker.checks` includes `"preview-only"` and NEVER includes `"Verified"`, `"verified ✓"`, or `"local-verified ✓"`.
- `worker.output` and `worker.logs` state plainly that Preview mode is a dry run and to switch to Live CLI to execute the worker.

### `POST /api/leads/:id/workers/:workerId/stop` (`[built]`)

Stops an active worker cleanly. On a remote computer, runs the remote stop command over SSH and waits for confirmation so no remote processes remain behind.

- Request body (optional): `{ "reason": "Stopped by operator" }`
- Response `200`:
  ```json
  {
    "ok": true,
    "stopped": true,
    "workerId": "w_a1b2c3",
    "killedPid": 23456,
    "remoteStop": { "result": "clean", "pid": 54321 },
    "worker": { /* updated Worker */ },
    "state": { /* full state */ }
  }
  ```
- Error `404`: `lead_not_found` or `worker_not_found`.

---

## 7. Subscription Limit Status & Failover Fields (`[built]`)

When a vendor CLI reports a subscription/usage limit mid-turn (Claude Code `rate_limit` / `usage_limit_reached` / `rate_limit_event`, Codex `usageLimitExceeded` / `rateLimitExceeded`, Antigravity individual quota notice, Grok ACP quota/rate-limit error):

1. The exhausted subscription is marked limited in TELogins (`health: "rate-limited"`, `isLimited: true`, `limitedUntil`, `limitedReason`, `limitedResetText`) until the reset time, so it is skipped automatically.
2. If the lead (or worker) is on **Automatic** (`accountId: null`) and another enabled, non-limited subscription of the same vendor exists on the same computer:
   - TEHarness re-runs the same request on the next usable subscription.
   - The turn response records `failover`:
     ```json
     {
       "fromAccountId": "acc-claude-1",
       "fromAccountLabel": "Claude #1",
       "toAccountId": "acc-claude-2",
       "toAccountLabel": "Claude #2",
       "resetsAt": "2026-12-02T07:10:00.000Z",
       "resetsAtText": "11:10pm (America/Los_Angeles)"
     }
     ```
   - The assistant message text and worker logs state the switch plainly.
3. If the lead is pinned to a specific `accountId`, or no other usable subscription exists on that computer:
   - The turn NEVER completes as done and NEVER receives a check mark (`✓`).
   - `assistantMsg.turnStatus` is `"stopped: subscription limit reached"`.
   - `assistantMsg.limitInfo` is:
     ```json
     {
       "accountId": "acc-claude-1",
       "accountLabel": "Claude #1",
       "resetsAt": "2026-12-02T07:10:00.000Z",
       "resetsAtText": "11:10pm (America/Los_Angeles)",
       "rateLimitType": "five_hour",
       "reason": "You've hit your 5-hour limit · resets 11:10pm (America/Los_Angeles)",
       "alternativesCount": 1
     }
     ```
   - `assistantMsg.contract` (and `worker.receipt`) includes:
     ```json
     {
       "status": "stopped: subscription limit reached",
       "stopped": true,
       "limitReached": true,
       "resetsAt": "2026-12-02T07:10:00.000Z",
       "resetsAtText": "11:10pm (America/Los_Angeles)",
       "checks": [
         { "name": "preflight-0-open", "pass": true },
         { "name": "subscription-limit-reached", "pass": false }
       ]
     }
     ```
   - `worker.status` is `"stopped"` and `assistantMsg.text` states the reset time and what to do next in one plain line.

---

## 8. Passkey Sharing: Per Computer OR Per Workspace (`[built]`)

TEHarness lets you plug a physical FIDO2 / WebAuthn security key into your **view computer** (including a `Viewer only` laptop or tablet with `--allow-work` disabled) and selectively share hardware WebAuthn assertions scoped **either per computer or per workspace**.

1. **On your view computer** (opt-in source):
   - Local TUI over SSH or Connect: `teharness tui --ssh <hub> --share-passkey` (or run `/passkey share on` inside the TUI).
   - Background Connect daemon: `teharness connect --share-passkey [--passkey-targets local,dev-box]`.
   - CLI control: `teharness passkey share on [--targets <id1,id2|all>]` / `teharness passkey share off`.
2. **On your hub** (Per-Computer OR Per-Workspace scope + per-workspace overrides):
   - **Scope Mode (`computers` vs `workspaces`)**:
     - `computers` (default): enable or disable passkey relay per target computer.
     - `workspaces`: enable or disable passkey sharing per workspace. TEHarness activates virtual `/dev/uhid` relays on the union of computers attached to enabled workspaces while isolating disabled workspaces on the same computer (`TEVAULT_HARDWARE_SECURITY_KEY=0` across TEVault HTTP routes, Lead/Worker `tevault` MCP configs, and Lead/Worker process environments).
   - **Per-Workspace Policy (`ws.passkeySharing: "inherit" | "on" | "off"`)**:
     - `"inherit"` (default): follows the hub's active computer or workspace scope.
     - `"on"`: explicitly allows passkey sharing in this workspace (and activates relay on its attached work computers when hub passkey sharing is on).
     - `"off"`: explicitly blocks hardware passkey assertions in this workspace even when its computer is enabled.
   - **Terminal UI**: run `/passkey` (press `m` or `←/→` to switch `Per Computer` / `Per Workspace`, `Enter`/`Space` to toggle computers or workspaces, `t` for master ON/OFF), or set `Passkey:` per workspace in `/workspace`.
   - **CLI**: `teharness passkey on|off`, `teharness passkey mode <computers|workspaces>`, `teharness passkey workspace <id|name> [on|off]`, `teharness passkey workspaces <ws1,ws2,...>`, `teharness passkey source <auto|id>`, `teharness passkey target <id> [on|off]`.
3. **Security & Touch Cue**:
   - Only bounded CTAP2 assertion/registration/discovery commands (`0x01`, `0x02`, `0x04`, `0x08`, `0x0B`, `<= 1200` bytes) are relayed; PIN management (`0x06`) and device reset (`0x07`) are never forwarded.
   - When a selected target computer or workspace requests a physical touch (`CTAPHID_KEEPALIVE` status `2`), your view computer displays a click-through touch cue naming the action, relying-party domain, program, and requesting computer (`Security key: sign in to <rpId>, requested by <program> on <host>`).
   - TEVault (`vault_sign_in`, `vault_export_profile`) reads `$XDG_RUNTIME_DIR/teharness-passkey-relay.json` automatically and enforces both device-level ON/OFF and workspace-level `TEVAULT_HARDWARE_SECURITY_KEY=0` isolation immediately.
