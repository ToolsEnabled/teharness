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
 *   teharness app [--url http://127.0.0.1:45280] [--port 45280] [--host 127.0.0.1]   # companion GUI (beta)
 */
import fs from 'node:fs';
import { connectorSpecs, runConnector } from '../server/lib/bundled-connectors.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createHarnessServer, formatHubUrl, inferProviderFromModel, normalizeVendorAlias, providerHasModel, resolveHarnessStateDir, resolveProviderModel } from '../server/teharness-server.mjs';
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
import { formatSelfUpdateOutput, runSelfUpdate } from '../server/lib/self-update.mjs';
import {
  createConnectHubProxy, fetchRemoteOperatorToken, openSshHubTunnel, readRemoteHubConfig, validatePortNumber, writeRemoteHubConfig,
} from '../server/lib/remote-tui.mjs';
import {
  bearer, candidateOperatorTokens, chooseVerifiedOperatorToken, OPERATOR_TOKEN_ENV, saveHubCredential, tokenFingerprint, verifyHubHoldsToken,
} from '../server/lib/operator-auth.mjs';
import { runWorkerCommand } from './worker-command.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const TUI_SCRIPT = path.join(ROOT_DIR, 'tui', 'teharness-tui.mjs');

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
      flags.noTui = false;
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
  teharness app [options]      Open the companion desktop GUI window (beta)
  teharness connectors [dir]   Print native MCP configuration for both bundled connectors
  teharness connector <name>   Start toolsengine [workspace], tevault, telogins, teci, knowledge, microvm, or computer over stdio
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
  teharness connect            Connect this computer to your ToolsEnabled account (short code; see connect --help)
  teharness worker --help      Show worker commands for a running Work lead turn
  teharness fleet-hub <status|stop>  Show or stop the Fleet hub (it outlives TEHarness restarts)

Options:
  --port, -p <port>            Server port (default: 45280 or TEHARNESS_PORT)
  --host, -H <host>            Server bind host (default: 127.0.0.1 or TEHARNESS_HOST; loopback addresses only)
  --live                       Start in live-cli mode with a clean 0-lead workspace (default for interactive TUI)
  --preview                    Start in safe preview sandbox mode with seeded demo data (zero CLI quota spend)
  --teci-api                   Turn on the hosted TECI API at start (same as its switch in TELogins)
  --tui                        Launch the 24-bit Terminal UI after starting or attaching to the hub
  --no-tui                     Start the hub without auto-launching the Terminal UI on an interactive TTY
  --open                       Open the companion GUI (beta) once the foreground hub is ready
  --url <http-url>             Connect TUI / app / run / doctor to an existing harness server URL
  --ssh <host>                 Run TUI locally against a remote hub over an automatic SSH port-forward (zero typing lag)
  --remote-port <port>         Remote hub port for --ssh (default: 45280)
  --connect                    Run local TUI against a remote hub over ToolsEnabled Connect relay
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
  --view <name>                Initial TUI view for \`teharness tui\` (leads, workers, diffs, offload, system, hero)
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
  TEHARNESS_APP                Window for \`teharness app\` (beta): chromium | webkit | browser (default: best available)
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

function hubBaseUrl(address) {
  const url = new URL(address);
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/+$/, '');
}

async function probeUrlHealth(baseUrl, timeoutMs = 800) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let httpStatus;
  try {
    const res = await fetch(`${hubBaseUrl(baseUrl)}/health`, { signal: ctrl.signal, redirect: 'manual' });
    httpStatus = res.status;
    if (!res.ok) {
      await res.body?.cancel();
      return { reachable: false, httpStatus };
    }
    const data = await res.json();
    return { reachable: data?.ok === true && data.service === 'teharness', data, httpStatus };
  } catch {
    return { reachable: false, httpStatus };
  } finally {
    clearTimeout(timer);
  }
}

function healthFailure(url, health) {
  return health.httpStatus
    ? `The service at ${url} did not return TEHarness health (HTTP ${health.httpStatus}).`
    : `Could not reach TEHarness at ${url}.`;
}

// Operator sign-in (server/lib/operator-auth.mjs): the token this program can read for the hub at `baseUrl`,
// chosen by the fingerprint the hub publishes in /health and used only after the hub answers a fresh
// challenge with it (so a program that took over the port cannot collect it). Null for an older hub or when
// none fits.
async function operatorTokenFor(baseUrl, healthData, credentialKeys = []) {
  const candidates = candidateOperatorTokens(baseUrl, { stateDir: resolveHarnessStateDir(), credentialKeys });
  return (await chooseVerifiedOperatorToken(baseUrl, candidates, healthData))?.token || null;
}

// For a hub reached through an SSH port-forward: a saved token for that host and port, or the remote
// computer's own answer to `teharness auth token` over the same verified SSH route (then saved, 0600).
async function tunnelOperatorToken(tunnelUrl, sshHost, remotePort) {
  const health = await probeUrlHealth(tunnelUrl, 1500);
  const auth = health.data?.operatorAuth;
  if (!auth?.fingerprint) return null;
  const key = `ssh:${sshHost}:${remotePort}`;
  const known = await operatorTokenFor(tunnelUrl, health.data, [key]);
  if (known) return known;
  try {
    const token = await fetchRemoteOperatorToken({ sshHost, remotePort });
    if (tokenFingerprint(token) !== auth.fingerprint || !(await verifyHubHoldsToken(tunnelUrl, token))) {
      throw Object.assign(new Error('The token read over SSH belongs to a different hub than the one on the tunnel.'),
        { code: 'REMOTE_OPERATOR_TOKEN_MISMATCH' });
    }
    saveHubCredential(resolveHarnessStateDir(), key, token);
    return token;
  } catch (err) {
    if (auth.mode === 'required') throw err;
    console.error(`[teharness] ${err.message} Continuing without it while that hub is in its sign-in transition.`);
    return null;
  }
}

// A one-time address that signs a browser in, or the plain address when there is no token to ask with.
async function signedInUrl(url, token) {
  if (!token) return url;
  try {
    const base = hubBaseUrl(url);
    const res = await fetch(`${base}/api/operator/login-code`, { method: 'POST', headers: bearer(token), signal: AbortSignal.timeout(5000) });
    const data = await res.json().catch(() => ({}));
    if (res.ok && typeof data.url === 'string' && new URL(data.url).origin === new URL(base).origin) return data.url;
  } catch { /* fall back to the plain address; the page explains how to sign in */ }
  return url;
}

async function launchTuiProcess(url, extraArgs = [], { operatorToken = null, credentialKey = null, computerHost = null } = {}) {
  const hotReload = extraArgs.includes('--hot-reload');
  // The hub token goes to this terminal only (never into this process's environment, which may host a hub
  // whose agents inherit it). The terminal reads it once and removes it from its own environment.
  // credentialKey (not secret) names the saved credential for a hub behind an SSH tunnel, so the terminal can
  // look the token up again if the hub refuses the one it was given.
  const childEnv = {
    ...process.env,
    ...(operatorToken ? { [OPERATOR_TOKEN_ENV]: operatorToken } : {}),
    ...(credentialKey ? { TEHARNESS_HUB_CREDENTIAL_KEY: credentialKey } : {}),
    ...(computerHost ? { TEHARNESS_COMPUTER_HOST: computerHost } : {}),
  };
  let session = null;
  let exiting = false;
  // TEHARNESS_TUI_FOLLOW names a release link (for example an install's `current`). With --hot-reload each
  // launch resolves it again, so a TUI that exits for a newly installed release restarts into that release.
  const follow = hotReload ? (process.env.TEHARNESS_TUI_FOLLOW || '') : '';
  const tuiScript = () => {
    if (!follow) return TUI_SCRIPT;
    try {
      const script = path.join(fs.realpathSync(follow), 'tui', 'teharness-tui.mjs');
      if (fs.statSync(script).isFile()) return script;
    } catch { /* the link is missing or mid-switch: keep this build */ }
    return TUI_SCRIPT;
  };
  const launch = () => new Promise((resolve) => {
    const script = tuiScript();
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
  }
  console.log('────────────────────────────────────────────────────────');
  process.exitCode = nodeOk ? 0 : 1;
}

async function showWindow(url, operatorToken = null) {
  try {
    const choice = await openAppWindow(await signedInUrl(url, operatorToken));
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

  let instance, bound;
  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExitTimer = setTimeout(() => {
      console.error('[teharness] Graceful shutdown timed out; forcing exit.');
      process.exit(1);
    }, 8_000);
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
    const detail = err instanceof Error ? (err.stack || err.message) : String(err);
    console.error(`[teharness] Fatal uncaught exception: ${scrubSecrets(detail)}`);
    if (shuttingDown) {
      process.exit(1);
      return;
    }
    shuttingDown = true;
    const fatalTimer = setTimeout(() => process.exit(1), 5_000);
    Promise.resolve(instance?.close?.()).catch(() => {}).finally(() => {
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
    if (!withTui) {
      console.log(`TEHarness running:`);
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
    process.exit(code);
  }
}

// `teharness app`: the hub in its own desktop window. With no hub answering at the address it starts one in the
// background (same options, log in the state folder) and waits for it; with --url it only opens the window.
async function runApp(flags) {
  const host = flags.host || process.env.TEHARNESS_HOST || '127.0.0.1';
  const port = Number.isFinite(flags.port) ? flags.port : Number(process.env.TEHARNESS_PORT || 45280);
  const address = flags.url || formatHubUrl(host, port);
  let targetUrl = normalizeAppUrl(address);
  if (!targetUrl) {
    console.error(`[teharness] Not an http(s) address: ${address}`);
    process.exit(2);
  }
  let health = await probeUrlHealth(targetUrl, 800);
  if (!health.reachable && (flags.url || health.httpStatus)) {
    const hint = health.httpStatus
      ? 'Use the URL printed by your hub, or start on a free port with `teharness app --port 0`.'
      : 'Start the hub with `teharness serve`, or leave out --url to start one.';
    console.error(`[teharness] ${healthFailure(targetUrl, health)} ${hint}`);
    process.exit(1);
  }
  if (!health.reachable) {
    const args = [path.join(ROOT_DIR, 'bin', 'teharness.mjs'), 'serve', '--port', String(port), '--host', host];
    if (flags.live) args.push('--live');
    if (flags.preview) args.push('--preview');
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
      if (startup?.listening) targetUrl = normalizeAppUrl(startup.listening);
      health = await probeUrlHealth(targetUrl, 1500);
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
    if (!health.reachable) {
      if (startup?.listenError === 'EADDRINUSE') {
        console.error(`[teharness] Port ${port} on ${host} is already in use. Start on a free port with \`teharness app --port 0\`.`);
      } else if (startup?.listenError === 'STATE_DIRECTORY_IN_USE') {
        console.error(`[teharness] ${startup.message}`);
      } else {
        console.error(`[teharness] The hub did not start at ${targetUrl}. Its log: ${logPath}`);
      }
      process.exit(1);
    }
    if (startup?.listening) console.log(`  Started the TEHarness hub at ${targetUrl} (log: ${logPath})`);
  }
  const choice = await showWindow(targetUrl, await operatorTokenFor(hubBaseUrl(targetUrl), health.data));
  if (!choice) { process.exitCode = 2; return; }
  console.log(`  Opened TEHarness at ${targetUrl} in ${choice.label}.`);
}

