#!/usr/bin/env node
/**
 * teharness.mjs — Zero-dependency CLI entrypoint for the open-source TEHarness multi-lead harness.
 *
 * Usage:
 *   teharness [--port 45280] [--host 127.0.0.1] [--preview] [--no-tui]
 *   teharness tui [--url http://127.0.0.1:45280] [--port 45280] [--host 127.0.0.1] [--preview]
 *   teharness serve [--port 45280] [--host 127.0.0.1] [--live|--preview]
 *   teharness run "<prompt>" [--url http://127.0.0.1:45280] [--lead <id|name>] [--provider <p>] [--model <m>] [--mode ask|work] [--effort <e>] [--live] [--timeout <sec>] [--json]
 *   teharness doctor [--url http://127.0.0.1:45280] [--json]
 *   teharness app [--ssh <host>|--connect|--url http://127.0.0.1:45280] [--port 45280] [--host 127.0.0.1]   # the TUI in a window
 */
import fs from 'node:fs';
import { connectorSpecs, runConnector } from '../server/lib/bundled-connectors.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { formatHubUrl } from '../server/lib/local-request-guard.mjs';
import { resolveHarnessStateDir } from '../server/lib/state-folder.mjs';
import { createLocalTeloginsStore, DEFAULT_TECI_API_URL } from '../server/lib/telogins-local.mjs';
import { createTeciApiClient, DEFAULT_LOCAL_LLM_URL, requiresTeciApiKey, TECI_API_SIGNUP_URL } from '../server/lib/api-client.mjs';
import { probeAllDrivers } from '../server/lib/engine-drivers.mjs';
import { createTurnDeadline } from '../server/lib/approvals.mjs';
import { formatDurationSec, parseWaitSec } from '../server/lib/turn-defaults.mjs';
import { resolveAllDoctorModelTiers, DOCTOR_ROLES } from '../server/lib/doctor-engine.mjs';
import { runProcess, RUN_OUTCOME, scrubSecrets } from '../server/lib/safety-guard.mjs';
import { normalizeAppUrl, openAppWindow } from '../server/lib/app-launcher.mjs';
import { migrateStateDirectory } from '../server/lib/state-migration.mjs';
import { buildSavingsSnapshot, formatCliSavingsStatus } from '../server/lib/real-savings-meter.mjs';
import {
  checkForUpdateCached,
  formatSelfUpdateOutput,
  formatUpdateBannerNotice,
  isUpdateCheckDisabled,
  readUpdateCheckCache,
  runSelfUpdate,
} from '../server/lib/self-update.mjs';
import { connectStateDir, readGrant } from '../server/lib/connect-pairing.mjs';
import {
  healthFailure, hubBaseUrl, openRemoteHubTransport, operatorTokenFor, probeUrlHealth, readRemoteHubConfig, resolveExplicitRemoteSpec, tunnelOperatorToken, writeRemoteHubConfig,
} from '../server/lib/remote-tui.mjs';
import { bearer, fetchWorkspaceAdminToken, readOperatorToken, runningHub } from '../server/lib/operator-auth.mjs';
import { currentTuiScript, TUI_SCRIPT, tuiEnv } from '../server/lib/tui-window.mjs';
import { openWindowHost } from '../server/lib/window-host.mjs';
import { browserAllowed } from '../server/lib/online-window.mjs';
import { runWorkerCommand } from './worker-command.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
// The hub is a large program. Only the commands that run one load it, so that a window or a terminal opens sooner.
const hubProgram = () => import('../server/teharness-server.mjs');

function readPackageMeta() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  } catch {
    return { name: '@toolsenabled/teharness', version: '0.2.0' };
  }
}

function parseArgs(argv) {
  const flags = {};
  const passthrough = [];
  let command = null;

  const valueFlags = new Set([
    '--port', '-p', '--host', '-H', '--url', '--llm-url', '--api-url',
    '--provider', '--reason', '--view', '--modal', '--snapshot-ansi',
    '--lead', '--model', '--mode', '--effort', '--timeout',
    '--ssh', '--remote-port', '--peer',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!command && !token.startsWith('-')) {
      command = token;
      continue;
    }
    if (token === '--help' || token === '-h') {
      flags.help = true;
    } else if (token === '--version' || token === '-v') {
      flags.version = true;
    } else if (token === '--tui') {
      flags.tui = true;
      flags.gui = false;
      flags.noTui = false;
    } else if (token === '--gui') {
      flags.gui = true;
      flags.tui = false;
    } else if (token === '--no-tui') {
      flags.noTui = true;
      flags.tui = false;
    } else if (token === '--open') {
      flags.open = true;
    } else if (token === '--live') {
      flags.live = true;
      flags.preview = false;
    } else if (token === '--preview') {
      flags.preview = true;
      flags.live = false;
    } else if (token === '--teci-api') {
      flags.teciApi = true;
    } else if (token === '--connect') {
      flags.connect = true;
    } else if (token === '--local') {
      flags.local = true;
    } else if (token === '--save-remote') {
      flags.saveRemote = true;
    } else if (token === '--share-passkey') {
      flags.sharePasskey = true;
      passthrough.push('--share-passkey');
    } else if (token === '--no-share-passkey') {
      flags.sharePasskey = false;
      passthrough.push('--no-share-passkey');
    } else if (token === '--json') {
      flags.json = true;
    } else if (token === '--wake') {
      flags.wake = true;
    } else if (token === '--diagnose') {
      flags.diagnose = true;
    } else if (token === '--escalate') {
      flags.escalate = true;
    } else if (token === '--clear-cooldowns') {
      flags.clearCooldowns = true;
    } else if (token === '--update') {
      flags.update = true;
    } else if (token === '--check') {
      flags.check = true;
    } else if (token === '--force') {
      flags.force = true;
    } else if (valueFlags.has(token) && i + 1 < argv.length) {
      const val = argv[i + 1];
      i += 1;
      if (token === '--port' || token === '-p') flags.port = Number(val);
      else if (token === '--host' || token === '-H') flags.host = val;
      else if (token === '--url') flags.url = val;
      else if (token === '--llm-url') flags.llmUrl = val;
      else if (token === '--api-url') flags.apiUrl = val;
      else if (token === '--provider') flags.provider = val;
      else if (token === '--reason') flags.reason = val;
      else if (token === '--lead') flags.lead = val;
      else if (token === '--view') { flags.view = val; passthrough.push(token, val); }
      else if (token === '--model') flags.model = val;
      else if (token === '--mode') flags.mode = val;
      else if (token === '--effort') flags.effort = val;
      else if (token === '--timeout') flags.timeout = val;
      else if (token === '--ssh') flags.ssh = val;
      else if (token === '--remote-port') flags.remotePort = Number(val);
      else if (token === '--peer') flags.peer = val;
      else passthrough.push(token, val);
    } else {
      passthrough.push(token);
    }
  }

  return { command: command || 'start', flags, passthrough };
}

function printHelp(meta) {
  console.log(`TEHarness multi-lead terminal harness CLI v${meta.version}

Usage:
  teharness [options]          Launch TEHarness Terminal UI (auto-starts local hub in live-cli mode on TTY)
  teharness tui [options]      Launch TEHarness Terminal UI (connects or starts local hub in live-cli mode)
  teharness serve [options]    Start the shared REST + SSE hub in the foreground
  teharness run "<prompt>"     Send one prompt to a lead, wait for the reply, print it, and exit
  teharness doctor [options]   Check Node version, local CLIs, TELogins store & API health
  teharness savings [--json]   Show real measured TECI offload & context-digest savings (isolated from Preview)
  teharness update [--check] [--force] [--json]
                               Check for or install the latest TEHarness release (alias: --update)
  teharness app [options]      Open TEHarness in a desktop window (GUI by default; --tui for terminal mode) (beta)
  teharness gui [options]      Open TEHarness GUI in a desktop window (alias for \`teharness app\`)
  teharness stop               Stop TEHarness when it runs in the background
  teharness connectors [dir]   Print native MCP configuration for both bundled connectors
  teharness connector <name>   Start toolsengine [workspace] [--no-browser], tevault, telogins, teci, knowledge, microvm, computer, or screen-control over stdio
  teharness vault key-store status|migrate --to os|file [--vault-dir <dir>]
                               Where the TEVault key lives (OS credential store or vault.key); move it safely
  teharness microvm <cmd>      Check MicroVM host readiness (status), build LUKS2 image (build-image), or Computer Card image (build-computer-image)
  teharness workspace <cmd>    Inspect/update workspace sharing vs. isolation policy (list, policy, sync-knowledge)
  teharness migrate-state --from <old-dir> [--to <new-dir>] [--json]
                               Copy an old workspace to durable per-user storage before updating
  teharness computer prepare URL   Create a computer card for the operator to open
  teharness computer form <cmd>    Prepare/inspect/fill/screenshot a live form card (never submits)
  teharness passkey [options]  Share a hardware passkey across selected connected devices (see passkey --help)
  teharness auth <cmd>         Hub sign-in: status, login-url (sign a browser in), enforce (end the transition), token
  teharness login [options]    Sign in to ToolsEnabled Connect and local AI CLIs (connect, codex, claude, gemini, grok, status)
  teharness connect            Connect this computer to your ToolsEnabled account (short code; see connect --help)
  teharness instance-manager [cmd]   First-class GPU Agent Launcher (aliases: im, instances; 168 presets, pricing, join, race, hot-swap)
  teharness worker --help      Show worker commands for a running Work lead turn
  teharness fleet-hub <status|stop>  Show or stop the Fleet hub (it outlives TEHarness restarts)

Options:
  --port, -p <port>            Server port (default: 45280 or TEHARNESS_PORT)
  --host, -H <host>            Server bind host (default: 127.0.0.1 or TEHARNESS_HOST; loopback addresses only)
  --live                       Start in live-cli mode with a clean 0-lead workspace (default for interactive TUI)
  --preview                    Start in safe preview sandbox mode with seeded demo data (zero CLI quota spend)
  --teci-api                   Turn on the hosted TECI API at start (same as its switch in TELogins)
  --tui                        Launch the 24-bit Terminal UI after starting or attaching to the hub (or TUI mode in \`teharness app\`)
  --gui                        Open the TEHarness GUI in a desktop window (\`teharness app --gui\`)
  --no-tui                     Start the hub without auto-launching the Terminal UI on an interactive TTY
  --open                       Open TEHarness in a window once the foreground hub is ready
  --url <http-url>             Connect TUI / app / run / doctor to an existing harness server URL
  --ssh <host>                 Run TUI / app here against a remote hub over an automatic SSH port-forward (zero typing lag)
  --remote-port <port>         Remote hub port for --ssh (default: 45280)
  --connect                    Run TUI / app here against a remote hub over ToolsEnabled Connect relay
  --peer <name>                Target connected hub name/id for --connect
  --save-remote                Save --ssh / --connect / --url as the default remote hub for future \`teharness\` runs
  --local                      Ignore any saved remote hub and start/attach to a local hub
  --share-passkey              Share this view computer's hardware security key with the connected hub
  --no-share-passkey           Disable sharing this view computer's hardware security key
  --lead <id|name>             Target lead for \`teharness run\` (defaults to active lead)
  --provider <vendor>          Provider override for \`teharness run\` (claude, codex, antigravity, grok, ollama)
  --model <model-id>           Model override for \`teharness run\`
  --mode <ask|work>            Permission mode for \`teharness run\` (ask = read-only, work = act)
  --effort <level>             Effort level for \`teharness run\` (low, medium, high, xhigh, max)
  --timeout <sec|90m|2h|unlimited>  Max wait for \`teharness run\` (default: 180 seconds)
  --llm-url <http-url>         Legacy optional local offload endpoint URL (off by default)
  --api-url <https-url>        Hosted TECI placement API URL (default: ${DEFAULT_TECI_API_URL})
  --lead <id>                  Open an existing TEHarness lead in the TUI
  --view <name>                Initial TUI view for \`teharness tui\` (leads, workers, diffs, offload, system, hero, instances)
  --modal <name>               Initial TUI modal for \`teharness tui\` (accounts, settings, spawn, board, help, model, palette, resume)
  --snapshot-ansi <WxH>        Render one ANSI frame at <cols>x<rows> for \`teharness tui\` and exit
  --wake                       Wake Lead Doctor immediately (\`teharness doctor\`)
  --diagnose                   Run a Lead Doctor diagnostic pass against the running hub (\`teharness doctor\`)
  --escalate                   Trigger Lead Doctor escalation check on the running hub (\`teharness doctor\`)
  --clear-cooldowns            Clear Lead Doctor remediation cooldowns (\`teharness doctor\`)
  --reason <text>              Optional reason message for \`teharness doctor --wake|--diagnose|--escalate\`
  --json                       Output machine-readable JSON (for \`teharness doctor\` and \`teharness run\`)
  --update                     Check for and install the latest TEHarness release (same as \`teharness update\`)
  --check                      With \`update\` / \`--update\`, check for updates without installing
  --force                      With \`update\` / \`--update\`, reinstall even if already on the latest version
  --version, -v                Print version
  --help, -h                   Show this help message

Environment:
  TEHARNESS_EXEC_MODE          Execution mode: live-cli (default for interactive TUI) or preview
  TECI_API_KEY                 Free ToolsEnabled account API key (required for hosted toolsenabled.ai; never leaked in /api/state)
  TECI_API_URL                 Override hosted TECI placement API URL
  TECI_LOCAL_URL               Legacy optional local offload endpoint URL (off by default)
  TEHARNESS_HOST               Default server bind host
  TEHARNESS_ALLOW_NETWORK_BIND Set to 1 to let the hub listen on a non-loopback address. The local API has
                               no sign-in, so anyone who can reach that address controls this hub.
  TEHARNESS_PORT               Default server port
  TEHARNESS_REMOTE_SSH         Default SSH host for automatic local-TUI port-forward
  TEHARNESS_REMOTE_PORT        Default remote hub port for TEHARNESS_REMOTE_SSH (default 45280)
  TEHARNESS_REMOTE_URL         Default remote hub HTTP URL for local TUI
  TEHARNESS_STATE_DIR          Override the per-user or existing source state folder
  TEHARNESS_TURN_TIMEOUT_SEC   Turn time limit until one is saved in Settings (default 1800)
  TEHARNESS_ACT_PERMISSION     ask | accept-edits | full, until one is saved in Settings (default accept-edits)
  TEHARNESS_NO_UPDATE_CHECK    Set to 1 to disable the 24h-cached background startup update check
  TEHARNESS_APP                Window for \`teharness app\`: chromium | webkit | browser (default: best available)
                               webkit opens Safari on macOS and WebKitGTK on Linux.`);
}

