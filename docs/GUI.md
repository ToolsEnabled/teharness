# TEHarness GUI & TUI Modes

TEHarness ships two first-class interactive interfaces against the same local or remote hub:

- **GUI (`/`)** — the ToolsEnabled web & desktop application bundled in `web/app/`, communicating with the hub over REST (`/api/*`) and SSE (`/api/events`).
- **TUI (`/terminal/` or `teharness tui`)** — the 24-bit Terminal UI, available directly in a terminal emulator or rendered inside the browser/desktop window over `/api/window` WebSocket (`server/lib/tui-window.mjs`, `web/window.js`).

Both interfaces share the exact same live hub state, leads, slash commands, workspaces, and authentication session.

## Launching GUI or TUI

```bash
# Terminal UI in your terminal (default on an interactive TTY)
teharness
teharness tui [--lead <id>] [--view <name>]

# Desktop / web GUI window (opens `/`)
teharness app [--lead <id>]
teharness gui [--lead <id>]

# TUI inside the desktop window (opens `/terminal/`)
teharness app --tui [--lead <id>] [--view <name>]

# Headless hub server (serves GUI at `/` and TUI at `/terminal/`)
teharness serve [--port 45280]
```

Via the Agent Launcher CLI (`toolsenabled`):

```bash
toolsenabled harness workspace   # Opens TEHarness TUI
toolsenabled harness gui         # Opens TEHarness GUI desktop window
```

## Switching Between GUI and TUI

- From **GUI -> TUI**: use the **TUI** switcher in the GUI header/drawer, which navigates to `./terminal/?lead=<activeLeadId>` on the same hub origin.
- From **TUI -> GUI**: click or tap the **GUI** switch pill in the top-right corner of `/terminal/` (`#switch-gui`), which sends `{ bye: true }` to hand off any unsent TUI draft and navigates cleanly back to `../`.
- Switching preserves the browser's `HttpOnly; SameSite=Strict` operator session cookie and never exposes the hub's `operatorToken` to page scripts.

## Security & Token Isolation

- **Local hub (`server/teharness-server.mjs`)**: signs browsers in via a one-time `/ ?login=<code>` (or `/terminal/?login=<code>`) exchange that issues a port-scoped `HttpOnly; SameSite=Strict` cookie and redirects without the code.
- **Remote window host (`server/lib/window-host.mjs` + `server/lib/hub-proxy.mjs`)**: when viewing a remote hub (over SSH, URL, or ToolsEnabled Connect), the browser authenticates only with the local window host. `hub-proxy.mjs` strips the local cookie and browser origin headers, injects the upstream hub's `operatorToken` server-side, and restricts `/computer/v/` WebSocket upgrades to the exact local host origin.
- **Content Security Policy**: `server/lib/tui-window.mjs` serves `/` and `/terminal/` with strict `default-src 'self'`, `frame-ancestors 'self'`, `base-uri 'none'`, `object-src 'none'`, and no `unsafe-inline` scripts.
- **Desktop container (`desktop/teharness-window.js`)**: WebKitGTK enforces same-hub-origin navigation containment, opens external `http(s)`/`mailto:` links in the system browser, follows light/dark theme (`data-te-theme`), and recovers cleanly from renderer crashes.

## Rebuilding `web/app/`

`web/app/` is built from the TEHarness UI source with `vite build --config vite.live.mjs` (relative `base: './'`, zero inline scripts, zero source maps, no HTML comments) and copied into `web/app/` with standard permissions (`0755` directories, `0644` files).

Every shipped build must satisfy:
1. `node scripts/check-syntax.mjs`
2. `node scripts/hero-lock.mjs`
3. `node scripts/feature-lock.mjs`
4. `bash scripts/release-preflight.sh` (each asset `< 2 MiB`, world-readable modes, zero personal paths/IPs/secrets/profanity, unpacked package within budget)
5. `node --test tests/test_gui_window_20261227.mjs tests/test_tui_window.mjs tests/test_gui_compositor_perf_gate_20261216.mjs`