function resolveExplicitRemoteSpec(flags) {
  if (flags.local) return null;
  if (flags.ssh) {
    return {
      transport: 'ssh',
      sshHost: flags.ssh,
      remotePort: validatePortNumber(flags.remotePort ?? process.env.TEHARNESS_REMOTE_PORT, 45280),
      localPort: Number.isFinite(flags.port) && flags.port > 0 ? flags.port : 0,
      explicit: true,
    };
  }
  if (flags.connect) {
    return {
      transport: 'connect',
      peer: flags.peer || null,
      explicit: true,
    };
  }
  if (!flags.url && !flags.preview && process.env.TEHARNESS_REMOTE_SSH) {
    return {
      transport: 'ssh',
      sshHost: process.env.TEHARNESS_REMOTE_SSH,
      remotePort: validatePortNumber(flags.remotePort ?? process.env.TEHARNESS_REMOTE_PORT, 45280),
      localPort: Number.isFinite(flags.port) && flags.port > 0 ? flags.port : 0,
      explicit: true,
    };
  }
  if (!flags.url && !flags.preview && process.env.TEHARNESS_REMOTE_URL) {
    return {
      transport: 'url',
      url: process.env.TEHARNESS_REMOTE_URL,
      explicit: true,
    };
  }
  return null;
}