function resolveExecMode(flags, defaultMode = 'preview') {
  if (flags.preview) return 'preview';
  if (flags.live) return 'live-cli';
  const envExec = String(process.env.TEHARNESS_EXEC_MODE || '').trim().toLowerCase();
  if (envExec === 'preview') return 'preview';
  if (envExec === 'live' || envExec === 'live-cli') return 'live-cli';
  return defaultMode;
}

function isLoopbackHubUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch { return false; }
}

// A one-time address that signs a browser in, or the plain address when there is no token to ask with.
async function signedInUrl(url, token, { pathname = '/', searchParams = null } = {}) {
  const target = new URL(pathname, hubBaseUrl(url) + '/');
  if (searchParams) {
    for (const [k, v] of Object.entries(searchParams)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') target.searchParams.set(k, String(v).trim());
    }
  }
  if (!token) return target.href;
  try {
    const base = hubBaseUrl(url);
    // Present the workspace-admin credential when available so the signed-in browser
    // session carries workspace-admin authority (global:D192). The credential is
    // fetched from the hub's in-memory store over an operator-token-authenticated
    // endpoint and belongs to this computer's hub, so it is sent only to a
    // loopback hub. Bind the credential to its destination: only send it when the
    // bearer in use is exactly this computer's state-folder operator token, on a
    // loopback URL.
    const adminToken = (isLoopbackHubUrl(url) && token === readOperatorToken(resolveHarnessStateDir()))
      ? (String(process.env.TEHARNESS_WORKSPACE_ADMIN_TOKEN || '').trim()
        || await fetchWorkspaceAdminToken(hubBaseUrl(url), token) || '')
      : '';
    const res = await fetch(`${base}/api/operator/login-code`, {
      method: 'POST',
      headers: { ...bearer(token), ...(adminToken ? { 'x-teharness-workspace-admin': adminToken } : {}) },
      // Never follow a redirect while carrying the workspace-admin credential.
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && typeof data.code === 'string' && data.code) {
      target.searchParams.set('login', data.code);
      return target.href;
    }
    if (res.ok && typeof data.url === 'string' && new URL(data.url).origin === new URL(base).origin) return data.url;
  } catch { /* fall back to the plain address; the page explains how to sign in */ }
  return target.href;
}

function cachedStartupUpdateInfo(meta) {
  if (isUpdateCheckDisabled(process.env)) return null;
  const cached = readUpdateCheckCache({
    stateDir: resolveHarnessStateDir(),
    currentVersion: meta?.version,
  });
  return cached?.updateAvailable ? cached : null;
}

function scheduleBackgroundUpdateCheck(meta, { preview = false } = {}) {
  if (isUpdateCheckDisabled(process.env)) return;
  if (preview && !String(process.env.TEHARNESS_UPDATE_BASE_URL || '').trim()) return;
  void checkForUpdateCached({
    currentVersion: meta?.version,
    stateDir: resolveHarnessStateDir(),
    env: process.env,
    timeoutMs: 3000,
  }).catch(() => {});
}

async function launchTuiProcess(url, extraArgs = [], hub = {}) {
  const hotReload = extraArgs.includes('--hot-reload');
  const meta = readPackageMeta();
  const cachedUpdate = cachedStartupUpdateInfo(meta);
  const childEnv = {
    ...tuiEnv(hub),
    TEHARNESS_CURRENT_VERSION: meta.version,
    ...(cachedUpdate?.latestVersion ? { TEHARNESS_UPDATE_AVAILABLE: cachedUpdate.latestVersion } : {}),
  };
  let session = null;
  let exiting = false;
  const launch = () => new Promise((resolve) => {
    const script = hotReload ? currentTuiScript() : TUI_SCRIPT;   // each launch, so an updated release is picked up
    const child = spawn(process.execPath, [script, '--url', url, ...extraArgs], {
      cwd: path.dirname(path.dirname(script)),
      stdio: hotReload ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
      env: hotReload ? { ...childEnv, TEHARNESS_TUI_RELOAD_IPC: '1' } : childEnv,
    });
    if (hotReload) child.on('message', (message) => {
      if (message?.type === 'tui:ready' && child.connected) {
        const restoring = session;
        child.send({ type: 'tui:restore', session: restoring }, (err) => {
          if (!err && session === restoring) session = null;
        });
      } else if (message?.type === 'tui:reload') {
        session = message.session;
      }
    });
    const forward = new Map();
    if (process.platform !== 'win32') {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        const relay = () => { exiting = true; child.kill(signal); };
        forward.set(signal, relay);
        process.on(signal, relay);
      }
    }
    child.once('close', (code, signal) => {
      for (const [name, relay] of forward) process.off(name, relay);
      if (signal) resolve(0);
      else resolve(typeof code === 'number' ? code : 0);
    });
    child.once('error', (err) => {
      console.error(`[teharness] Failed to launch TUI: ${err.message}`);
      resolve(1);
    });
  });
  let code;
  do { code = await launch(); } while (hotReload && code === 75 && !exiting);
  return code;
}

async function runUpdate(flags, meta) {
  try {
    const result = await runSelfUpdate({
      currentVersion: meta.version,
      packageRoot: ROOT_DIR,
      check: Boolean(flags.check),
      force: Boolean(flags.force),
      quiet: Boolean(flags.json),
    });
    console.log(formatSelfUpdateOutput(result, { json: Boolean(flags.json) }));
    if (!result.ok) process.exitCode = 1;
  } catch (err) {
    if (flags.json) {
      console.log(JSON.stringify({ ok: false, error: err?.code || 'update_failed', message: err?.message || String(err) }, null, 2));
    } else {
      console.error(`[teharness update] ${err?.message || err}`);
    }
    process.exitCode = 1;
  }
}

function spawnInteractiveCli(binPath, args) {
  return new Promise((resolve) => {
    const isWinWrapper = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(binPath || ''));
    const [cmd, cmdArgs] = isWinWrapper
      ? ['cmd.exe', ['/d', '/s', '/c', binPath, ...args]]
      : [binPath, args];
    const child = spawn(cmd, cmdArgs, { stdio: 'inherit', shell: false });
    child.once('error', (err) => {
      console.error(`[teharness login] Could not start ${binPath}: ${err.message}`);
      resolve(1);
    });
    child.once('close', (code) => resolve(typeof code === 'number' ? code : 0));
  });
}

function buildLoginOverview({ stateDir, remoteSession, deviceAuth }) {
  let grant = null;
  try { grant = readGrant({ stateDir: connectStateDir() }); } catch { grant = null; }
  const telogins = createLocalTeloginsStore({ stateDir, readOnly: true });
  const snap = telogins.getPublicSnapshot();
  const clisMap = snap.detectedClis || {};
  const specs = [
    {
      id: 'codex',
      aliases: ['codex', 'openai'],
      label: 'Codex CLI',
      bin: 'codex',
      args: deviceAuth ? ['login', '--device-auth'] : ['login'],
      installHint: 'npm install -g @openai/codex',
      detected: clisMap.codex || null,
    },
    {
      id: 'claude',
      aliases: ['claude', 'anthropic'],
      label: 'Claude Code',
      bin: 'claude',
      args: ['auth', 'login'],
      installHint: 'npm install -g @anthropic-ai/claude-code',
      detected: clisMap.claude || null,
    },
    {
      id: 'antigravity',
      aliases: ['agy', 'antigravity'],
      label: 'Antigravity (Gemini)',
      bin: 'agy',
      args: [],
      installHint: 'Install Antigravity / Gemini CLI (`agy` or `gemini`)',
      detected: clisMap.antigravity || null,
    },
    {
      id: 'gemini',
      aliases: ['gemini', 'google'],
      label: 'Gemini CLI',
      bin: 'gemini',
      args: [],
      installHint: 'npm install -g @google/gemini-cli',
      detected: clisMap.gemini || null,
    },
    {
      id: 'grok',
      aliases: ['grok', 'xai'],
      label: 'Grok CLI',
      bin: 'grok',
      args: ['login'],
      installHint: 'Install Grok CLI (`grok`)',
      detected: clisMap.grok || null,
    },
  ];
  const clis = specs.map((spec) => {
    const installed = Boolean(spec.detected?.installed);
    const binPath = spec.detected?.path || spec.bin;
    const commandLine = [spec.bin, ...spec.args].join(' ').trim();
    return {
      id: spec.id,
      aliases: spec.aliases,
      label: spec.label,
      bin: spec.bin,
      binPath,
      args: spec.args,
      commandLine,
      installed,
      version: spec.detected?.version || null,
      installHint: spec.installHint,
    };
  });
  return {
    connect: {
      paired: Boolean(grant),
      deviceName: grant?.name || null,
      account: grant?.account || null,
      enabled: Boolean(snap.connect?.enabled),
      mode: snap.connect?.mode || 'managed',
    },
    teciApiKey: {
      configured: Boolean(snap.teciApiKey?.configured),
      signupUrl: TECI_API_SIGNUP_URL,
    },
    remoteSession,
    deviceAuth,
    clis,
  };
}

