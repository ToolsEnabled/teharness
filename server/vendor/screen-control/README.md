# /screen-control

A standalone, first-class screen-control system for the FRA fleet. One tree,
zero imports from TEHarness/TESolo, zero npm dependencies. If it breaks, only
this directory breaks — the MCP server dies and callers see a dead connector,
exactly like any broken MCP server today. Nothing else is affected.

## What it is

- **Host** (`lib/host.mjs`) — grants, single-holder control, serialized action
  queue, idle auto-release, fail-closed revocation, audit log. Ported in spirit
  from ToolsEnabled 1.0.50 `screen-control-host.cjs`, rewritten Electron-free.
- **Permissions** (`lib/permissions.mjs`) — durable "remembered access" store:
  0600 regular file, never a symlink, nlink===1, fail-closed on any read/write
  problem. Corrupt or oversized files lose permission; they can never revive an
  earlier allowed set.
- **Protected-window rule** (`lib/protected-window.mjs`) — windows titled with
  password / sign-in / credential / api key / secret / permission / confirm /
  approve / accessibility are withheld. A tool call cannot weaken this; only the
  operator's own `--allow-sign-in` flag relaxes it, and only for browser
  sign-in/log-in titles.
- **Linux X11 adapter** (`lib/adapter-linux.mjs`) — capture via python3 +
  GObject-introspection (works on X11 and XWayland, no extra daemons), window
  list via wmctrl, geometry via xwininfo, input via xdotool. This is the move
  that beats skydive: it works on the Linux fleet where the bundled
  ToolsEngine desktop connector (`--desktop-profile-root requires win32`) cannot.
- **MCP server** (`lib/mcp-server.mjs`) — stdio JSON-RPC 2.0, sequential
  dispatch (a fast "revoke all" can never overtake an earlier screenshot).
  Four tools: `screen_status`, `screen_grant`, `screen_revoke`, `screen_control`.
- **CLI** (`bin/screen-control.mjs`) — `mcp`, `status`, `grant`, `revoke`,
  `act <json>`, `selftest`.

## Containment contract

- Reads/writes only inside its state directory (default
  `~/.local/state/screen-control`, override `TE_SCREEN_STATE_DIR` or
  `--state-dir`). Never touches TEHarness state.
- Every action is serialized through one queue; one holder at a time.
- Revocation is fail-closed: a failed revoke never lets access continue.
- Idle release returns the desktop to the person automatically (default 90s).
- The self-test runs entirely inside a temp dir with a fake adapter — it never
  touches the real screen.

## Usage

```sh
# Standalone
node bin/screen-control.mjs status
node bin/screen-control.mjs grant my-session --agent-id=probe
node bin/screen-control.mjs act '{"action":"screenshot","maxSide":1280}'
node bin/screen-control.mjs act '{"action":"click","x":720,"y":540}'
node bin/screen-control.mjs revoke all

# As an MCP server (TEHarness / TESolo mount this)
node bin/screen-control.mjs mcp
# env: TE_SCREEN_SESSION=<session id>, TE_SCREEN_STATE_DIR=<dir>,
#      TE_SCREEN_DISPLAY=:0, TE_SCREEN_ALLOW_SIGN_IN=1 (operator only)

# Self-test (no real screen)
node bin/screen-control.mjs selftest
```

## Tools

| tool | what it does |
|---|---|
| `screen_status` | read-only; is this session granted, does it hold control |
| `screen_grant` | ask for access (`session` or `remember`) |
| `screen_revoke` | end access (`session` or `all` = emergency stop) |
| `screen_control` | one action: screenshot / list_windows / window_geometry / activate / move / click / drag / scroll / type / key / acquire / release |

## Integration (additive, flip-on when ready)

- **TEHarness**: add one per-lead MCP catalog entry pointing at
  `bin/screen-control.mjs mcp` (same rail as `computer-card-mcp.mjs`).
- **TESolo**: `screen_` prefix routes cleanly through bare-name patterns;
  mount via `TEHARNESS_MCP_CONFIG`.

No core file is modified by this build. Flipping it on is one catalog line +
one routing pattern, both reversible by deleting those lines.