async function openRemoteHubTransport(spec, { saveRemote = false, waitPeerMs = 15000 } = {}) {
  const stateDir = resolveHarnessStateDir();
  if (spec.transport === 'ssh') {
    const tunnel = await openSshHubTunnel({
      sshHost: spec.sshHost,
      remotePort: spec.remotePort || 45280,
      localPort: spec.localPort || 0,
      probeHealth: probeUrlHealth,
    });
    if (saveRemote) {
      writeRemoteHubConfig(stateDir, {
        transport: 'ssh',
        sshHost: tunnel.sshHost,
        remotePort: tunnel.remotePort,
        localPort: spec.localPort || 0,
      });
    }
    let operatorToken;
    try {
      operatorToken = await tunnelOperatorToken(tunnel.url, tunnel.sshHost, tunnel.remotePort);
    } catch (err) {
      await tunnel.stop();
      throw err;
    }
    return { url: tunnel.url, close: tunnel.stop, operatorToken, credentialKey: `ssh:${tunnel.sshHost}:${tunnel.remotePort}`, computerHost: tunnel.sshHost };
  }
  if (spec.transport === 'url') {
    const normalized = normalizeAppUrl(spec.url);
    if (!normalized) throw new Error(`Not an http(s) URL: ${spec.url}`);
    const probe = await probeUrlHealth(normalized, 1500);
    if (!probe.reachable) throw new Error(healthFailure(normalized, probe));
    if (saveRemote) writeRemoteHubConfig(stateDir, { transport: 'url', url: hubBaseUrl(normalized) });
    return { url: hubBaseUrl(normalized), close: async () => {}, operatorToken: await operatorTokenFor(hubBaseUrl(normalized), probe.data) };
  }
  if (spec.transport === 'connect') {
    const { connectStateDir, readGrant } = await import('../server/lib/connect-pairing.mjs');
    const cStateDir = connectStateDir();
    const grant = readGrant({ stateDir: cStateDir });
    if (!grant) throw new Error('This computer is not paired with ToolsEnabled Connect yet. Run `teharness connect` first.');
    const { createConnectHost, createMachineBridge } = await import('../server/lib/connect-relay.mjs');
    const host = createConnectHost({
      stateDir: cStateDir,
      accountOrigin: spec.origin || grant.origin,
      relayUrl: spec.relayUrl || undefined,
      bridge: createMachineBridge({ allowWork: false, name: grant.name }),
    });
    await host.start();
    let proxy = null;
    try {
      proxy = await createConnectHubProxy({ host, peerSelector: spec.peer || null, waitPeerMs });
    } catch (err) {
      await host.stop().catch(() => {});
      throw err;
    }
    if (saveRemote) {
      writeRemoteHubConfig(stateDir, {
        transport: 'connect',
        peer: spec.peer || null,
        origin: spec.origin || grant.origin,
        relayUrl: spec.relayUrl || null,
      });
    }
    return {
      url: proxy.url,
      // The proxy's own secret: the remote hub's token stays on the remote computer.
      operatorToken: proxy.operatorToken,
      close: async () => {
        await proxy.close().catch(() => {});
        await host.stop().catch(() => {});
      },
    };
  }
  throw new Error(`Unsupported remote hub transport: ${spec.transport}`);
}