function printLoginStatusText(overview) {
  console.log('TEHarness Sign-In');
  console.log('');
  const c = overview.connect;
  const connectLine = c.paired
    ? `paired (${c.deviceName || 'this computer'}${c.account ? ` · ${c.account}` : ''}) · relay ${c.enabled ? `on (${c.mode})` : 'off — run /connect on or Alt+A c'}`
    : 'not paired — run `teharness login connect` or `/connect` in TUI';
  console.log(`  ToolsEnabled Connect:  ${connectLine}`);
  console.log(`  Free TECI API Key:     ${overview.teciApiKey.configured ? 'configured' : `optional (${overview.teciApiKey.signupUrl})`}`);
  console.log('');
  console.log('  Local AI CLIs:');
  for (const cli of overview.clis) {
    const stateTag = cli.installed
      ? `installed${cli.version ? ` (${cli.version})` : ''} — \`${cli.commandLine}\``
      : `not installed (${cli.installHint})`;
    console.log(`    ${cli.label.padEnd(22)} ${stateTag}`);
  }
  console.log('');
  console.log('  Quick commands:');
  console.log('    teharness login connect               Pair this computer with your ToolsEnabled account');
  console.log(`    teharness login codex                 Sign in to Codex CLI${overview.remoteSession ? ' (auto --device-auth over SSH)' : ''}`);
  console.log('    teharness login claude                Sign in to Claude Code');
  console.log('    teharness login gemini | agy | grok   Sign in to Gemini / Antigravity / Grok CLI');
  console.log('    In TUI: /login, /connect, or Alt+A -> L (re-login) / n (add account) / c (Connect relay)');
}

async function runLogin(flags, passthrough) {
  // Step 1: Parse login target and dispatch status or provider/Connect flow
  const remoteSession = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT);
  const deviceAuth = passthrough.includes('--device-auth') || remoteSession;
  const noOpen = passthrough.includes('--no-open');
  const positional = passthrough.filter((tok) => !tok.startsWith('-'));
  const unknownFlag = passthrough.find((tok) => tok.startsWith('-') && !['--device-auth', '--no-open'].includes(tok));
  if (unknownFlag) {
    console.error(`[teharness login] Unknown option: ${unknownFlag}\nUsage: teharness login [connect|codex|claude|gemini|agy|grok|teci|status] [--device-auth] [--no-open] [--json]`);
    process.exitCode = 2;
    return;
  }
  const stateDir = resolveHarnessStateDir();
  const overview = buildLoginOverview({ stateDir, remoteSession, deviceAuth });
  let target = String(positional[0] || '').trim().toLowerCase();

  if (!target && (flags.json || !process.stdin.isTTY || !process.stdout.isTTY)) {
    target = 'status';
  }

  if (!target) {
    printLoginStatusText(overview);
    console.log('');
    console.log('Choose what to sign in to:');
    console.log(`  1. ToolsEnabled Connect (${overview.connect.paired ? 'paired' : 'pair this computer'})`);
    console.log(`  2. Codex CLI (${overview.clis[0].installed ? overview.clis[0].commandLine : 'not installed'})`);
    console.log(`  3. Claude Code (${overview.clis[1].installed ? overview.clis[1].commandLine : 'not installed'})`);
    console.log(`  4. Antigravity / Gemini (${overview.clis[2].installed ? 'agy' : overview.clis[3].installed ? 'gemini' : 'not installed'})`);
    console.log(`  5. Grok CLI (${overview.clis[4].installed ? overview.clis[4].commandLine : 'not installed'})`);
    console.log('  6. Free TECI API Key URL');
    console.log('  q. Quit');
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    let answer = '';
    try {
      answer = String(await rl.question('Selection [1-6, q]: ')).trim().toLowerCase();
    } catch {
      answer = 'q';
    } finally {
      rl.close();
    }
    const pickMap = {
      '1': 'connect',
      '2': 'codex',
      '3': 'claude',
      '4': overview.clis[2].installed ? 'antigravity' : 'gemini',
      '5': 'grok',
      '6': 'teci',
    };
    if (!answer || answer === 'q' || answer === 'quit' || answer === 'exit') return;
    target = pickMap[answer] || answer;
  }

  if (target === 'status') {
    if (flags.json) {
      console.log(JSON.stringify({
        ok: true,
        connect: overview.connect,
        teciApiKey: overview.teciApiKey,
        remoteSession: overview.remoteSession,
        deviceAuth: overview.deviceAuth,
        clis: overview.clis.map(({ aliases, binPath, ...rest }) => rest),
      }, null, 2));
    } else {
      printLoginStatusText(overview);
    }
    return;
  }

  if (target === 'connect' || target === 'toolsenabled') {
    if (overview.connect.paired && !flags.force) {
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, target: 'connect', alreadyPaired: true, connect: overview.connect }, null, 2));
      } else {
        console.log(`"${overview.connect.deviceName || 'This computer'}" is already paired with ToolsEnabled Connect.`);
        console.log(`Relay status: ${overview.connect.enabled ? `on (${overview.connect.mode})` : 'off — enable with `/connect on` or press `c` in Alt+A Accounts'}.`);
      }
      return;
    }
    const { runConnectCommand } = await import('./connect-command.mjs');
    const connectArgs = ['--pair-only', ...(noOpen ? ['--no-open'] : []), ...(flags.json ? ['--json'] : [])];
    process.exitCode = await runConnectCommand(connectArgs, { launchTui: launchTuiProcess, tunnelOperatorToken });
    return;
  }

  if (target === 'teci' || target === 'api') {
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, target: 'teci', teciApiKey: overview.teciApiKey }, null, 2));
    } else {
      console.log(`Free Hosted TECI API Key: ${overview.teciApiKey.signupUrl}`);
      console.log('Paste it in TEHarness TUI via Alt+A -> k, or export TECI_API_KEY=<key>.');
    }
    return;
  }

  const cli = overview.clis.find((c) => c.id === target || c.aliases.includes(target));
  if (!cli) {
    console.error(`[teharness login] Unknown login target: ${target}\nValid targets: connect, codex, claude, gemini, agy, grok, teci, status`);
    process.exitCode = 2;
    return;
  }

  if (flags.json) {
    console.log(JSON.stringify({
      ok: cli.installed,
      target: cli.id,
      label: cli.label,
      installed: cli.installed,
      command: cli.commandLine,
      deviceAuth,
      ...(cli.installed ? {} : { installHint: cli.installHint }),
    }, null, 2));
    if (!cli.installed) process.exitCode = 1;
    return;
  }

  if (!cli.installed) {
    console.error(`[teharness login] ${cli.label} (\`${cli.bin}\`) is not installed on PATH.`);
    console.error(`Install it first: ${cli.installHint}`);
    console.error(`Then run: ${cli.commandLine}`);
    process.exitCode = 1;
    return;
  }

  console.log(`[teharness login] Launching \`${cli.commandLine}\`...`);
  process.exitCode = await spawnInteractiveCli(cli.binPath, cli.args);
}

async function runSavings(flags) {
  const host = flags.host || process.env.TEHARNESS_HOST || '127.0.0.1';
  const port = Number.isFinite(flags.port) ? flags.port : (Number(process.env.TEHARNESS_PORT) || 45280);
  const envUrl = (!flags.host && !Number.isFinite(flags.port))
    ? (process.env.TEHARNESS_HUB_URL || process.env.TEHARNESS_URL || '')
    : '';
  const baseUrl = String(flags.url || envUrl || formatHubUrl(host, port)).replace(/\/+$/, '');
  let snapshot = null;
  try {
    const probe = await probeUrlHealth(baseUrl, 1500);
    const auth = probe.reachable ? bearer(await operatorTokenFor(hubBaseUrl(baseUrl), probe.data)) : {};
    const res = await fetch(`${baseUrl}/api/savings`, {
      headers: { 'x-teharness-client': '1', ...auth },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.schema === 'teharness.savings.snapshot.v1') snapshot = data;
    }
  } catch { /* fall back to persisted state file */ }

  if (!snapshot) {
    const stateDir = resolveHarnessStateDir();
    const statePath = path.join(stateDir, 'harness-state.json');
    let persisted = {};
    try {
      if (fs.existsSync(statePath)) persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch { /* default zero snapshot */ }
    const telogins = createLocalTeloginsStore({ stateDir, readOnly: true, deferCliDiscovery: true });
    const apiEnabled = telogins.isTeciApiEnabled();
    const apiUrl = telogins.getApiUrl();
    const hasKey = Boolean(telogins.getEffectiveApiKey());
    const keyRequired = requiresTeciApiKey(apiUrl);
    const keyMissing = Boolean(apiEnabled && keyRequired && !hasKey);
    const polMode = String(persisted?.offloadPolicy?.mode || 'auto');
    const apiActive = Boolean(apiEnabled && !keyMissing && !['frontier-only', 'local-only', 'teci-local'].includes(polMode));
    const savedNodes = Math.max(1, Math.min(256, Number(persisted?.teciNodesSaved ?? persisted?.teciNodes ?? 1) || 1));
    snapshot = buildSavingsSnapshot({
      state: {
        ...persisted,
        teciApiKeyMissing: keyMissing,
        teciApiSignupUrl: TECI_API_SIGNUP_URL,
        apiStatus: keyMissing ? 'key-required' : (apiActive ? 'free-tier' : 'offline-fallback'),
      },
      teciPolicy: { apiActive, savedNodes, effectiveNodes: apiActive ? savedNodes : 0 },
      activeTeciNodes: 0,
    });
  }
  console.log(formatCliSavingsStatus(snapshot, { json: Boolean(flags.json) }));
}

async function runDoctor(flags, meta) {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 20;

  const host = flags.host || process.env.TEHARNESS_HOST || '127.0.0.1';
  const port = Number.isFinite(flags.port) ? flags.port : Number(process.env.TEHARNESS_PORT || 45280);
  const envDoctorUrl = (!flags.host && !Number.isFinite(flags.port))
    ? (process.env.TEHARNESS_HUB_URL || process.env.TEHARNESS_URL || '')
    : '';
  const serverUrl = flags.url || envDoctorUrl || formatHubUrl(host, port);
  const localLlmUrl = flags.llmUrl || process.env.TECI_LOCAL_URL || '';
  const apiUrl = flags.apiUrl || process.env.TECI_API_URL || DEFAULT_TECI_API_URL;

  const store = createLocalTeloginsStore({ stateDir: resolveHarnessStateDir(), apiUrl, readOnly: true, deferCliDiscovery: true });
  const discovery = store.discoverLocalClis(['git']);
  const apiClient = createTeciApiClient({
    getApiUrl: () => store.getApiUrl(),
    localLlmUrl,
    getApiKey: () => store.getEffectiveApiKey(),
    isTeciApiEnabled: () => store.isTeciApiEnabled(),
  });

  const shouldProbeRemoteOffline = Boolean(
    store.isTeciApiEnabled()
    && (!requiresTeciApiKey(store.getApiUrl()) || Boolean(store.getEffectiveApiKey()))
    && process.env.TEHARNESS_DISABLE_REMOTE_PROBES !== '1'
  );
  const [localProbe, serverProbe, remoteProbe, driverProbes, gitProbe] = await Promise.all([
    localLlmUrl ? apiClient.probeLocalHealth({ timeoutMs: 900 }) : Promise.resolve({ reachable: false, apiStatus: apiClient.getApiStatus(), telemetry: apiClient.telemetry }),
    probeUrlHealth(serverUrl, 900),
    shouldProbeRemoteOffline
      ? apiClient.probeRemoteHealth({ timeoutMs: 1500, retries: 0 }).catch(() => ({ probed: false, reachable: null }))
      : Promise.resolve({ probed: false, reachable: null }),
    discovery.then(result => probeAllDrivers({ discovery: result, cliOverrides: store.getCliOverrides?.(), localLlmUrl,
      byoLocalUrl: store.isByoLocalEnabled() ? store.getByoLocalUrl() : '', timeoutMs: 2500 })),
    discovery.then(({ launches }) => {
      const git = launches.get('git');
      return git ? runProcess(git.executable, [...git.prefix, '--version'], { spawnImpl: spawn, timeoutMs: 2000 }) : null;
    }),
  ]);

  const gitOk = gitProbe?.outcome === RUN_OUTCOME.SUCCESS;
  const gitVersion = gitOk ? gitProbe.stdout.trim().replace(/^git version\s+/i, '') : null;

  let liveDoctor = null;
  let liveState = null;
  let wakeResult = null;
  if (serverProbe.reachable) {
    const cleanServerUrl = serverUrl.replace(/\/+$/, '');
    const auth = bearer(await operatorTokenFor(hubBaseUrl(serverUrl), serverProbe.data));
    try {
      const [docRes, stateRes] = await Promise.all([
        fetch(`${cleanServerUrl}/api/doctor`, { headers: auth, signal: AbortSignal.timeout(2500) }),
        fetch(`${cleanServerUrl}/api/state`, { headers: auth, signal: AbortSignal.timeout(2500) }).catch(() => null),
      ]);
      if (docRes.ok) {
        const parsed = await docRes.json();
        liveDoctor = parsed.doctor || null;
      }
      if (stateRes && stateRes.ok) {
        liveState = await stateRes.json().catch(() => null);
      }
      if (flags.clearCooldowns) {
        const cRes = await fetch(`${cleanServerUrl}/api/doctor/clear-cooldowns`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify(flags.provider ? { provider: flags.provider } : {}),
          signal: AbortSignal.timeout(2500),
        });
        const cJson = await cRes.json().catch(() => null);
        if (cJson?.doctor) liveDoctor = cJson.doctor;
      }
      if (flags.provider && !flags.clearCooldowns) {
        const pRes = await fetch(`${cleanServerUrl}/api/doctor/policy`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ preferredProvider: flags.provider }),
          signal: AbortSignal.timeout(2500),
        });
        const pJson = await pRes.json().catch(() => null);
        if (pJson?.doctor) liveDoctor = pJson.doctor;
      }
      if (flags.diagnose) {
        const dRes = await fetch(`${cleanServerUrl}/api/doctor/diagnose`, {
          method: 'POST',
          headers: auth,
          signal: AbortSignal.timeout(15_000),
        });
        const dJson = await dRes.json().catch(() => null);
        if (dJson?.doctor) liveDoctor = dJson.doctor;
      }
      if (flags.wake || flags.escalate) {
        const wRes = await fetch(`${cleanServerUrl}/api/doctor/wake`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reason: flags.reason || (flags.escalate ? 'CLI teharness doctor --escalate' : 'CLI teharness doctor --wake'),
            escalate: Boolean(flags.escalate),
          }),
          signal: AbortSignal.timeout(flags.escalate ? 70_000 : 15_000),
        });
        wakeResult = await wRes.json().catch(() => null);
        if (wakeResult?.doctor) liveDoctor = wakeResult.doctor;
      }
    } catch {}
  }

  const effectiveApiUrl = liveState?.apiClient?.apiUrl || liveState?.telogins?.teciApi?.url || store.getApiUrl();
  const effectiveTeciEnabled = typeof liveState?.telogins?.teciApi?.enabled === 'boolean'
    ? liveState.telogins.teciApi.enabled
    : store.isTeciApiEnabled();
  const effectiveApiStatus = typeof liveState?.apiStatus === 'string'
    ? liveState.apiStatus
    : apiClient.getApiStatus();
  const effectiveAuthError = liveState?.apiClient?.authError
    ?? (effectiveApiStatus === 'invalid-key' || effectiveApiStatus === 'key-required' ? effectiveApiStatus : null);
  const effectiveTeciReachable = typeof liveState?.apiClient?.teciApiReachable === 'boolean'
    ? liveState.apiClient.teciApiReachable
    : (typeof liveState?.telogins?.teciApi?.reachable === 'boolean'
        ? liveState.telogins.teciApi.reachable
        : (remoteProbe?.probed ? Boolean(remoteProbe.reachable) : null));
  const effectiveKeyRequired = typeof liveState?.teciApiKeyRequired === 'boolean'
    ? liveState.teciApiKeyRequired
    : requiresTeciApiKey(effectiveApiUrl);
  const effectiveKeyMissing = typeof liveState?.teciApiKeyMissing === 'boolean'
    ? liveState.teciApiKeyMissing
    : Boolean(effectiveTeciEnabled && effectiveKeyRequired && !store.getEffectiveApiKey());
  const effectiveSignupUrl = liveState?.teciApiSignupUrl || TECI_API_SIGNUP_URL;

  store.setDriverProbes(driverProbes);
  const telogins = store.getPublicSnapshot({
    localLlmReachable: localProbe.reachable,
    byoLocalReachable: driverProbes.ollama.reachable,
    teciApiReachable: effectiveTeciReachable,
    teciApiAuthError: effectiveAuthError,
  });
  const apiStatus = effectiveApiStatus;
  const doctorModelTiers = resolveAllDoctorModelTiers({ teloginsSnapshot: telogins });

  const cliEntries = Object.entries(telogins.detectedClis || {});
  const installedCliNames = cliEntries.filter(([, info]) => info && info.installed).map(([prov]) => prov);
  const installedCliCount = installedCliNames.length;
  const totalCliCount = cliEntries.length;

  const report = {
    ok: nodeOk,
    version: meta.version,
    node: {
      version: process.versions.node,
      required: '>=20.0.0',
      ok: nodeOk,
    },
    git: {
      available: gitOk,
      version: gitVersion,
      worktreeSupported: gitOk,
    },
    cliSummary: {
      installed: installedCliCount,
      total: totalCliCount,
      installedProviders: installedCliNames,
    },
    clis: telogins.detectedClis,
    drivers: driverProbes,
    telogins: {
      localOnly: telogins.localOnly,
      readsVendorOAuth: telogins.readsVendorOAuth,
      storageMode: telogins.storageMode,
      enabledAccounts: telogins.summary.enabledCount,
      totalAccounts: telogins.summary.totalAccounts,
      installedClis: installedCliCount,
      teciApiKeyConfigured: telogins.teciApiKey.configured,
      teciApiKeyMasked: telogins.teciApiKey.masked,
      teciApiKeySource: telogins.teciApiKey.source,
    },
    api: {
      apiStatus,
      apiUrl: effectiveApiUrl,
      teciApiEnabled: effectiveTeciEnabled,
      teciApiKeyRequired: effectiveKeyRequired,
      teciApiKeyMissing: effectiveKeyMissing,
      apiAuthError: effectiveAuthError,
      teciApiReachable: effectiveTeciReachable,
      signupUrl: effectiveSignupUrl,
      localLlmUrl,
      localLlmReachable: localProbe.reachable,
      localLlmSeats: localProbe.reachable ? apiClient.telemetry.localLlmSeats : 0,
    },
    doctorRoles: liveDoctor?.roles || DOCTOR_ROLES,
    doctorModelTiers,
    liveDoctor,
    wakeResult,
    harnessServer: {
      url: serverUrl,
      reachable: serverProbe.reachable,
      version: serverProbe.data?.version || null,
      execMode: serverProbe.data?.execMode || null,
    },
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = nodeOk ? 0 : 1;
    return;
  }

  const mark = (ok) => (ok ? '✓' : '·');
  console.log(`TEHarness Doctor (v${meta.version})`);
  console.log('────────────────────────────────────────────────────────');
  console.log(`  ${nodeOk ? '✓' : '✗'} Node.js:          v${process.versions.node} (requires >=20.0.0)`);
  console.log(`  ${mark(gitOk)} Git Worktrees:    ${gitOk ? `git ${gitVersion} (live diffs & guarded .teharness-wt-* ready)` : 'git not found on PATH (preview fallback mode)'}`);
  console.log(`  ${mark(installedCliCount > 0)} Local CLIs on PATH: ${installedCliCount}/${totalCliCount} detected${installedCliCount > 0 ? ` (${installedCliNames.join(', ')})` : ' (none found)'}`);
  for (const [prov, info] of cliEntries) {
    const ver = info.version ? ` v${info.version}` : '';
    const proto = info.protocol ? ` [${info.protocol}]` : '';
    console.log(`    ${mark(info.installed)} ${prov.padEnd(12)} ${info.bin.padEnd(8)} ${info.installed ? `found${ver}${proto} (${info.location})` : 'not found on PATH'}`);
  }
  if (installedCliCount === 0) {
    console.log('    → Install claude, codex, agy, grok, or gemini — or add any API key in TELogins');
  }
  console.log(`  ${mark(installedCliCount > 0)} Local TELogins:   ${telogins.summary.enabledCount}/${telogins.summary.totalAccounts} configured accounts enabled (${installedCliCount}/${totalCliCount} local CLIs installed, mode ${telogins.storageMode})`);
  const keyConfigured = Boolean(liveState?.telogins?.teciApi?.keyConfigured ?? telogins.teciApiKey.configured);
  const keyMasked = liveState?.telogins?.teciApi?.keyMasked ?? telogins.teciApiKey.masked;
  const keySource = liveState?.telogins?.teciApi?.keySource ?? telogins.teciApiKey.source;
  const apiStatusHealthy = !effectiveTeciEnabled || ['free-tier', 'hosted-preview', 'local-gpu'].includes(apiStatus);
  console.log(`  ${mark(keyConfigured)} TECI API Key:     ${keyConfigured ? `${keyMasked} (source: ${keySource})` : (effectiveKeyRequired ? `not set (required for hosted TECI — free key at ${effectiveSignupUrl})` : 'not set (custom endpoint)')}`);
  console.log(`  ${apiStatusHealthy ? '✓' : '✗'} TECI API Status:  ${apiStatus} (endpoint: ${effectiveApiUrl})`);
  if (apiStatus === 'key-required' || effectiveKeyMissing) {
    console.log(`    → Generate a free ToolsEnabled account API key at ${effectiveSignupUrl} and save it in TELogins (or export TECI_API_KEY)`);
  } else if (apiStatus === 'invalid-key' || effectiveAuthError === 'invalid-key') {
    console.log(`    → Saved TECI API key was rejected or revoked (HTTP 401/403) — generate a fresh free key at ${effectiveSignupUrl}`);
  } else if (effectiveTeciEnabled && (apiStatus === 'offline-fallback' || effectiveTeciReachable === false)) {
    console.log('    → TECI endpoint is unreachable — verify TECI_API_URL / network; turns fall back cleanly to your frontier CLI');
  }
  if (localLlmUrl) console.log(`  ${mark(localProbe.reachable)} Local GPU Probe:  ${localProbe.reachable ? `online at ${localLlmUrl} (${apiClient.telemetry.localLlmSeats} seats)` : `offline at ${localLlmUrl} (optional)`}`);
  console.log(`  ${mark(serverProbe.reachable)} Harness Server:   ${serverProbe.reachable ? `online at ${serverUrl} (v${serverProbe.data?.version || meta.version}, execMode=${serverProbe.data?.execMode || 'preview'})` : `not running at ${serverUrl} (run \`teharness\` to start)`}`);
  console.log('  Doctor Strong Model Tiers (via Local TELogins):');
  for (const [prov, tier] of Object.entries(doctorModelTiers)) {
    const eff = tier.effort ? ` (${tier.effort})` : '';
    console.log(`    ${mark(tier.cliInstalled && tier.cliHealthy)} ${prov.padEnd(12)} ${tier.model}${eff}`);
  }
  const rolesToPrint = liveDoctor?.roles || DOCTOR_ROLES.map((r) => ({ ...r, status: 'ready' }));
  console.log('  Doctor Roles & Hard Boundaries:');
  for (const r of rolesToPrint) {
    console.log(`    ${mark(r.status === 'healthy' || r.status === 'ready')} ${r.id.padEnd(13)} ${r.title} [${String(r.status || 'ready').toUpperCase()}]`);
  }
  if (liveDoctor) {
    const ar = liveDoctor.activeRoute;
    const arLabel = ar ? `${ar.provider}:${ar.model}${ar.effort ? ` (${ar.effort})` : ''}` : 'none';
    const cds = Object.keys(liveDoctor.cooldowns || {});
    console.log(`  ${mark(liveDoctor.enabled)} Harness Doctor:   ${String(liveDoctor.state || 'watching').toUpperCase()} · route=${arLabel} · autoHeal=${liveDoctor.autoHeal ? 'on' : 'off'} · alerts=${(liveDoctor.activeAlerts || []).length} (suppressed=${liveDoctor.suppressedAlertsCount || 0}) · cooldowns=${cds.length ? cds.join(',') : 'none'}`);
    const fr = liveDoctor.fixRoute;
    if (fr) {
      const open = fr.openProblemsCount ? ` · open problems=${fr.openProblemsCount}` : '';
      console.log(`  ${mark(fr.status === 'gated')} Fix route:        ${fr.repo || 'no repository'} · ${fr.status}${fr.detail ? ` (${fr.detail})` : ''}${open}`);
    }
  }
  console.log('────────────────────────────────────────────────────────');
  process.exitCode = nodeOk ? 0 : 1;
}

async function showWindow(url, operatorToken = null, target = {}) {
  try {
    const choice = await openAppWindow(await signedInUrl(url, operatorToken, target));
    if (choice.kind !== 'none') return choice;
    console.error(`[teharness] ${choice.reason}. Open the address from \`teharness auth login-url --url ${url}\` in a browser.`);
  } catch (err) {
    console.error(`[teharness] Could not launch the desktop window: ${err.message}. Open the address from \`teharness auth login-url --url ${url}\` in a browser.`);
  }
  return null;
}