async function runTui(flags, passthrough) {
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

  function replyIn(messages) {
    if (replyId) return messages.find(row => row.id === replyId);
    const user = messages.findIndex(row => row.role === 'user' &&
      ((ticket && row.queueId === ticket) || (userId && row.id === userId)));
    const reply = user >= 0 ? messages[user + 1] : null;
    if (reply?.role === 'assistant') {
      replyId = reply.id;
      return reply;
    }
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
      // A user row and its reply can straddle a page boundary.
      reply = replyIn([...page.messages, rows[0]].filter(Boolean));
      rows = page.messages;
      start = page.start;
    }
    if (reply && !reply.streaming && !['queued', 'waiting-for-reset'].includes(reply.turnStatus)) return reply;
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
  const request = (url, options = {}) => fetch(url, { ...options, headers: { ...authHeaders, ...(options.headers || {}) }, signal });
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
    if (name === 'tevault' && workspaceArg === '--vault-dir') {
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
    } else if (extra.length) throw new Error('Usage: teharness connector <toolsengine|tevault|fleet|telogins|teci|knowledge|microvm|computer> [workspace]');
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
      process.exitCode = await runConnectCommand(process.argv.slice(3), { launchTui: launchTuiProcess, tunnelOperatorToken });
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
  const meta = readPackageMeta();
  const { command, flags, passthrough } = parseArgs(process.argv.slice(2));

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
  } else if (command === 'doctor') {
    await runDoctor(flags, meta);
  } else if (command === 'savings') {
    await runSavings(flags);
  } else if (command === 'run') {
    await runOneShot(flags, passthrough);
  } else if (command === 'tui') {
    await runTui(flags, passthrough);
  } else if (command === 'app') {
    await runApp(flags);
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