// A background hub belongs to its launcher until the launcher has verified /health.
// IPC disconnect also covers a terminal exit or an uncatchable launcher signal.
async function announceListening(url, appStartup) {
  if (!appStartup) {
    if (process.connected) process.send({ listening: url }, () => {});
    return true;
  }
  if (!process.connected) return false;
  return new Promise(resolve => {
    function finish(accepted) {
      process.off('message', accept);
      process.off('disconnect', cancel);
      resolve(accepted);
    }
    const accept = msg => { if (msg?.acceptStartup === true) finish(true); };
    const cancel = () => finish(false);
    process.on('message', accept);
    process.once('disconnect', cancel);
    process.send({ listening: url }, err => { if (err) cancel(); });
  });
}

async function runServe(flags, { withTui = false, passthrough = [], defaultExecMode = 'preview' } = {}) {
  const appStartup = process.env.TEHARNESS_APP_STARTUP === '1' && typeof process.send === 'function';
  delete process.env.TEHARNESS_APP_STARTUP;
  const host = flags.host || process.env.TEHARNESS_HOST || '127.0.0.1';
  const port = Number.isFinite(flags.port) ? flags.port : Number(process.env.TEHARNESS_PORT || 45280);
  const localLlmUrl = flags.llmUrl || process.env.TECI_LOCAL_URL || '';
  const apiUrl = flags.apiUrl || process.env.TECI_API_URL || DEFAULT_TECI_API_URL;
  const execMode = resolveExecMode(flags, defaultExecMode);

  if (port > 0 && (withTui || flags.open)) {
    const existingUrl = formatHubUrl(host, port);
    const existing = await probeUrlHealth(existingUrl, 500);
    if (existing.reachable) {
      const operatorToken = await operatorTokenFor(existingUrl, existing.data);
      if (flags.open) await showWindow(existingUrl, operatorToken);
      if (withTui) process.exit(await launchTuiProcess(existingUrl, passthrough, { operatorToken }));
      return;
    }
    if (existing.httpStatus) {
      console.error(`[teharness] ${healthFailure(existingUrl, existing)} Start on a free port with --port 0.`);
      process.exitCode = 1;
      return;
    }
  }
  if (withTui && execMode !== 'preview' && !passthrough.includes('--snapshot-ansi') && staysReachable()) {
    const hub = await startHubInBackground(flags, host, port);
    if (hub) process.exit(await launchTuiProcess(hub.url, passthrough, { operatorToken: await operatorTokenFor(hub.url, hub.health.data) }));
  }

  const stdioPipeErrors = new WeakSet();
  const isBrokenStdioPipe = (err) => ['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ECONNRESET'].includes(err?.code);
  const isClosedStdioPipeError = (err) => Boolean(
    err && typeof err === 'object' && isBrokenStdioPipe(err) && (
      stdioPipeErrors.has(err)
      || err.stream === process.stdout
      || err.stream === process.stderr
      || err.fd === 1
      || err.fd === 2
    ),
  );
  for (const stream of [process.stdout, process.stderr]) {
    if (stream && typeof stream.on === 'function' && !stream.__teharnessServePipeGuarded) {
      Object.defineProperty(stream, '__teharnessServePipeGuarded', { value: true, enumerable: false, configurable: true });
      if (typeof stream.write === 'function') {
        const origWrite = stream.write;
        stream.write = function patchedStdioWrite(...writeArgs) {
          try {
            return origWrite.apply(this, writeArgs);
          } catch (err) {
            if (err && typeof err === 'object' && isBrokenStdioPipe(err)) stdioPipeErrors.add(err);
            throw err;
          }
        };
      }
      const onStdioError = (err) => {
        if (isBrokenStdioPipe(err)) {
          if (err && typeof err === 'object') stdioPipeErrors.add(err);
          return;
        }
        const listeners = typeof stream.listeners === 'function' ? stream.listeners('error') : [];
        const hasExternal = listeners.some((fn) => !fn?.__teharnessPipeGuard);
        const guards = listeners.filter((fn) => fn?.__teharnessPipeGuard);
        if (!hasExternal && (guards.length === 0 || guards[guards.length - 1] === onStdioError)) throw err;
      };
      onStdioError.__teharnessPipeGuard = true;
      stream.on('error', onStdioError);
    }
  }

  const { createHarnessServer } = await hubProgram();
  let instance, bound;
  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExitTimer = setTimeout(() => {
      console.error('[teharness] Graceful shutdown timed out; forcing exit.');
      process.exit(1);
    }, 15_000);
    forceExitTimer.unref?.();
    try {
      await instance?.close();
      clearTimeout(forceExitTimer);
      process.exit(exitCode);
    } catch (err) {
      clearTimeout(forceExitTimer);
      console.error(`[teharness] Could not save shutdown state: ${scrubSecrets(err?.message || String(err))}`);
      process.exit(1);
    }
  };
  const onSignal = () => { void shutdown(0); };
  const onUnhandledRejection = (reason) => {
    const detail = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
    console.error(`[teharness] Unhandled promise rejection: ${scrubSecrets(detail)}`);
  };
  const onUncaughtException = (err) => {
    if (shuttingDown && isClosedStdioPipeError(err)) return;
    const detail = err instanceof Error ? (err.stack || err.message) : String(err);
    try { console.error(`[teharness] Fatal uncaught exception: ${scrubSecrets(detail)}`); } catch {}
    if (shuttingDown) {
      process.exit(1);
      return;
    }
    shuttingDown = true;
    const fatalTimer = setTimeout(() => process.exit(1), 5_000);
    Promise.resolve(instance?.close?.({ crashed: true })).catch(() => {}).finally(() => {
      clearTimeout(fatalTimer);
      process.exit(1);
    });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('uncaughtException', onUncaughtException);
  try {
    instance = createHarnessServer({ host, port, localLlmUrl, apiUrl, execMode, teciApiEnabled: Boolean(flags.teciApi),
      operatorAuth: 'policy' });
    bound = await instance.listen();
    if (!await announceListening(bound.url, appStartup)) {
      await instance.close();
      return;
    }
    if (flags.open) await showWindow(bound.url, instance.operatorAuth.tokenForInternalUse());
    if (localLlmUrl) await instance.apiClient.probeLocalHealth({ timeoutMs: 2500 }).catch(() => {});
    const apiStatus = instance.apiClient.getApiStatus();
    const pkgMeta = readPackageMeta();
    const cachedNotice = !flags.preview ? formatUpdateBannerNotice(cachedStartupUpdateInfo(pkgMeta)) : null;
    scheduleBackgroundUpdateCheck(pkgMeta, { preview: Boolean(flags.preview) });
    if (!withTui) {
      console.log(`TEHarness running:`);
      if (cachedNotice) console.log(`  Update:           ${cachedNotice}`);
      console.log(`  TEHarness TUI: teharness tui --url ${bound.url}`);
      console.log(`  Execution Mode:   ${execMode}`);
      console.log(`  API Status:       ${apiStatus}`);
      console.log(`  TEHarness GUI: ${bound.url} (beta)`);
    }
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[teharness] Port ${port} on ${host} is already in use. Start on a free port with --port 0.`);
    } else {
      console.error(`[teharness] Could not start server on ${host}:${port}: ${err.message}`);
    }
    if (appStartup && process.connected) {
      await new Promise(resolve => process.send({ listenError: err.code, message: err.message }, resolve));
    }
    process.exit(1);
  }

  if (withTui && !shuttingDown) {
    if (process.platform !== 'win32') {
      // Once the terminal starts, it must see forwarded signals and restore the shell first.
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    const code = await launchTuiProcess(bound.url, passthrough, { operatorToken: instance.operatorAuth.tokenForInternalUse() });
    await instance.close();
    if (execMode !== 'preview' && staysReachable()) await startHubInBackground(flags, host, port);   // allowed while this terminal was open
    process.exit(code);
  }
}

/** This computer's own hub, for `teharness connect`: the one that runs, or a new one in the background. */
async function localHub() {
  const host = process.env.TEHARNESS_HOST || '127.0.0.1';
  const port = runningHub(resolveHarnessStateDir())?.port ?? Number(process.env.TEHARNESS_PORT || 45280);
  const url = formatHubUrl(host, port), health = await probeUrlHealth(url, 2000);
  if (health.httpStatus && !health.reachable) {
    console.error(`[teharness] ${healthFailure(url, health)}`);
    return null;
  }
  const hub = health.reachable ? { url, health } : await startHubInBackground({}, host, port);
  return hub && { url: hubBaseUrl(hub.url), token: await operatorTokenFor(hubBaseUrl(hub.url), hub.health.data) };
}

/** `teharness stop`: ends this person's hub, which may run in the background. */
async function runStop() {
  const stateDir = resolveHarnessStateDir(), hub = runningHub(stateDir);
  const health = hub && await probeUrlHealth(formatHubUrl('127.0.0.1', hub.port), 3000);
  if (!hub || health.data?.operatorAuth?.fingerprint !== hub.fingerprint) return console.log('TEHarness is not running.');
  process.kill(hub.pid, 'SIGTERM');   // it saves everything before it ends
  for (let tries = 0; tries < 100; tries += 1) {
    await new Promise((later) => setTimeout(later, 200));
    if (runningHub(stateDir)?.pid !== hub.pid) return console.log('TEHarness has stopped.');
  }
  console.error('TEHarness is still saving. Look again in a moment.');
  process.exitCode = 1;
}

/** Did the person allow a browser to open this computer? Then the hub runs in the background and outlives the terminal. */
function staysReachable() {
  try { return browserAllowed({ home: resolveHarnessStateDir() }) === true; } catch { return false; }
}

// `teharness app` / `teharness gui`: TEHarness in its own desktop window (GUI at `/` by default, or TUI at `/terminal/`
// with `--tui`). With no hub answering at the address it starts one in the background (same options, log in the state
// folder) and waits for it. With a hub on another computer the window host runs here, so the hub token stays off the page.
async function runApp(flags) {
  const windowTarget = {
    pathname: flags.tui ? '/terminal/' : '/',
    searchParams: {
      ...(flags.lead ? { lead: flags.lead } : {}),
      ...(flags.tui && flags.view ? { view: flags.view } : {}),
    },
  };
  const host = flags.host || process.env.TEHARNESS_HOST || '127.0.0.1';
  const port = Number.isFinite(flags.port) ? flags.port : Number(process.env.TEHARNESS_PORT || 45280);
  let targetUrl = formatHubUrl(host, port);
  let remote = flags.url ? { transport: 'url', url: flags.url } : resolveExplicitRemoteSpec(flags);
  let health = remote ? null : await probeUrlHealth(targetUrl, 800);
  const chosen = Boolean(remote);
  if (!chosen && !health.reachable && !health.httpStatus && !flags.local && !flags.preview && !Number.isFinite(flags.port)) {
    remote = readRemoteHubConfig(resolveHarnessStateDir());
  }
  if (remote) {
    try {
      const { url, token } = await openWindowHost(remote, { saveRemote: Boolean(flags.saveRemote), wait: !chosen && remote.transport === 'connect' });
      const choice = await showWindow(url, token, windowTarget);
      if (choice) console.log(`  Opened TEHarness in ${choice.label}.`);
      else process.exitCode = 2;
      return;
    } catch (err) {
      const local = !chosen && remote.transport === 'connect';
      console.error(`[teharness] ${err.message} ${local ? 'Starting a local hub instead (or pass --connect to wait longer).' : chosen ? '' : 'Pass --local to start a local hub instead.'}`.trim());
      if (!local) process.exit(1);
    }
  }
  if (health.httpStatus && !health.reachable) {
    console.error(`[teharness] ${healthFailure(targetUrl, health)} Start on a free port with \`teharness app --port 0\`.`);
    process.exit(1);
  }
  if (!health.reachable) {
    const hub = await startHubInBackground(flags, host, port);
    if (!hub) process.exit(1);
    ({ url: targetUrl, health } = hub);
  }
  const choice = await showWindow(targetUrl, await operatorTokenFor(hubBaseUrl(targetUrl), health.data), windowTarget);
  if (!choice) { process.exitCode = 2; return; }
  console.log(`  Opened TEHarness at ${targetUrl} in ${choice.label}.`);
}

/** Start a hub in the background, with its log in the state folder: { url, health }, or null once it has said what is wrong. */
async function startHubInBackground(flags, host, port) {
  let url = formatHubUrl(host, port), health;
  const args = [path.join(ROOT_DIR, 'bin', 'teharness.mjs'), 'serve', '--port', String(port), '--host', host];
  args.push(resolveExecMode(flags, 'live-cli') === 'preview' ? '--preview' : '--live');   // like plain `teharness`
  if (flags.teciApi) args.push('--teci-api');
  if (flags.apiUrl) args.push('--api-url', flags.apiUrl);
  if (flags.llmUrl) args.push('--llm-url', flags.llmUrl);
  const stateDir = resolveHarnessStateDir();
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(stateDir, 'app-hub.log');
  const log = fs.openSync(logPath, 'a', 0o600);
  let child, startup;
  try {
    child = spawn(process.execPath, args, { detached: true, windowsHide: true, stdio: ['ignore', log, log, 'ipc'],
      env: { ...process.env, TEHARNESS_APP_STARTUP: '1' } });
    startup = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(null), 15000);
      child.once('message', msg => { clearTimeout(timer); resolve(msg); });
      child.once('exit', () => { clearTimeout(timer); resolve(null); });
      child.once('error', err => { clearTimeout(timer); reject(err); });
    });
    if (startup?.listening) url = normalizeAppUrl(startup.listening);
    health = await probeUrlHealth(url, 1500);
    if (health.reachable && startup?.listening) {
      await new Promise((resolve, reject) => child.send({ acceptStartup: true }, err => err ? reject(err) : resolve()));
    } else if (!startup && child.exitCode === null) {
      child.kill();
    }
  } finally {
    fs.closeSync(log);
    if (child?.connected) child.disconnect();
    child?.unref();
  }
  if (health.reachable) {
    if (startup?.listening) console.log(`  Started the TEHarness hub at ${url} (log: ${logPath})`);
    return { url, health };
  }
  if (startup?.listenError === 'EADDRINUSE') {
    console.error(`[teharness] Port ${port} on ${host} is already in use. Start on a free port with \`teharness app --port 0\`.`);
  } else if (startup?.listenError === 'STATE_DIRECTORY_IN_USE') {
    console.error(`[teharness] ${startup.message}`);
  } else {
    console.error(`[teharness] The hub did not start at ${url}. Its log: ${logPath}`);
  }
  return null;
}

async function runTui(flags, passthrough) {
  scheduleBackgroundUpdateCheck(readPackageMeta(), { preview: Boolean(flags.preview) });
  if (flags.lead) passthrough = [...passthrough, '--lead', flags.lead];
  if (flags.url) {
    if (flags.saveRemote) {
      writeRemoteHubConfig(resolveHarnessStateDir(), { transport: 'url', url: hubBaseUrl(flags.url) });
    }
    const probe = await probeUrlHealth(flags.url, 1500);
    const operatorToken = probe.reachable ? await operatorTokenFor(hubBaseUrl(flags.url), probe.data) : null;
    const code = await launchTuiProcess(flags.url, passthrough, { operatorToken });
    process.exit(code);
  }
  const explicitRemote = resolveExplicitRemoteSpec(flags);
  if (explicitRemote) {
    const conn = await openRemoteHubTransport(explicitRemote, { saveRemote: Boolean(flags.saveRemote) });
    let code = 0;
    try {
      code = await launchTuiProcess(conn.url, passthrough, { operatorToken: conn.operatorToken, credentialKey: conn.credentialKey, computerHost: conn.computerHost || null });
    } finally {
      await conn.close();
    }
    process.exit(code);
  }
  const host = flags.host || process.env.TEHARNESS_HOST || '127.0.0.1';
  const port = Number.isFinite(flags.port) ? flags.port : Number(process.env.TEHARNESS_PORT || 45280);
  if (port > 0) {
    const targetUrl = formatHubUrl(host, port);
    const existing = await probeUrlHealth(targetUrl, 600);
    if (existing.reachable) {
      const code = await launchTuiProcess(targetUrl, passthrough, { operatorToken: await operatorTokenFor(targetUrl, existing.data) });
      process.exit(code);
    }
  }

  // Automatically reuse a saved remote hub (SSH port-forward, Connect relay, or URL) when no local hub is running.
  if (!flags.local && !flags.preview && !Number.isFinite(flags.port)) {
    const saved = readRemoteHubConfig(resolveHarnessStateDir());
    if (saved) {
      try {
        const conn = await openRemoteHubTransport(saved, { waitPeerMs: saved.transport === 'connect' ? 4000 : 12000 });
        let code = 0;
        try {
          code = await launchTuiProcess(conn.url, passthrough, { operatorToken: conn.operatorToken, credentialKey: conn.credentialKey, computerHost: conn.computerHost || null });
        } finally {
          await conn.close();
        }
        process.exit(code);
      } catch (err) {
        if (saved.transport === 'connect') {
          console.error(`[teharness] ${err.message} Starting a local hub instead (or pass --connect to wait longer).`);
        } else {
          console.error(`[teharness] ${err.message} Pass --local to start a local hub instead.`);
          process.exit(1);
        }
      }
    }
  }

  await runServe(flags, { withTui: true, passthrough, defaultExecMode: 'live-cli' });
}

async function waitForTurnReply(request, baseUrl, lead, accepted, deadline) {
  const route = `${baseUrl}/api/leads/${encodeURIComponent(lead.id)}`;
  const ticket = accepted.queueId;
  const userId = accepted.userMsg?.id;
  let replyId = accepted.assistantMsg?.id;
  function raise(code, message) { throw Object.assign(new Error(message), { code }); }
  if (!replyId && !userId && !ticket) raise('invalid_receipt', 'The hub acknowledged the send without identifying its turn.');

  const earlierParts = [];
  function replyIn(messages) {
    if (!replyId) {
      const user = messages.findIndex(row => row.role === 'user' &&
        ((ticket && row.queueId === ticket) || (userId && row.id === userId)));
      if (user < 0) return null;
      const below = messages[user + 1];
      // A message that landed in a running turn names the reply part that answers it.
      replyId = messages[user].replyId || (below?.role === 'assistant' ? below.id : undefined);
    }
    let reply = messages.find(row => row.id === replyId);
    // Messages that came in during the turn split its reply. The answer is complete with the last part.
    while (reply?.turnStatus === 'steered') {
      const next = messages.find(row => row.steeredFromMessageId === replyId);
      if (!next) return null;
      earlierParts.push(reply);
      reply = next;
      replyId = next.id;
    }
    return reply;
  }
  function wholeReply(reply) {
    const parts = [...earlierParts, reply];
    return parts.length === 1 ? reply : {
      ...reply,
      text: parts.map(part => part.text).filter(Boolean).join('\n\n---\n\n'),
      toolEvents: parts.flatMap(part => part.toolEvents || []),
    };
  }
  async function history(before) {
    const response = await request(`${route}/messages?limit=200${before ? '&before=' + before : ''}`);
    if (!response.ok) {
      await response.body?.cancel();
      raise('poll_failed', `Could not read the turn history for "${lead.id}" (HTTP ${response.status}).`);
    }
    return response.json();
  }
  const priorCount = lead.messageCount ?? lead.messages?.length ?? 0;
  let useHistory = Boolean(ticket);
  let ticketMissing = false;
  let nextQueueCheck = 0;
  while (performance.now() < deadline) {
    let rows, start;
    if (!useHistory) {
      const response = await request(route);
      if (response.ok) {
        const { lead: current } = await response.json();
        rows = current?.messages || [];
        start = current?.messagesOmitted || 0;
      } else {
        await response.body?.cancel();
        if (response.status !== 404 && response.status !== 405) raise('poll_failed', `Could not read lead "${lead.id}" (HTTP ${response.status}).`);
        // Earlier hubs expose the transcript without a single-lead GET.
        useHistory = true;
      }
    }
    if (useHistory) ({ messages: rows, start } = await history());
    let reply = replyIn(rows);
    while (!reply && start > priorCount) {
      const page = await history(start);
      if (!page.messages?.length || page.start >= start) break;
      // A user row and the parts of its reply can straddle a page boundary.
      rows = [...page.messages, ...rows];
      reply = replyIn(rows);
      start = page.start;
    }
    if (reply && !reply.streaming && !['queued', 'waiting-for-reset'].includes(reply.turnStatus)) return wholeReply(reply);
    if (ticket && !replyId) {
      if (ticketMissing) raise('queue_cancelled', `Queued turn "${ticket}" was removed before it ran.`);
      if (performance.now() >= nextQueueCheck) {
        const response = await request(route + '/queue');
        if (!response.ok) {
          await response.body?.cancel();
          raise('poll_failed', `Could not read the queue for "${lead.id}" (HTTP ${response.status}).`);
        }
        const { items } = await response.json();
        // The ticket may have moved into the transcript after our history read.
        // Read it once more before reporting removal.
        ticketMissing = Array.isArray(items) && !items.some(item => item.id === ticket);
        nextQueueCheck = performance.now() + 600;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  raise('timeout', `Timed out waiting for the submitted turn on "${lead.id}".`);
}

async function runOneShot(flags, passthrough) {
  const prompt = passthrough.join(' ').trim();
  if (!prompt) {
    const msg = 'Usage: teharness run "<prompt>" [--url <url>] [--lead <id|name>] [--provider <p>] [--model <m>] [--mode ask|work] [--effort <e>] [--live] [--timeout <sec>] [--json]';
    if (flags.json) console.log(JSON.stringify({ ok: false, error: 'empty_prompt', message: msg }));
    else console.error(`[teharness] ${msg}`);
    process.exitCode = 1;
    return;
  }
  const { createHarnessServer, inferProviderFromModel, normalizeVendorAlias, providerHasModel, resolveProviderModel } = await hubProgram();

  const host = flags.host || process.env.TEHARNESS_HOST || '127.0.0.1';
  const requestedPort = Number.isFinite(flags.port) ? flags.port : Number(process.env.TEHARNESS_PORT || 45280);
  const localLlmUrl = flags.llmUrl || process.env.TECI_LOCAL_URL || '';
  const apiUrl = flags.apiUrl || process.env.TECI_API_URL || DEFAULT_TECI_API_URL;
  const execMode = resolveExecMode(flags, 'preview');
  // --timeout accepts seconds, a duration (90m, 2h, 1d) or unlimited/0; default 180 seconds.
  const timeoutSec = flags.timeout === undefined ? 180 : parseWaitSec(flags.timeout);
  if (timeoutSec === undefined) {
    const errMsg = `Invalid --timeout "${flags.timeout}". Use seconds, a duration such as 90m or 2h, or unlimited.`;
    if (flags.json) console.log(JSON.stringify({ ok: false, error: 'invalid_timeout', message: errMsg }));
    else console.error(`[teharness] ${errMsg}`);
    process.exitCode = 1;
    return;
  }

  let mode = null;
  if (typeof flags.mode === 'string' && flags.mode.trim()) {
    const m = flags.mode.trim().toLowerCase();
    if (m === 'ask' || m === 'read') mode = 'READ';
    else if (m === 'work' || m === 'act') mode = 'ACT';
    else {
      const errMsg = `Invalid --mode "${flags.mode}". Use "ask" or "work".`;
      if (flags.json) console.log(JSON.stringify({ ok: false, error: 'invalid_mode', message: errMsg }));
      else console.error(`[teharness] ${errMsg}`);
      process.exitCode = 1;
      return;
    }
  }

  const startedAt = Date.now();
  const deadline = performance.now() + timeoutSec * 1000;
  // AbortSignal.timeout overflows above about 24.8 days, so long and unlimited waits use the chained turn deadline.
  const runAbort = new AbortController();
  createTurnDeadline(timeoutSec * 1000, () => runAbort.abort(new DOMException('The operation timed out.', 'TimeoutError')));
  const signal = runAbort.signal;
  let authHeaders = {};
  // Only a command that a person types into a terminal is sent under that name. Scripts and agents say what they are.
  const byHand = process.stdin.isTTY && process.stdout.isTTY && !process.env.TEHARNESS_RUN_TOKEN;
  const client = byHand ? 'command line' : 'command line script';
  const request = (url, options = {}) => fetch(url, { ...options, headers: { 'x-teharness-client': client, ...authHeaders, ...(options.headers || {}) }, signal });
  let ephemeralServer = null;
  let ephemeralStateDir = null;
  let baseUrl = null;
  let cleanupPromise;
  let interrupted = false;
  const scratchSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];

  function cleanup() {
    return cleanupPromise ??= (async () => {
      if (ephemeralServer) await ephemeralServer.close().catch(() => {});
      if (ephemeralStateDir) {
        for (const name of scratchSignals) process.off(name, interruptScratch);
        fs.rmSync(ephemeralStateDir, { recursive: true, force: true });
      }
    })();
  }

  async function interruptScratch(name) {
    if (interrupted) return;
    interrupted = true;
    try {
      await cleanup();
    } finally {
      process.kill(process.pid, name);
    }
  }

  const fail = (code, message) => {
    if (interrupted) return;
    if (signal.aborted) {
      code = 'timeout';
      message = `Timed out after ${formatDurationSec(timeoutSec)} waiting for TEHarness.`;
    }
    if (flags.json) console.log(JSON.stringify({ ok: false, error: code, message }));
    else console.error(`[teharness] ${message}`);
    process.exitCode = 1;
  };

  try {
    if (flags.url) {
      const normalized = normalizeAppUrl(flags.url);
      if (!normalized) return fail('invalid_url', `Not a valid http(s) URL: ${flags.url}`);
      const probe = await probeUrlHealth(normalized, Math.min(1500, timeoutSec * 1000));
      if (!probe.reachable) {
        return fail('hub_unreachable', `${healthFailure(normalized, probe)} Start the hub with \`teharness serve\` or omit --url to run standalone.`);
      }
      baseUrl = hubBaseUrl(normalized);
      authHeaders = bearer(await operatorTokenFor(baseUrl, probe.data));
    } else if (requestedPort > 0) {
      const defaultUrl = formatHubUrl(host, requestedPort);
      const probe = await probeUrlHealth(defaultUrl, 800);
      if (probe.reachable) {
        baseUrl = defaultUrl;
        authHeaders = bearer(await operatorTokenFor(baseUrl, probe.data));
      }
    }

    if (!baseUrl) {
      let stateDir;
      if (process.env.TEHARNESS_STATE_DIR || execMode === 'live-cli') {
        stateDir = resolveHarnessStateDir();
      } else {
        ephemeralStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-run-'));
        for (const name of scratchSignals) process.once(name, interruptScratch);
        stateDir = ephemeralStateDir;
      }
      const serverOptions = {
        host,
        port: 0,
        stateDir,
        localLlmUrl,
        apiUrl,
        execMode,
        standaloneRun: true,
        probeVersionsOnStart: execMode !== 'preview',
        teciApiEnabled: Boolean(flags.teciApi),
        // This private hub serves only this run, which holds its token.
        operatorAuth: 'required',
      };
      while (!ephemeralServer) {
        signal.throwIfAborted();
        try {
          ephemeralServer = createHarnessServer(serverOptions);
        } catch (err) {
          if (err.code !== 'STATE_DIRECTORY_IN_USE') throw err;
          if (err.ownerKind !== 'run' || performance.now() >= deadline) {
            return fail('state_directory_in_use', err.message);
          }
          await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 100));
        }
      }
      const bound = await ephemeralServer.listen();
      baseUrl = bound.url.replace(/\/+$/, '');
      authHeaders = bearer(ephemeralServer.operatorAuth.tokenForInternalUse());
    }

    const stRes = await request(`${baseUrl}/api/state`);
    if (!stRes.ok) {
      await stRes.body?.cancel();
      return fail('state_error', `Hub returned HTTP ${stRes.status} while reading state.`);
    }
    const st = await stRes.json();
    const leads = Array.isArray(st.leads) ? st.leads : [];

    async function spawnCliRunLead() {
      const spawnBody = {
        name: 'CLI Run',
        ...(flags.provider ? { provider: flags.provider } : {}),
        ...(flags.model ? { model: flags.model } : {}),
        ...(mode ? { mode } : {}),
        ...(flags.effort ? { effort: flags.effort } : {}),
      };
      const spRes = await request(`${baseUrl}/api/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(spawnBody),
      });
      const spData = await spRes.json().catch(() => ({}));
      if (!spRes.ok || !spData.lead) {
        fail(spData.error || 'lead_spawn_failed', spData.message || `Could not create lead (HTTP ${spRes.status}).`);
        return null;
      }
      return spData.lead;
    }

    let targetLead = null;
    if (typeof flags.lead === 'string' && flags.lead.trim()) {
      const needle = flags.lead.trim();
      const needleLow = needle.toLowerCase();
      targetLead = leads.find((l) => l.id === needle)
        || leads.find((l) => String(l.name || '').toLowerCase() === needleLow)
        || null;
      if (!targetLead) {
        const avail = leads.length > 0
          ? `Available leads: ${leads.map((l) => `${l.id} (${l.name})`).join(', ')}.`
          : 'No leads exist on the hub yet.';
        return fail('lead_not_found', `Lead "${needle}" was not found. ${avail}`);
      }
    } else if (leads.length === 0) {
      targetLead = await spawnCliRunLead();
      if (!targetLead) return;
    } else if (flags.provider || flags.model) {
      const active = leads.find((l) => l.id === st.activeLeadId) || leads[0];
      const normReqProvider = flags.provider ? normalizeVendorAlias(flags.provider) : null;
      const reqModelTrim = typeof flags.model === 'string' ? flags.model.trim() : '';
      const reqModelLow = reqModelTrim.toLowerCase();
      let providerMatches = true;
      if (normReqProvider === 'te') {
        if (['teci-preview', 'teci', 'teci-1', 'teci 1', 'teci1'].includes(reqModelLow)) {
          providerMatches = active.provider === 'teci';
        } else {
          providerMatches = active.te?.kind === 'orch';
        }
      } else if (normReqProvider) {
        providerMatches = active.provider === normReqProvider || active.customProviderId === flags.provider;
      } else if (reqModelTrim) {
        const inferredProv = inferProviderFromModel(reqModelTrim);
        if (inferredProv === 'te') providerMatches = active.te?.kind === 'orch';
        else if (inferredProv) providerMatches = active.provider === inferredProv;
      }
      const modelMatches = !reqModelTrim
        || (normReqProvider === 'te' && (!reqModelLow || reqModelLow === 'orch' || reqModelLow === 'te-orch') && active.te?.kind === 'orch')
        || active.model === reqModelTrim
        || (!['custom', 'ollama'].includes(active.provider)
            && providerHasModel(active.provider, reqModelTrim)
            && resolveProviderModel(active.provider, reqModelTrim).id === active.model);
      const matchesActive = providerMatches && modelMatches;
      if (matchesActive) {
        targetLead = active;
      } else {
        targetLead = await spawnCliRunLead();
        if (!targetLead) return;
      }
    } else {
      targetLead = leads.find((l) => l.id === st.activeLeadId) || leads[0];
    }

    const msgBody = {
      text: prompt,
      ...(mode ? { mode } : {}),
      ...(flags.effort ? { effort: flags.effort } : {}),
      ...(flags.model ? { model: flags.model } : {}),
    };
    const msgRes = await request(`${baseUrl}/api/leads/${encodeURIComponent(targetLead.id)}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgBody),
    });
    const msgData = await msgRes.json().catch(() => ({}));
    if (!msgRes.ok) {
      return fail(msgData.error || 'message_failed', msgData.message || `Failed to send prompt (HTTP ${msgRes.status}).`);
    }

    const leadId = msgData.leadId || targetLead.id;
    const finalLead = leads.find(lead => lead.id === leadId) || (targetLead.id === leadId ? targetLead : { id: leadId });
    const readAcceptedTurn = () => waitForTurnReply(request, baseUrl, finalLead, msgData, deadline);
    const finalMsg = await readAcceptedTurn().catch(err => {
      // A pooled HTTP connection may have expired while the hub was busy.
      // Resume observation of the same receipt with the original deadline.
      if (signal.aborted || !['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(err.cause?.code)) throw err;
      return readAcceptedTurn();
    });

    const turnStatus = String(finalMsg.turnStatus || '');
    if (finalMsg.turnFailed === true || turnStatus.startsWith('interrupted') || turnStatus.startsWith('stopped:')) {
      return fail(
        finalMsg.errorCode || (turnStatus.startsWith('interrupted') ? 'turn_interrupted' : 'turn_failed'),
        String(finalMsg.text || 'The lead could not complete the turn.').replace(/\*\*/g, '').trim()
      );
    }

    const elapsedSec = typeof finalMsg.elapsedSec === 'number'
      ? finalMsg.elapsedSec
      : Number(Math.max(0.01, (Date.now() - startedAt) / 1000).toFixed(2));
    const payload = {
      ok: true,
      leadId,
      provider: finalMsg.provider || finalLead.provider,
      model: finalMsg.modelId || finalLead.model,
      execMode: st.execMode || execMode,
      text: String(finalMsg.text || ''),
      toolEvents: Array.isArray(finalMsg.toolEvents) ? finalMsg.toolEvents : [],
      thinkingSec: Number(finalMsg.thinkingSec) || 0,
      elapsedSec,
    };

    if (!interrupted) {
      if (flags.json) console.log(JSON.stringify(payload, null, 2));
      else console.log(payload.text);
    }
  } catch (err) {
    return fail(err.code || 'run_failed', err.message || String(err));
  } finally {
    await cleanup();
  }
}

async function main() {
  const [action, name, workspaceArg, ...extra] = process.argv.slice(2);
  if (action === 'connector' && name !== '--help') {
    let workspace = workspaceArg;
    if (name === 'toolsengine') {
      const paths = [workspaceArg, ...extra].filter((v) => v !== undefined && v !== '--no-browser');
      if (paths.length > 1 || paths[0]?.startsWith('--')) throw new Error('Usage: teharness connector toolsengine [workspace] [--no-browser]');
      workspace = paths[0];
    } else if (name === 'tevault' && workspaceArg === '--vault-dir') {
      if (extra.length !== 1) throw new Error('Usage: teharness connector tevault [--vault-dir <dir>]');
      workspace = extra[0];
    } else if (name === 'telogins' && workspaceArg === '--state-dir') {
      if (extra.length !== 1) throw new Error('Usage: teharness connector telogins [--state-dir <dir>]');
      workspace = extra[0];
    } else if (name === 'knowledge' && workspaceArg === '--config') {
      if (extra.length !== 1) throw new Error('Usage: teharness connector knowledge --config <config.json>');
      workspace = extra[0];
    } else if (name === 'microvm') {
      const mArgs = [workspaceArg, ...extra].filter((v) => v !== undefined);
      let socketPath = process.env.TEHARNESS_MICROVM_PORTAL_SOCK || '';
      let workspaceId = process.env.TEHARNESS_WORKSPACE_ID || '';
      for (let i = 0; i < mArgs.length; i += 1) {
        if (mArgs[i] === '--socket' && mArgs[i + 1]) { socketPath = mArgs[++i]; }
        else if (mArgs[i] === '--workspace' && mArgs[i + 1]) { workspaceId = mArgs[++i]; }
        else if (!socketPath) { socketPath = mArgs[i]; }
      }
      if (!socketPath) throw new Error('Usage: teharness connector microvm --socket <portal.sock> [--workspace <id>]');
      workspace = { socketPath, workspaceId };
    } else if (name === 'computer') {
      workspace = {};
    } else if (name === 'screen-control') {
      const sArgs = [workspaceArg, ...extra].filter((v) => v !== undefined);
      const opts = {};
      for (let i = 0; i < sArgs.length; i += 1) {
        if (sArgs[i] === '--session' && sArgs[i + 1]) opts.sessionId = sArgs[++i];
        else if (sArgs[i] === '--state-dir' && sArgs[i + 1]) opts.stateDir = sArgs[++i];
        else if (sArgs[i] === '--display' && sArgs[i + 1]) opts.display = sArgs[++i];
        else if (sArgs[i] === '--allow-sign-in') opts.allowSignIn = true;
      }
      workspace = opts;
    } else if (extra.length) throw new Error('Usage: teharness connector <toolsengine|tevault|fleet|telogins|teci|knowledge|microvm|computer|screen-control> [workspace]');
    return runConnector(name, workspace);
  }
  if (action === 'vault' && name === 'key-store') {
    // teharness vault key-store status | migrate --to os|file [--vault-dir <dir>]
    // Where the bundled TEVault keeps its key (server/vendor/connectors/tevault/src/key-store.js). Prints names
    // and counts only, never the key.
    const rest = [workspaceArg, ...extra].filter((v) => v !== undefined);
    const dirAt = rest.indexOf('--vault-dir');
    if (dirAt >= 0) {
      const dir = rest[dirAt + 1];
      if (!dir) throw new Error('Usage: teharness vault key-store status|migrate --to os|file [--vault-dir <dir>]');
      const vaultDir = path.resolve(dir);
      process.env.TEVAULT_DIR = vaultDir;
      process.env.TEVAULT_HOME = vaultDir;
      process.env.TEAA_VAULT_HOME = vaultDir;
      rest.splice(dirAt, 2);
    }
    const sub = rest[0] || 'status';
    if (!['status', 'migrate'].includes(sub) || (sub === 'migrate' && (rest[1] !== '--to' || !['os', 'file'].includes(rest[2])))) {
      throw new Error('Usage: teharness vault key-store status|migrate --to os|file [--vault-dir <dir>]');
    }
    const entry = fileURLToPath(new URL('../server/vendor/connectors/tevault/bin/tevault.js', import.meta.url));
    process.argv = [process.execPath, entry, 'key-store', ...rest];
    await import(new URL('../server/vendor/connectors/tevault/bin/tevault.js', import.meta.url).href);
    return;
  }
  if (action === 'connectors' && name !== '--help') {
    if (workspaceArg !== undefined) throw new Error('Usage: teharness connectors [workspace]');
    console.log(JSON.stringify({ mcpServers: connectorSpecs(name || process.cwd()) }, null, 2));
    return;
  }
  if (process.argv[2] === 'connect') {
    const { runConnectCommand } = await import('./connect-command.mjs');
    try {
      process.exitCode = await runConnectCommand(process.argv.slice(3), { launchTui: launchTuiProcess, tunnelOperatorToken, localHub });
    } catch (err) {
      console.error(`[teharness connect] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'computer') {
    const { runComputerCommand } = await import('./computer-command.mjs');
    try {
      process.exitCode = await runComputerCommand(process.argv.slice(3));
    } catch (err) {
      console.error(`[teharness computer] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'microvm') {
    const { runMicroVmCommand } = await import('./microvm-command.mjs');
    try {
      process.exitCode = await runMicroVmCommand(process.argv.slice(3));
    } catch (err) {
      console.error(`[teharness microvm] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (process.argv[2] === 'workspace') {
    const { runWorkspaceCommand } = await import('./workspace-command.mjs');
    try {
      process.exitCode = await runWorkspaceCommand(process.argv.slice(3));
    } catch (err) {
      console.error(`[teharness workspace] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'auth') {
    const { runAuthCommand } = await import('./auth-command.mjs');
    try {
      process.exitCode = await runAuthCommand(process.argv.slice(3));
    } catch (err) {
      console.error(`[teharness auth] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'passkey') {
    const { runPasskeyCommand } = await import('./passkey-command.mjs');
    try {
      process.exitCode = await runPasskeyCommand(process.argv.slice(3));
    } catch (err) {
      console.error(`[teharness passkey] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'fleet-hub') {
    const { runFleetHubCommand } = await import('../server/lib/fleet-hub-command.mjs');
    try {
      process.exitCode = await runFleetHubCommand(process.argv.slice(3), { stateDir: resolveHarnessStateDir() });
    } catch (err) {
      console.error(`[teharness fleet-hub] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'worker') {
    try {
      process.exitCode = await runWorkerCommand(process.argv.slice(3));
    } catch (err) {
      console.error(`[teharness worker] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (['instance-manager', 'im', 'instances'].includes(process.argv[2])) {
    const { runInstanceManagerCommand } = await import('./instance-manager-command.mjs');
    try {
      process.exitCode = await runInstanceManagerCommand(process.argv.slice(3), {
        openTui: async ({ url, port } = {}) => {
          const tuiFlags = { url: url || null, port: Number.isFinite(port) ? port : null };
          await runTui(tuiFlags, ['--view', 'instances']);
          return 0;
        },
      });
    } catch (err) {
      if (process.argv.slice(3).includes('--json')) {
        console.log(JSON.stringify({ ok: false, code: err.code || 'INVALID_ARGUMENT', error: err.message || 'Agent Launcher request failed.' }));
      } else console.error(`[teharness instance-manager] ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }
  const meta = readPackageMeta();
  const { command, flags, passthrough } = parseArgs(process.argv.slice(2));

  if (flags.help && command === 'login') {
    console.log(`TEHarness Sign-In (v${meta.version})

Usage:
  teharness login [target] [options]

Targets:
  (none)       Interactive sign-in menu (or status checklist in non-TTY)
  status       Show ToolsEnabled Connect, AI CLI, and TECI API key status
  connect      Pair this computer with your ToolsEnabled account
  codex        Sign in to Codex CLI (uses --device-auth over SSH or with --device-auth)
  claude       Sign in to Claude Code
  gemini|agy   Sign in to Gemini / Antigravity CLI
  grok         Sign in to Grok CLI
  teci         Show free Hosted TECI API key setup URL

Options:
  --device-auth   Use device-code auth flow for supported CLIs (e.g. Codex)
  --no-open       Print approval links instead of opening a browser
  --json          Output machine-readable JSON
  --help, -h      Show this help message`);
    process.exit(0);
  }
  if (flags.help || command === 'help') {
    printHelp(meta);
    process.exit(0);
  }
  if (flags.version || command === 'version') {
    console.log(meta.version);
    process.exit(0);
  }
  if (flags.update || command === 'update') {
    if (passthrough.length > 0) {
      console.error(`[teharness update] Unknown argument(s): ${passthrough.join(' ')}\nUsage: teharness update [--check] [--force] [--json]`);
      process.exit(1);
    }
    await runUpdate(flags, meta);
    return;
  }

  if (command === 'migrate-state') {
    const paths = {};
    for (let i = 0; i < passthrough.length; i += 2) {
      const key = passthrough[i];
      const value = passthrough[i + 1];
      if (!['--from', '--to'].includes(key) || !value || value.startsWith('--') || paths[key]) {
        throw new Error('Usage: teharness migrate-state --from <old-dir> [--to <new-dir>] [--json]');
      }
      paths[key] = value;
    }
    if (!paths['--from']) throw new Error('Specify the existing workspace with --from <old-dir>.');
    const result = migrateStateDirectory(paths['--from'], paths['--to']);
    if (flags.json) console.log(JSON.stringify(result));
    else console.log(`${result.action}: ${result.source} → ${result.destination}`);
  } else if (command === 'login') {
    await runLogin(flags, passthrough);
  } else if (command === 'doctor') {
    await runDoctor(flags, meta);
  } else if (command === 'savings') {
    await runSavings(flags);
  } else if (command === 'run') {
    await runOneShot(flags, passthrough);
  } else if (command === 'tui') {
    await runTui(flags, passthrough);
  } else if (command === 'stop') {
    await runStop();
  } else if (command === 'app') {
    await runApp(flags);
  } else if (command === 'gui') {
    await runApp({ ...flags, gui: true, tui: false });
  } else if (command === 'serve') {
    await runServe(flags, { withTui: false, passthrough });
  } else if (command === 'start') {
    const interactiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const withTui = Boolean(flags.tui || (interactiveTty && !flags.noTui && !flags.open));
    if (withTui && (flags.url || flags.ssh || flags.connect || (!flags.local && !flags.preview && !Number.isFinite(flags.port) && (process.env.TEHARNESS_REMOTE_SSH || process.env.TEHARNESS_REMOTE_URL || readRemoteHubConfig(resolveHarnessStateDir()))))) {
      await runTui(flags, passthrough);
    } else {
      await runServe(flags, { withTui, passthrough, defaultExecMode: withTui ? 'live-cli' : 'preview' });
    }
  } else {
    console.error(`[teharness] Unknown command: ${command}\nRun \`teharness --help\` for usage.`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[teharness] Error: ${err.message}`);
  process.exit(1);
});
