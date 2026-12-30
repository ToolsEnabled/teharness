/**
 * `teharness connect` — connect this computer to your ToolsEnabled account in one command.
 *
 *   npx @toolsenabled/teharness connect     (or: teharness connect)
 *
 * 1. Shows a short code and opens <origin>/connect/?code=<code>; you approve it while signed in.
 * 2. Saves this computer's credential (same files as the ToolsEnabled Connect helper; never printed).
 * 3. Stays connected through the ToolsEnabled relay so your TEHarness hub can see and use this computer.
 *
 * Pass `--background` (or `teharness connect service install`) to keep this computer online as a
 * per-user background service even after closing the terminal or PowerShell window.
 * Nothing runs on this computer for the hub unless you explicitly opt in with `--allow-work --folder <dir>`.
 */
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONNECT_ORIGIN, connectStateDir, startClaim, waitForApproval, readGrant, deviceStatus, forgetLocalGrant,
  normalizeOrigin, privateWrite,
} from '../server/lib/connect-pairing.mjs';
import { relaySocketUrl } from '../server/lib/connect-hub.mjs';
import { allowBrowser, allowedBrowsers, browserAllowed } from '../server/lib/online-window.mjs';
import { bearer } from '../server/lib/operator-auth.mjs';
import { systemdQuote, windowsQuote } from '../server/lib/connect-net-client.mjs';
import { resolveHarnessStateDir } from '../server/lib/state-folder.mjs';
import {
  clearRemoteHubConfig, createConnectHubProxy, openSshHubTunnel, parseSshTarget,
  probeUrlHealth, readRemoteHubConfig, validatePortNumber, writeRemoteHubConfig,
} from '../server/lib/remote-tui.mjs';
import {
  readViewPasskeyConfig,
  writeViewPasskeyConfig,
} from '../server/lib/passkey-sharing.mjs';

const DEFAULT_CLI_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'teharness.mjs');
const CONNECT_SERVICE_BASE = 'teharness-connect';
const CONNECT_LAUNCHD_PREFIX = 'ai.toolsenabled.';
const CONNECT_WINDOWS_TASK_BASE = 'TEHarness Connect';
const CONNECT_SERVICE_CONFIG_FILE = 'connect-service.json';
const CONNECT_SERVICE_CONFIG_VERSION = 1;

const HELP = `teharness connect — connect this computer to your ToolsEnabled account or remote hub

Usage:
  teharness connect                       Pair (if needed) and stay connected for your hub
  teharness connect --browser on|off      Let your browsers ask for this computer, or close it to all of them
  teharness connect --background          Pair (if needed) and stay connected as a background service
  teharness connect service <command>     Manage the background Connect service: install | start | stop | status | uninstall
  teharness connect --tui                 Pair (if needed) and open the local TUI against your remote hub
  teharness connect --ssh <host>          Save a remote hub over an automatic SSH port-forward (local TUI, zero lag)
  teharness connect --pair-only           Pair and exit
  teharness connect --status              Show whether this computer is connected (never prints the credential)
  teharness connect --clear-remote        Clear a saved remote hub so \`teharness\` starts locally
  teharness connect --disconnect          Forget this computer's Connect credential, background service, and saved remote hub
  teharness connect network <command>     Private device network: join | status | leave (see connect network --help)

Options:
  --name <name>          Name shown for this computer (default: its hostname)
  --background           Install and start a per-user background service so closing this terminal stays online
  --allow-work           Let your hub run commands on this computer (needs --folder; persisted for background service)
  --no-allow-work        Turn off saved hub work execution (probe only)
  --folder <dir>         The only folder hub commands may run in
  --share-passkey        Share this view computer's hardware FIDO2 passkey with your hub
  --no-share-passkey     Turn off hardware passkey sharing from this computer
  --passkey-targets <l>  Comma-separated target computer IDs/names allowed to use the passkey (default: all)
  --tui                  Open the Terminal UI locally against the connected remote hub
  --save-remote          Save this Connect hub as the default remote hub for \`teharness\` / \`teharness tui\`
  --clear-remote         Clear a saved remote hub without forgetting this computer's Connect pairing
  --peer <name>          Select which connected remote hub to open with --tui
  --ssh <host>           Save an SSH host whose hub local TUI/app will tunnel to automatically (never remote PTY)
  --remote-port <port>   Remote hub port for --ssh (default: 45280)
  --local-port <port>    Optional preferred local loopback port for --ssh tunnel reuse
  --browser <on|off>     Let browsers ask for this computer, or close it to all of them
  --forget-browser <id>  Take the permission of one browser back (its id: teharness connect --status)
  --no-open              Do not open the browser; just print the link and code
  --origin <https-url>   Account service (default: ${DEFAULT_CONNECT_ORIGIN}, or TEHARNESS_CONNECT_ORIGIN)
  --relay <wss-url>      Relay (default: <origin>/v1/rendezvous) — for a self-hosted relay
  --json                 Machine-readable output for --status / service commands
`;

const SERVICE_HELP = `teharness connect service — manage the per-user background Connect service

Usage:
  teharness connect service install [--allow-work --folder <dir>]  Pair (if needed), install, and start
  teharness connect service start   [--allow-work --folder <dir>]  Start (or install) the background service
  teharness connect service stop                                   Stop the background service
  teharness connect service status  [--json]                       Show background service and saved work status
  teharness connect service uninstall                              Stop and remove the background service

Options:
  --allow-work           Let your hub run commands on this computer (needs --folder; persisted)
  --no-allow-work        Disable saved hub work execution (probe only)
  --folder <dir>         The only folder hub commands may run in
  --name <name>          Name shown for this computer during initial pairing (default: its hostname)
  --no-open              Do not open the browser during initial pairing
  --origin <https-url>   Account service (default: ${DEFAULT_CONNECT_ORIGIN}, or TEHARNESS_CONNECT_ORIGIN)
  --relay <wss-url>      Relay (default: <origin>/v1/rendezvous) — for a self-hosted relay
  --json                 Machine-readable JSON output
`;

const WORK_TIP_FOREGROUND = '  Tip: work execution is off (probe only) and closing this window disconnects. For persistent work access: teharness connect --background --allow-work --folder <dir>';
const WORK_TIP_BACKGROUND = '  Tip: work execution is off (probe only). To let your hub run commands in a folder, run: teharness connect --background --allow-work --folder <dir>';

function parse(argv) {
  const out = { open: true };
  const value = flag => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value.`);
    argv.splice(i, 2);
    return v;
  };
  out.name = value('--name');
  out.folder = value('--folder');
  out.origin = value('--origin');
  out.relay = value('--relay');
  out.peer = value('--peer');
  out.ssh = value('--ssh');
  out.remotePort = value('--remote-port');
  out.localPort = value('--local-port');
  out.passkeyTargets = value('--passkey-targets');
  out.stateDir = value('--state-dir');
  out.browser = value('--browser');
  out.forgetBrowser = value('--forget-browser');
  if (out.browser && !['on', 'off'].includes(out.browser)) throw new Error('--browser takes on or off.');
  for (const token of argv) {
    if (token === '--help' || token === '-h') out.help = true;
    else if (token === '--pair-only') out.pairOnly = true;
    else if (token === '--status') out.status = true;
    else if (token === '--disconnect') out.disconnect = true;
    else if (token === '--background' || token === '--daemon') out.background = true;
    else if (token === '--service-run') out.serviceRun = true;
    else if (token === '--allow-work') out.allowWork = true;
    else if (token === '--no-allow-work') out.allowWork = false;
    else if (token === '--share-passkey') out.sharePasskey = true;
    else if (token === '--no-share-passkey') out.sharePasskey = false;
    else if (token === '--tui') out.tui = true;
    else if (token === '--save-remote') out.saveRemote = true;
    else if (token === '--clear-remote') out.clearRemote = true;
    else if (token === '--no-open') out.open = false;
    else if (token === '--json') out.json = true;
    else throw new Error(`Unknown option ${token}. Run \`teharness connect --help\`.`);
  }
  return out;
}

function parseServiceArgs(argv) {
  const out = { action: null, open: true };
  const rest = [...argv];
  const value = flag => {
    const i = rest.indexOf(flag);
    if (i === -1) return undefined;
    const v = rest[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value.`);
    rest.splice(i, 2);
    return v;
  };
  out.name = value('--name');
  out.folder = value('--folder');
  out.origin = value('--origin');
  out.relay = value('--relay');
  out.stateDir = value('--state-dir');
  for (const token of rest) {
    if (token === '--help' || token === '-h') out.help = true;
    else if (token === '--allow-work') out.allowWork = true;
    else if (token === '--no-allow-work') out.allowWork = false;
    else if (token === '--no-open') out.open = false;
    else if (token === '--json') out.json = true;
    else if (!token.startsWith('-') && !out.action) out.action = token;
    else throw new Error(`Unknown option ${token}. Run \`teharness connect service --help\`.`);
  }
  return out;
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* the link is printed */ }
}

const IGNORED_PIPE_CODES = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ECONNRESET',
]);

export function guardBrokenPipeStream(stream) {
  if (!stream || typeof stream.on !== 'function' || stream.__teharnessPipeGuarded) return;
  Object.defineProperty(stream, '__teharnessPipeGuarded', { value: true, enumerable: false, configurable: true });
  const onStreamError = (err) => {
    if (IGNORED_PIPE_CODES.has(err?.code)) return;
    const listeners = typeof stream.listeners === 'function' ? stream.listeners('error') : [];
    const hasExternal = listeners.some((fn) => !fn?.__teharnessPipeGuard);
    const guards = listeners.filter((fn) => fn?.__teharnessPipeGuard);
    if (!hasExternal && (guards.length === 0 || guards[guards.length - 1] === onStreamError)) {
      throw err;
    }
  };
  onStreamError.__teharnessPipeGuard = true;
  stream.on('error', onStreamError);
}

function safeStreamWrite(stream, text) {
  if (!stream || stream.destroyed || stream.writableEnded || stream.writable === false) return false;
  try {
    stream.write(text);
    return true;
  } catch (err) {
    if (IGNORED_PIPE_CODES.has(err?.code)) return false;
    throw err;
  }
}

// ------------------------------------------------------------------------------------------------
// Persisted Connect service configuration & cross-platform per-user background service
// (follows the same per-user systemd / LaunchAgent / Windows Scheduled Task model as
//  server/lib/connect-net-client.mjs, reusing its quoting helpers cleanly)
// ------------------------------------------------------------------------------------------------

const sha256Text = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const xmlEscape = s => String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

function defaultConnectStateDirFor(env, platform) {
  const clean = { ...env, TEHARNESS_CONNECT_STATE_DIR: '', TESI_CONNECT_STATE_DIR: '' };
  return path.resolve(connectStateDir(clean, platform));
}

export function validateWorkFolder(folder) {
  if (typeof folder !== 'string' || !folder.trim()) {
    throw Object.assign(
      new Error('--allow-work needs --folder <dir>: the only folder your hub may run commands in.'),
      { code: 'CONNECT_FOLDER_REQUIRED' },
    );
  }
  const resolved = path.resolve(folder);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') throw err;
    throw Object.assign(
      new Error(`Work folder "${folder}" could not be accessed: ${err.message}`),
      { code: 'CONNECT_FOLDER_REQUIRED' },
    );
  }
  if (!fs.statSync(real).isDirectory()) {
    throw Object.assign(
      new Error(`The work folder "${folder}" must be a directory.`),
      { code: 'CONNECT_FOLDER_REQUIRED' },
    );
  }
  return real;
}

export function connectServiceConfigPath(stateDir) {
  return path.join(path.resolve(stateDir), CONNECT_SERVICE_CONFIG_FILE);
}

export function readConnectServiceConfig(stateDir) {
  const file = connectServiceConfigPath(stateDir);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const folder = typeof parsed.folder === 'string' && parsed.folder.trim() ? parsed.folder.trim() : null;
  const allowWork = parsed.allowWork === true && Boolean(folder);
  const origin = typeof parsed.origin === 'string' && parsed.origin.trim() ? parsed.origin.trim() : null;
  const relayUrl = typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim() ? parsed.relayUrl.trim() : null;
  return {
    version: CONNECT_SERVICE_CONFIG_VERSION,
    allowWork,
    folder: allowWork ? folder : null,
    origin,
    relayUrl,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
  };
}

export function writeConnectServiceConfig(stateDir, cfg = {}) {
  const allowWork = cfg.allowWork === true;
  const folder = allowWork ? validateWorkFolder(cfg.folder) : null;
  const origin = typeof cfg.origin === 'string' && cfg.origin.trim() ? normalizeOrigin(cfg.origin) : null;
  const relayUrl = typeof cfg.relayUrl === 'string' && cfg.relayUrl.trim() ? cfg.relayUrl.trim() : null;
  const normalized = {
    version: CONNECT_SERVICE_CONFIG_VERSION,
    allowWork,
    folder,
    ...(origin ? { origin } : {}),
    ...(relayUrl ? { relayUrl } : {}),
    updatedAt: new Date().toISOString(),
  };
  const file = connectServiceConfigPath(stateDir);
  privateWrite(file, JSON.stringify(normalized, null, 2) + '\n');
  return { file, config: normalized };
}

export function clearConnectServiceConfig(stateDir) {
  const file = connectServiceConfigPath(stateDir);
  try { fs.unlinkSync(file); return true; } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

/** Where per-user background Connect service artifacts live. Pure: creates nothing. */
export function connectServiceLayout({
  stateDir = connectStateDir(),
  env = process.env,
  platform = process.platform,
  nodeBin = process.execPath,
  cliScript = DEFAULT_CLI_SCRIPT,
} = {}) {
  const resolvedState = path.resolve(stateDir);
  const root = path.join(resolvedState, 'service');
  const custom = resolvedState !== defaultConnectStateDirFor(env, platform);
  const serviceId = custom ? `${CONNECT_SERVICE_BASE}-${sha256Text(resolvedState).slice(0, 10)}` : CONNECT_SERVICE_BASE;
  return {
    platform,
    stateDir: resolvedState,
    custom,
    root,
    serviceId,
    nodeBin,
    cliScript,
    configFile: path.join(resolvedState, CONNECT_SERVICE_CONFIG_FILE),
    unitFile: path.join(root, `${serviceId}.service`),
    logFile: path.join(root, 'daemon.log'),
    pidFile: path.join(root, 'daemon.pid'),
  };
}

export function connectServiceArgs(layout) {
  const args = [layout.cliScript, 'connect', '--service-run'];
  if (layout.custom) args.push('--state-dir', layout.stateDir);
  return args;
}

export function connectSystemdUnitText(layout) {
  const exec = [layout.nodeBin, ...connectServiceArgs(layout)].map(systemdQuote).join(' ');
  return `# Generated by TEHarness (teharness connect --background). Remove with: teharness connect service uninstall
[Unit]
Description=TEHarness Connect background service (this user only)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${exec}
Restart=always
RestartSec=5
NoNewPrivileges=yes
UMask=0077

[Install]
WantedBy=default.target
`;
}

export function connectLaunchdLabel(layout) {
  return CONNECT_LAUNCHD_PREFIX + layout.serviceId;
}

export function connectLaunchdPlistPath(layout, env = process.env) {
  const home = env?.HOME || os.homedir();
  return path.join(home, 'Library', 'LaunchAgents', `${connectLaunchdLabel(layout)}.plist`);
}

export function connectLaunchdPlistText(layout, { env = process.env } = {}) {
  const items = [layout.nodeBin, ...connectServiceArgs(layout)]
    .map(a => `    <string>${xmlEscape(a)}</string>`)
    .join('\n');
  const envBlock = typeof env?.PATH === 'string' && env.PATH.trim()
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>${xmlEscape(env.PATH)}</string>\n  </dict>\n`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Generated by TEHarness (teharness connect --background). Remove with: teharness connect service uninstall -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(connectLaunchdLabel(layout))}</string>
  <key>ProgramArguments</key>
  <array>
${items}
  </array>
${envBlock}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(layout.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(layout.logFile)}</string>
</dict>
</plist>
`;
}

export function connectWindowsTaskName(layout) {
  return layout.serviceId === CONNECT_SERVICE_BASE
    ? CONNECT_WINDOWS_TASK_BASE
    : `${CONNECT_WINDOWS_TASK_BASE} ${layout.serviceId.slice(CONNECT_SERVICE_BASE.length + 1)}`;
}

/**
 * PowerShell for the per-user Scheduled Task. Values arrive strictly in environment variables
 * (TEHC_TASK, TEHC_EXE, TEHC_ARGS, TEHC_DIR) — never interpolated into the script.
 * Never kills unrelated node.exe processes on stop/remove.
 */
export function connectWindowsTaskScript(action) {
  const body = action === 'install' ? `
  $u = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $a = New-ScheduledTaskAction -Execute $env:TEHC_EXE -Argument $env:TEHC_ARGS -WorkingDirectory $env:TEHC_DIR
  $t = New-ScheduledTaskTrigger -AtLogOn -User $u
  $p = New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited
  $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Hidden -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $env:TEHC_TASK -Action $a -Trigger $t -Principal $p -Settings $s -Description 'TEHarness Connect background service (this user only)' -Force | Out-Null
  Stop-ScheduledTask -TaskName $env:TEHC_TASK -ErrorAction SilentlyContinue
  Start-ScheduledTask -TaskName $env:TEHC_TASK` : action === 'start' ? `
  $task = Get-ScheduledTask -TaskName $env:TEHC_TASK -ErrorAction SilentlyContinue
  if (-not $task) { throw "Task $env:TEHC_TASK is not installed." }
  Start-ScheduledTask -TaskName $env:TEHC_TASK` : action === 'stop' ? `
  $task = Get-ScheduledTask -TaskName $env:TEHC_TASK -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $env:TEHC_TASK -ErrorAction SilentlyContinue
  }` : action === 'remove' ? `
  $task = Get-ScheduledTask -TaskName $env:TEHC_TASK -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $env:TEHC_TASK -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $env:TEHC_TASK -Confirm:$false
  }` : `
  $task = Get-ScheduledTask -TaskName $env:TEHC_TASK -ErrorAction SilentlyContinue
  if (-not $task) { Write-Output 'absent'; exit 0 }
  Write-Output ([string]$task.State)`;
  return `$ErrorActionPreference = 'Stop'\ntry {${body}\n  exit 0\n} catch {\n  [Console]::Error.WriteLine($_.Exception.Message)\n  exit 1\n}\n`;
}

const defaultRunCmd = (cmd, args, opts = {}) => spawnSync(cmd, args, {
  encoding: 'utf8',
  timeout: 30_000,
  windowsHide: true,
  ...opts,
});

function runPowershell(script, extraEnv, { runCmd = defaultRunCmd, env = process.env } = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return runCmd(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { env: { ...env, ...extraEnv }, timeout: 60_000 },
  );
}

function hasSystemdUser(runCmd = defaultRunCmd) {
  const r = runCmd('systemctl', ['--user', 'show-environment'], { timeout: 10_000 });
  return r && r.status === 0;
}

function connectLingerNote(runCmd = defaultRunCmd) {
  let user;
  try { user = os.userInfo().username; } catch { return null; }
  const r = runCmd('loginctl', ['show-user', user, '--property=Linger', '--value'], { timeout: 10_000 });
  if (!r || r.status !== 0 || String(r.stdout || '').trim() === 'yes') return null;
  const enable = runCmd('loginctl', ['enable-linger', user], { timeout: 15_000 });
  if (enable && enable.status === 0) return 'Turned on lingering for your user so Connect stays online after you sign out.';
  return 'Connect starts when you sign in. To keep it online after you sign out, run `loginctl enable-linger`.';
}

function pidAlive(pid) {
  try { process.kill(pid, 0); } catch (err) { return err?.code === 'EPERM'; }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1 && stat.slice(rparen + 2, rparen + 3) === 'Z') return false;
    } catch {
      return false;
    }
  }
  return true;
}

function pidIsOurConnectDaemon(pid, layout) {
  if (!Number.isSafeInteger(pid) || pid < 2 || !pidAlive(pid)) return false;
  if (process.platform !== 'linux') return true;
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const tokens = cmdline.split('\0').filter(Boolean);
    if (!tokens.includes('--service-run')) return false;
    if (layout.custom && !tokens.includes(layout.stateDir)) return false;
    return true;
  } catch {
    return false;
  }
}

export function connectServiceKind(layout, { runCmd = defaultRunCmd } = {}) {
  if (layout.platform === 'darwin') return 'launchd';
  if (layout.platform === 'win32') return 'task';
  return hasSystemdUser(runCmd) ? 'systemd' : 'process';
}

export function connectServiceState(layout, { env = process.env, runCmd = defaultRunCmd } = {}) {
  const kind = connectServiceKind(layout, { runCmd });
  if (kind === 'systemd') {
    const name = `${layout.serviceId}.service`;
    const r = runCmd('systemctl', ['--user', 'show', '-p', 'LoadState,ActiveState,UnitFileState', '--value', name]);
    const [load, active, file] = String(r?.stdout || '').trim().split(/\r?\n/);
    return {
      kind,
      name,
      installed: load === 'loaded',
      active: active === 'active',
      enabled: file === 'enabled' || file === 'linked',
      logFile: layout.logFile,
      configFile: layout.configFile,
    };
  }
  if (kind === 'launchd') {
    const label = connectLaunchdLabel(layout);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const active = [`gui/${uid}`, `user/${uid}`].some(d => runCmd('launchctl', ['print', `${d}/${label}`])?.status === 0);
    return {
      kind,
      name: label,
      installed: fs.existsSync(connectLaunchdPlistPath(layout, env)),
      active,
      enabled: active,
      logFile: layout.logFile,
      configFile: layout.configFile,
    };
  }
  if (kind === 'task') {
    const name = connectWindowsTaskName(layout);
    const r = runPowershell(connectWindowsTaskScript('query'), { TEHC_TASK: name }, { runCmd, env });
    const state = r && r.status === 0 ? String(r.stdout || '').trim() : 'unknown';
    return {
      kind,
      name,
      installed: state !== 'absent' && state !== 'unknown',
      active: state === 'Running',
      enabled: state !== 'absent' && state !== 'Disabled' && state !== 'unknown',
      logFile: layout.logFile,
      configFile: layout.configFile,
    };
  }
  let pid = null;
  try { pid = JSON.parse(fs.readFileSync(layout.pidFile, 'utf8')).pid; } catch { /* pid file absent or unreadable */ }
  const active = pidIsOurConnectDaemon(pid, layout);
  return {
    kind,
    name: pid ? `pid ${pid}` : null,
    installed: active,
    active,
    enabled: false,
    logFile: layout.logFile,
    configFile: layout.configFile,
  };
}

export function installConnectService(layout, { env = process.env, runCmd = defaultRunCmd, spawnImpl = spawn } = {}) {
  fs.mkdirSync(layout.root, { recursive: true, mode: 0o700 });
  if (layout.platform !== 'win32') {
    try { fs.chmodSync(layout.root, 0o700); } catch { /* best-effort owner-only permissions */ }
  }
  const kind = connectServiceKind(layout, { runCmd });
  if (kind === 'systemd') {
    const name = `${layout.serviceId}.service`;
    privateWrite(layout.unitFile, connectSystemdUnitText(layout));
    const fragment = String(runCmd('systemctl', ['--user', 'show', '-p', 'FragmentPath', '--value', name])?.stdout || '').trim();
    const linkStep = fragment === layout.unitFile ? ['daemon-reload'] : ['link', layout.unitFile];
    for (const step of [linkStep, ['enable', name], ['restart', name]]) {
      const r = runCmd('systemctl', ['--user', ...step]);
      if (!r || r.status !== 0) {
        const detail = String(r?.stderr || '').trim().split(/\r?\n/).pop() || 'unknown error';
        throw Object.assign(new Error(`Could not start the Connect service (systemctl --user ${step[0]}): ${detail}`), { code: 'CONNECT_SERVICE_FAILED' });
      }
    }
    return { kind, name, note: connectLingerNote(runCmd) };
  }
  if (kind === 'launchd') {
    const label = connectLaunchdLabel(layout);
    const plist = connectLaunchdPlistPath(layout, env);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    privateWrite(plist, connectLaunchdPlistText(layout, { env }));
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    for (const domain of [`gui/${uid}`, `user/${uid}`]) runCmd('launchctl', ['bootout', `${domain}/${label}`]);
    let domain = null;
    let last = null;
    for (const candidate of [`gui/${uid}`, `user/${uid}`]) {
      for (let attempt = 0; attempt < 3 && !domain; attempt += 1) {
        last = runCmd('launchctl', ['bootstrap', candidate, plist]);
        if (last && last.status === 0) domain = candidate;
        else if (attempt < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
      if (domain) break;
    }
    if (!domain) {
      throw Object.assign(
        new Error(`Could not start the Connect service (launchctl bootstrap): ${String(last?.stderr || '').trim() || 'unknown error'}`),
        { code: 'CONNECT_SERVICE_FAILED' },
      );
    }
    runCmd('launchctl', ['enable', `${domain}/${label}`]);
    runCmd('launchctl', ['kickstart', '-k', `${domain}/${label}`]);
    return { kind, name: label, note: null };
  }
  if (kind === 'task') {
    const name = connectWindowsTaskName(layout);
    const r = runPowershell(connectWindowsTaskScript('install'), {
      TEHC_TASK: name,
      TEHC_EXE: layout.nodeBin,
      TEHC_DIR: layout.root,
      TEHC_ARGS: connectServiceArgs(layout).map(windowsQuote).join(' '),
    }, { runCmd, env });
    if (!r || r.status !== 0) {
      const detail = String(r?.stderr || '').trim().split(/\r?\n/).pop() || 'unknown error';
      throw Object.assign(new Error(`Could not start the Connect service (Task Scheduler): ${detail}`), { code: 'CONNECT_SERVICE_FAILED' });
    }
    return { kind, name, note: null };
  }
  // Fallback when no user service manager is available (containers, minimal WSL, etc.)
  stopConnectService(layout, { env, runCmd });
  const out = fs.openSync(layout.logFile, 'a', 0o600);
  let child;
  try {
    child = spawnImpl(layout.nodeBin, connectServiceArgs(layout), {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', out, out],
      env,
      cwd: layout.root,
    });
  } finally {
    fs.closeSync(out);
  }
  child.unref?.();
  privateWrite(layout.pidFile, JSON.stringify({
    pid: child.pid,
    startedAtMs: Date.now(),
    stateDir: layout.stateDir,
    serviceId: layout.serviceId,
  }) + '\n');
  return {
    kind,
    name: `pid ${child.pid}`,
    pid: child.pid,
    note: 'No user service manager was found, so Connect runs in the background until this computer restarts. Run `teharness connect --background` again after a restart.',
  };
}

export function startConnectService(layout, { env = process.env, runCmd = defaultRunCmd, spawnImpl = spawn, restart = false } = {}) {
  const current = connectServiceState(layout, { env, runCmd });
  if (!current.installed) {
    return installConnectService(layout, { env, runCmd, spawnImpl });
  }
  if (current.kind === 'systemd') {
    const name = `${layout.serviceId}.service`;
    const r = runCmd('systemctl', ['--user', restart ? 'restart' : 'start', name]);
    if (!r || r.status !== 0) {
      const detail = String(r?.stderr || '').trim().split(/\r?\n/).pop() || 'unknown error';
      throw Object.assign(new Error(`Could not start the Connect service (systemctl --user): ${detail}`), { code: 'CONNECT_SERVICE_FAILED' });
    }
    return { kind: 'systemd', name, note: null };
  }
  if (current.kind === 'launchd') {
    const label = connectLaunchdLabel(layout);
    const plist = connectLaunchdPlistPath(layout, env);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    if (restart || !current.active) {
      let domain = null;
      for (const candidate of [`gui/${uid}`, `user/${uid}`]) {
        if (runCmd('launchctl', ['print', `${candidate}/${label}`])?.status === 0) {
          domain = candidate;
          break;
        }
      }
      if (!domain) {
        for (const candidate of [`gui/${uid}`, `user/${uid}`]) {
          if (runCmd('launchctl', ['bootstrap', candidate, plist])?.status === 0) {
            domain = candidate;
            break;
          }
        }
      }
      if (!domain) {
        throw Object.assign(new Error(`Could not start the Connect service (launchctl bootstrap ${label}).`), { code: 'CONNECT_SERVICE_FAILED' });
      }
      runCmd('launchctl', ['enable', `${domain}/${label}`]);
      runCmd('launchctl', ['kickstart', '-k', `${domain}/${label}`]);
    }
    return { kind: 'launchd', name: label, note: null };
  }
  if (current.kind === 'task') {
    if (restart) return installConnectService(layout, { env, runCmd, spawnImpl });
    const name = connectWindowsTaskName(layout);
    const r = runPowershell(connectWindowsTaskScript('start'), { TEHC_TASK: name }, { runCmd, env });
    if (!r || r.status !== 0) {
      const detail = String(r?.stderr || '').trim().split(/\r?\n/).pop() || 'unknown error';
      throw Object.assign(new Error(`Could not start the Connect service (Task Scheduler): ${detail}`), { code: 'CONNECT_SERVICE_FAILED' });
    }
    return { kind: 'task', name, note: null };
  }
  if (!restart && current.active) {
    return { kind: 'process', name: current.name, alreadyRunning: true, note: null };
  }
  return installConnectService(layout, { env, runCmd, spawnImpl });
}

export function stopConnectService(layout, { env = process.env, runCmd = defaultRunCmd } = {}) {
  const kind = connectServiceKind(layout, { runCmd });
  if (kind === 'systemd') {
    const name = `${layout.serviceId}.service`;
    const known = String(runCmd('systemctl', ['--user', 'show', '-p', 'LoadState', '--value', name])?.stdout || '').trim();
    if (known && known !== 'not-found') {
      runCmd('systemctl', ['--user', 'stop', name]);
    }
    return { kind, name };
  }
  if (kind === 'launchd') {
    const label = connectLaunchdLabel(layout);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    for (const domain of [`gui/${uid}`, `user/${uid}`]) runCmd('launchctl', ['bootout', `${domain}/${label}`]);
    return { kind, name: label };
  }
  if (kind === 'task') {
    const name = connectWindowsTaskName(layout);
    runPowershell(connectWindowsTaskScript('stop'), { TEHC_TASK: name }, { runCmd, env });
    return { kind, name };
  }
  let pid = null;
  try { pid = JSON.parse(fs.readFileSync(layout.pidFile, 'utf8')).pid; } catch { /* pid file absent or unreadable */ }
  if (pidIsOurConnectDaemon(pid, layout)) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* daemon already exited */ }
    const until = Date.now() + 5000;
    while (Date.now() < until && pidAlive(pid)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    if (pidAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  }
  try { fs.unlinkSync(layout.pidFile); } catch {}
  return { kind, name: pid ? `pid ${pid}` : null };
}

export function uninstallConnectService(layout, { env = process.env, runCmd = defaultRunCmd } = {}) {
  const kind = connectServiceKind(layout, { runCmd });
  if (kind === 'systemd') {
    const name = `${layout.serviceId}.service`;
    const known = String(runCmd('systemctl', ['--user', 'show', '-p', 'LoadState', '--value', name])?.stdout || '').trim();
    if (known && known !== 'not-found') {
      runCmd('systemctl', ['--user', 'disable', '--now', name]);
      runCmd('systemctl', ['--user', 'reset-failed', name]);
    }
    try { fs.unlinkSync(layout.unitFile); } catch {}
    return { kind, name };
  }
  if (kind === 'launchd') {
    const label = connectLaunchdLabel(layout);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    for (const domain of [`gui/${uid}`, `user/${uid}`]) runCmd('launchctl', ['bootout', `${domain}/${label}`]);
    try { fs.unlinkSync(connectLaunchdPlistPath(layout, env)); } catch {}
    return { kind, name: label };
  }
  if (kind === 'task') {
    const name = connectWindowsTaskName(layout);
    runPowershell(connectWindowsTaskScript('remove'), { TEHC_TASK: name }, { runCmd, env });
    return { kind, name };
  }
  return stopConnectService(layout, { env, runCmd });
}

function describeServiceKind(kind, name) {
  if (kind === 'systemd') return `systemd --user ${name}`;
  if (kind === 'launchd') return `LaunchAgent ${name}`;
  if (kind === 'task') return `scheduled task "${name}"`;
  return name ? `background process (${name})` : 'background service';
}

export function resolveConnectRemoteStateDir(connectDir, harnessStateDir, env = process.env) {
  const custom = (typeof env?.TEHARNESS_CONNECT_STATE_DIR === 'string' && env.TEHARNESS_CONNECT_STATE_DIR.trim())
    || (typeof env?.TESI_CONNECT_STATE_DIR === 'string' && env.TESI_CONNECT_STATE_DIR.trim());
  return custom ? connectDir : harnessStateDir;
}

export async function detectLocalHubHost({
  harnessStateDir,
  env = process.env,
  probeHealth = probeUrlHealth,
} = {}) {
  if (harnessStateDir) {
    for (const marker of ['harness-state.json', 'operator-token']) {
      try {
        if (fs.existsSync(path.join(harnessStateDir, marker))) {
          return { isHubHost: true, reason: `local hub state (${marker}) present` };
        }
      } catch { /* ignore */ }
    }
  }
  let localPort = 45280;
  try {
    localPort = validatePortNumber(env?.TEHARNESS_PORT || env?.PORT, 45280);
  } catch {
    localPort = 45280;
  }
  if (typeof probeHealth === 'function') {
    try {
      const res = await probeHealth(`http://127.0.0.1:${localPort}`, 400);
      if (res?.reachable || res?.ok) {
        return { isHubHost: true, reason: `local hub listening on 127.0.0.1:${localPort}` };
      }
    } catch { /* no local hub running */ }
  }
  return { isHubHost: false, reason: null };
}

function validateWorkFlags(opts) {
  if (opts.allowWork === true && !opts.folder) {
    throw Object.assign(
      new Error('--allow-work needs --folder <dir>: the only folder your hub may run commands in.'),
      { code: 'CONNECT_FOLDER_REQUIRED' },
    );
  }
  if (opts.folder && opts.allowWork !== true) {
    throw Object.assign(
      new Error('--folder requires --allow-work.'),
      { code: 'CONNECT_FOLDER_REQUIRED' },
    );
  }
  return opts.allowWork === true ? validateWorkFolder(opts.folder) : null;
}

function mergeAndPersistServiceConfig(stateDir, opts, { origin, relayUrl, explicitWorkFolder } = {}) {
  const existing = readConnectServiceConfig(stateDir);
  let allowWork;
  let folder;
  if (opts.allowWork === true) {
    allowWork = true;
    folder = explicitWorkFolder || validateWorkFolder(opts.folder);
  } else if (opts.allowWork === false) {
    allowWork = false;
    folder = null;
  } else if (existing?.allowWork && existing.folder) {
    allowWork = true;
    folder = validateWorkFolder(existing.folder);
  } else {
    allowWork = false;
    folder = null;
  }
  const effectiveOrigin = origin || existing?.origin || DEFAULT_CONNECT_ORIGIN;
  const effectiveRelay = relayUrl !== undefined ? relayUrl : (existing?.relayUrl || null);
  return writeConnectServiceConfig(stateDir, {
    allowWork,
    folder,
    origin: effectiveOrigin,
    relayUrl: effectiveRelay,
  }).config;
}

async function ensurePairedGrant({ stateDir, origin, opts, stdout, stderr }) {
  let grant = readGrant({ stateDir });
  if (grant && grant.origin !== origin) {
    safeStreamWrite(stderr, `This computer is connected to ${grant.origin}, not ${origin}. Run \`teharness connect --disconnect\` first to switch.\n`);
    return { grant: null, exitCode: 1 };
  }
  if (!grant) {
    const claim = await startClaim({ origin, stateDir, name: opts.name });
    const pretty = claim.code.replace(/^(.{4})(.{4})$/, '$1-$2');
    safeStreamWrite(stdout, `\n  Connect "${claim.deviceName}" to your ToolsEnabled account\n\n`
      + `  1. Open   ${claim.approveUrl}\n`
      + `  2. Sign in (or sign up) and check the code shows   ${pretty}\n`
      + `  3. Approve.  This code expires in ${Math.round((claim.expiresAtMs - Date.now()) / 60000)} minutes.\n\n`);
    if (opts.open) openBrowser(claim.approveUrl);
    safeStreamWrite(stdout, '  Waiting for approval…\n');
    const outcome = await waitForApproval(claim, { stateDir });
    if (outcome.state !== 'granted') {
      safeStreamWrite(stderr, outcome.state === 'declined' ? 'The connection was declined.\n' : 'The code expired. Run `teharness connect` again.\n');
      return { grant: null, exitCode: 1 };
    }
    grant = outcome.grant;
    safeStreamWrite(stdout, `  Connected "${grant.name}"${grant.account ? ` to ${grant.account}` : ''}.\n`);
  } else if (!opts.json) {
    safeStreamWrite(stdout, `"${grant.name}" is already connected${grant.account ? ` to ${grant.account}` : ''}.\n`);
  }
  return { grant, exitCode: 0 };
}

async function runConnectServiceCommand(argv, {
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  platform = process.platform,
  nodeBin = process.execPath,
  cliScript = DEFAULT_CLI_SCRIPT,
  runServiceCmd = defaultRunCmd,
  spawnServiceImpl = spawn,
} = {}) {
  // Step 1: Parse connect service subcommand and validate flags
  const opts = parseServiceArgs(argv);
  if (opts.help || !opts.action) {
    safeStreamWrite(stdout, SERVICE_HELP);
    return 0;
  }
  const action = opts.action;
  if (!['install', 'start', 'stop', 'status', 'uninstall'].includes(action)) {
    throw new Error(`Unknown service command "${action}". Run \`teharness connect service --help\`.`);
  }
  const stateDir = opts.stateDir ? path.resolve(opts.stateDir) : connectStateDir(env, platform);
  const layout = connectServiceLayout({ stateDir, env, platform, nodeBin, cliScript });

  if (action === 'status') {
    const service = connectServiceState(layout, { env, runCmd: runServiceCmd });
    const config = readConnectServiceConfig(stateDir);
    const grant = readGrant({ stateDir });
    const payload = {
      service,
      paired: Boolean(grant),
      deviceName: grant?.name || null,
      account: grant?.account || null,
      origin: grant?.origin || config?.origin || null,
      workConfig: {
        allowWork: Boolean(config?.allowWork && config?.folder),
        folder: config?.allowWork ? config.folder : null,
      },
    };
    if (opts.json) {
      safeStreamWrite(stdout, JSON.stringify(payload) + '\n');
    } else {
      const stateLabel = service.active ? 'running' : (service.installed ? 'stopped' : 'not installed');
      safeStreamWrite(stdout, `Connect background service: ${stateLabel}${service.name ? ` (${describeServiceKind(service.kind, service.name)})` : ''}\n`);
      if (grant) {
        safeStreamWrite(stdout, `Paired computer: ${grant.name}${grant.account ? ` (${grant.account})` : ''} via ${grant.origin}\n`);
      } else {
        safeStreamWrite(stdout, 'Paired computer: not paired. Run `teharness connect --background`.\n');
      }
      if (payload.workConfig.allowWork) {
        safeStreamWrite(stdout, `Work execution: allowed in ${payload.workConfig.folder}\n`);
      } else {
        safeStreamWrite(stdout, 'Work execution: off (probe only)\n');
        safeStreamWrite(stdout, WORK_TIP_BACKGROUND + '\n');
      }
      safeStreamWrite(stdout, `Log file: ${service.logFile}\n`);
    }
    return service.active ? 0 : 1;
  }

  if (action === 'stop') {
    const res = stopConnectService(layout, { env, runCmd: runServiceCmd });
    if (opts.json) safeStreamWrite(stdout, JSON.stringify({ stopped: true, service: res }) + '\n');
    else safeStreamWrite(stdout, `Stopped Connect background service (${describeServiceKind(res.kind, res.name)}).\n`);
    return 0;
  }

  if (action === 'uninstall') {
    const res = uninstallConnectService(layout, { env, runCmd: runServiceCmd });
    if (opts.json) safeStreamWrite(stdout, JSON.stringify({ uninstalled: true, service: res }) + '\n');
    else safeStreamWrite(stdout, `Uninstalled Connect background service (${describeServiceKind(res.kind, res.name)}).\n`);
    return 0;
  }

  // install | start
  const explicitWorkFolder = validateWorkFlags(opts);
  const existingCfg = readConnectServiceConfig(stateDir);
  const origin = normalizeOrigin(opts.origin || env?.TEHARNESS_CONNECT_ORIGIN || existingCfg?.origin || DEFAULT_CONNECT_ORIGIN);
  const explicitRelay = opts.relay ? relaySocketUrl(opts.relay) : undefined;
  let grant = readGrant({ stateDir });
  if (action === 'install') {
    const paired = await ensurePairedGrant({ stateDir, origin, opts, stdout, stderr });
    if (!paired.grant) return paired.exitCode;
    grant = paired.grant;
  } else {
    if (!grant) {
      safeStreamWrite(stderr, 'This computer is not paired yet. Run `teharness connect --background` or `teharness connect service install` first.\n');
      return 1;
    }
    if (grant.origin !== origin) {
      safeStreamWrite(stderr, `This computer is connected to ${grant.origin}, not ${origin}. Run \`teharness connect --disconnect\` first to switch.\n`);
      return 1;
    }
  }

  const configChanged = typeof opts.allowWork === 'boolean' || Boolean(opts.origin) || Boolean(opts.relay);
  const savedConfig = mergeAndPersistServiceConfig(stateDir, opts, {
    origin: grant.origin || origin,
    relayUrl: explicitRelay,
    explicitWorkFolder,
  });
  const service = action === 'install'
    ? installConnectService(layout, { env, runCmd: runServiceCmd, spawnImpl: spawnServiceImpl })
    : startConnectService(layout, { env, runCmd: runServiceCmd, spawnImpl: spawnServiceImpl, restart: configChanged });

  if (opts.json) {
    safeStreamWrite(stdout, JSON.stringify({
      ok: true,
      action,
      service,
      workConfig: { allowWork: savedConfig.allowWork, folder: savedConfig.folder },
      logFile: layout.logFile,
    }) + '\n');
  } else {
    const verb = action === 'install' ? 'Installed and started' : (service.alreadyRunning ? 'Already running' : 'Started');
    safeStreamWrite(stdout, `${verb} Connect background service (${describeServiceKind(service.kind, service.name)}).\n`);
    if (savedConfig.allowWork && savedConfig.folder) {
      safeStreamWrite(stdout, `  Work execution: allowed in ${savedConfig.folder} (persisted across restarts)\n`);
    } else {
      safeStreamWrite(stdout, '  Work execution: off (probe only)\n');
      safeStreamWrite(stdout, WORK_TIP_BACKGROUND + '\n');
    }
    if (service.note) safeStreamWrite(stdout, `  ${service.note}\n`);
    safeStreamWrite(stdout, `  Check status: teharness connect service status  |  Stop: teharness connect service stop\n`);
  }
  return 0;
}

/** The owner types what the browser shows. Every other browser stays out, also one that is signed in to the same account. */
async function askDigits(call, account, { stdin, stdout }) {
  const { createInterface } = await import('node:readline');
  const lines = createInterface({ input: stdin, output: stdout });
  let done = false;
  lines.once('close', () => { done = true; });
  const ask = (text) => new Promise((answer) => { if (done) return answer(''); lines.once('close', () => answer('')); lines.question(text, answer); });
  safeStreamWrite(stdout, `\n  That page, signed in as ${account}, shows 6 digits. Type them here, so that only your own browser gets in.\n`);
  for (;;) {
    const typed = (await ask('  Digits (Enter: later): ')).trim();
    if (!typed) { lines.close(); return null; }
    const reply = await call({ digits: typed });
    if (reply.ok) { lines.close(); return reply.browser; }
    safeStreamWrite(stdout, reply.asking?.length ? '  These are not the digits. Look at the browser again.\n' : '  No browser is waiting. Open the page, then type the digits it shows.\n');
  }
}

/** Tells the hub on this computer, starting one if none runs, and waits until the website can see this computer. */
async function openToBrowsers(localHub, stdin, stdout, stderr) {
  const hub = await localHub();
  if (!hub) return false;
  const call = async (body) => {
    const reply = await fetch(`${hub.url}/api/connect/browser`, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      headers: { ...bearer(hub.token), ...(body ? { 'content-type': 'application/json' } : {}) } });
    return { status: reply.status, ...(await reply.json().catch(() => ({}))) };
  };
  const before = await call();
  let now = await call({ allowed: true });
  if (!now.ok) {
    safeStreamWrite(stderr, `${now.status === 404 ? 'The TEHarness that is running here is older than this command. Close it, then run `teharness connect` again.' : now.message || 'TEHarness did not accept that.'}\n`);
    return false;
  }
  for (let tries = 0; tries < 60 && !now.online; tries += 1) {
    await new Promise((later) => setTimeout(later, 250));
    now = await call();
  }
  if (before.taken) {
    await new Promise((later) => setTimeout(later, 4000));
    if ((await call()).taken) {
      safeStreamWrite(stderr, 'Another program on this computer takes the connection each time, probably the older Connect helper. Stop that one, then run `teharness connect` again.\n');
      return false;
    }
  }
  safeStreamWrite(stdout, now.online ? `\n  Open it from any browser:   ${now.address}\n` : `\n  The website cannot be reached from here yet. TEHarness keeps trying. Then open ${now.address} in any browser.\n`);
  if (stdin.isTTY && stdout.isTTY && (!now.browsers?.length || now.asking?.length)) {
    const browser = await askDigits(call, now.account, { stdin, stdout });
    safeStreamWrite(stdout, browser ? `\n  ${browser} may use this computer from now on.\n` : '\n  No browser was allowed. When one asks, type its digits in TEHarness: /connect 123456\n');
  }
  safeStreamWrite(stdout, '  TEHarness now runs in the background for that. To stop it: teharness stop\n'
    + '  To allow no browser any more: teharness connect --browser off\n');
  return true;
}

export async function runConnectCommand(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, launchTui = null,
  tunnelOperatorToken = null, localHub = null, createConnectHostImpl = null, createMachineBridgeImpl = null,
  env = process.env, probeLocalHub = probeUrlHealth, platform = process.platform,
  nodeBin = process.execPath, cliScript = DEFAULT_CLI_SCRIPT,
  runServiceCmd = defaultRunCmd, spawnServiceImpl = spawn } = {}) {
  guardBrokenPipeStream(stdout);
  guardBrokenPipeStream(stderr);
  if (argv[0] === 'network') {
    const { runConnectNetworkCommand } = await import('./connect-network-command.mjs');
    return runConnectNetworkCommand(argv.slice(1), { stdout, stderr });
  }
  if (argv[0] === 'service') {
    return runConnectServiceCommand(argv.slice(1), {
      stdout, stderr, env, platform, nodeBin, cliScript, runServiceCmd, spawnServiceImpl,
    });
  }
  const opts = parse([...argv]);
  if (opts.help) { stdout.write(HELP); return 0; }
  const stateDir = opts.stateDir ? path.resolve(opts.stateDir) : connectStateDir(env, platform);
  const harnessStateDir = resolveHarnessStateDir();
  const remoteStateDir = resolveConnectRemoteStateDir(stateDir, harnessStateDir, env);
  const layout = connectServiceLayout({ stateDir, env, platform, nodeBin, cliScript });

  if (opts.background && opts.tui) {
    throw new Error('Cannot combine --background with --tui. Start the background service with `teharness connect --background`, then open the TUI with `teharness tui --connect`.');
  }
  if (opts.background && opts.pairOnly) {
    throw new Error('Cannot combine --background with --pair-only.');
  }
  if (opts.background && opts.ssh) {
    throw new Error('Cannot combine --background with --ssh.');
  }
  if (opts.serviceRun && (opts.background || opts.tui || opts.pairOnly || opts.ssh || opts.status || opts.disconnect)) {
    throw new Error('--service-run cannot be combined with interactive Connect flags.');
  }

  const savedSvcForOrigin = opts.serviceRun ? readConnectServiceConfig(stateDir) : null;
  const origin = normalizeOrigin(opts.origin || env?.TEHARNESS_CONNECT_ORIGIN || savedSvcForOrigin?.origin || DEFAULT_CONNECT_ORIGIN);

  const parsedTargets = opts.passkeyTargets !== undefined
    ? (opts.passkeyTargets.trim() === 'all' || opts.passkeyTargets.trim() === '*'
      ? []
      : opts.passkeyTargets.split(',').map((s) => s.trim()).filter(Boolean))
    : undefined;
  if (typeof opts.sharePasskey === 'boolean' || parsedTargets !== undefined) {
    const enabled = typeof opts.sharePasskey === 'boolean' ? opts.sharePasskey : true;
    writeViewPasskeyConfig(stateDir, { enabled, ...(parsedTargets !== undefined ? { allowedTargets: parsedTargets } : {}) });
    if (remoteStateDir !== stateDir) writeViewPasskeyConfig(remoteStateDir, { enabled, ...(parsedTargets !== undefined ? { allowedTargets: parsedTargets } : {}) });
  }

  if (opts.clearRemote) {
    const cleared = clearRemoteHubConfig(remoteStateDir);
    safeStreamWrite(stdout, cleared
      ? 'Cleared saved remote hub configuration. `teharness` will now start locally.\n'
      : 'No saved remote hub configuration was present.\n');
    return 0;
  }

  if (opts.ssh) {
    const target = parseSshTarget(opts.ssh);
    const remotePort = validatePortNumber(opts.remotePort, 45280);
    const localPort = opts.localPort ? validatePortNumber(opts.localPort) : 0;
    const saved = writeRemoteHubConfig(remoteStateDir, {
      transport: 'ssh',
      sshHost: target.display,
      remotePort,
      localPort,
    });
    stdout.write(`Saved remote hub ${target.display}:${remotePort} (${saved.file}).\n`);
    stdout.write('Future `teharness` and `teharness tui` runs will keep the Terminal UI 100% local over an automatic SSH port-forward.\n');
    if (opts.tui) {
      if (typeof launchTui !== 'function') throw new Error('TUI launcher unavailable.');
      const tunnel = await openSshHubTunnel({ sshHost: target.display, remotePort, localPort });
      try {
        const tuiArgs = opts.sharePasskey === true ? ['--share-passkey'] : (opts.sharePasskey === false ? ['--no-share-passkey'] : []);
        const operatorToken = typeof tunnelOperatorToken === 'function'
          ? await tunnelOperatorToken(tunnel.url, tunnel.sshHost, tunnel.remotePort) : null;
        return await launchTui(tunnel.url, tuiArgs, { operatorToken });
      } finally {
        await tunnel.stop();
      }
    }
    return 0;
  }

  if (opts.status) {
    const status = await deviceStatus({ stateDir });
    const remoteHub = readRemoteHubConfig(remoteStateDir);
    const passkeyShare = readViewPasskeyConfig(stateDir);
    let service = null;
    try { service = connectServiceState(layout, { env, runCmd: runServiceCmd }); } catch { service = null; }
    const savedSvc = readConnectServiceConfig(stateDir);
    const workConfig = {
      allowWork: Boolean(savedSvc?.allowWork && savedSvc?.folder),
      folder: savedSvc?.allowWork ? savedSvc.folder : null,
    };
    if (opts.json) stdout.write(JSON.stringify({ ...status, remoteHub, passkeyShare, service, workConfig }) + '\n');
    else if (status.status === 'unpaired' && !remoteHub) stdout.write('This computer is not connected. Run `teharness connect`.\n');
    else {
      if (status.status !== 'unpaired') {
        stdout.write(`${status.name || 'This computer'}: ${status.status}${status.account ? ` (${status.account})` : ''} via ${status.origin}\n`);
      }
      if (service && (service.installed || service.active)) {
        stdout.write(`Background service: ${service.active ? 'running' : 'stopped'} (${describeServiceKind(service.kind, service.name)})\n`);
      }
      if (workConfig.allowWork && workConfig.folder) {
        stdout.write(`Saved work folder: ${workConfig.folder} (work allowed)\n`);
      }
      if (remoteHub) {
        const desc = remoteHub.transport === 'ssh'
          ? `SSH tunnel ${remoteHub.sshHost}:${remoteHub.remotePort}`
          : (remoteHub.transport === 'url' ? remoteHub.url : `ToolsEnabled Connect${remoteHub.peer ? ` (${remoteHub.peer})` : ''}`);
        stdout.write(`Default local TUI remote hub: ${desc}\n`);
      }
      if (status.status !== 'unpaired') stdout.write(`Use from a signed-in browser: ${browserAllowed({ stateDir }) ? `on (${status.origin}/app/)` : 'off'}\n`);
      for (const one of allowedBrowsers({ stateDir })) stdout.write(`  ${one.id}  ${one.name}, allowed ${new Date(one.allowedAt).toLocaleDateString()}, last here ${new Date(one.usedAt).toLocaleString()}\n`);
      if (passkeyShare.enabled) {
        stdout.write(`Passkey sharing from this computer: ON${passkeyShare.allowedTargets.length ? ` (targets: ${passkeyShare.allowedTargets.join(', ')})` : ''}\n`);
      }
    }
    return (status.status === 'unpaired' && !remoteHub) || status.status === 'revoked' ? 1 : 0;
  }

  if (opts.forgetBrowser) {
    const hub = localHub && await localHub();
    if (!hub) return 1;
    const reply = await fetch(`${hub.url}/api/connect/browser`, { method: 'POST', body: JSON.stringify({ forget: opts.forgetBrowser }), headers: { ...bearer(hub.token), 'content-type': 'application/json' } });
    stdout.write(reply.ok ? 'This browser can no longer open this computer.\n' : 'No browser with this id may open this computer.\n');
    return reply.ok ? 0 : 1;
  }

  if (opts.disconnect) {
    try { uninstallConnectService(layout, { env, runCmd: runServiceCmd }); } catch { /* best-effort */ }
    try { clearConnectServiceConfig(stateDir); } catch { /* best-effort */ }
    const result = forgetLocalGrant({ stateDir });
    const clearedRemote = clearRemoteHubConfig(remoteStateDir);
    stdout.write(result.forgotten
      ? `Forgot this computer's credential (kept at ${result.kept}). Remove it from your account at ${origin}/connect/#connected-computers.\n`
      : (clearedRemote ? 'Cleared saved remote hub configuration.\n' : 'This computer was not connected.\n'));
    return 0;
  }

  const explicitWorkFolder = validateWorkFlags(opts);

  // Internal background service entrypoint: non-interactive, loads saved connect-service.json.
  if (opts.serviceRun) {
    const grant = readGrant({ stateDir });
    if (!grant) {
      safeStreamWrite(stderr, '[connect] This computer is not paired yet. Run `teharness connect --background` first.\n');
      return 1;
    }
    const saved = readConnectServiceConfig(stateDir);
    let allowWork = false;
    let folder = null;
    if (opts.allowWork === true) {
      allowWork = true;
      folder = explicitWorkFolder;
    } else if (opts.allowWork === false) {
      allowWork = false;
      folder = null;
    } else if (saved?.allowWork && saved.folder) {
      allowWork = true;
      try {
        folder = validateWorkFolder(saved.folder);
      } catch (err) {
        safeStreamWrite(stderr, `[connect] Saved work folder "${saved.folder}" is unavailable (${err.message}). Update it with \`teharness connect --background --allow-work --folder <dir>\` or disable with \`--no-allow-work\`.\n`);
        return 1;
      }
    }
    const effectiveOrigin = normalizeOrigin(opts.origin || saved?.origin || grant.origin || origin);
    const effectiveRelay = opts.relay ? relaySocketUrl(opts.relay) : (saved?.relayUrl || undefined);
    const relayMod = (!createConnectHostImpl || !createMachineBridgeImpl)
      ? await import('../server/lib/connect-relay.mjs')
      : null;
    const makeHost = createConnectHostImpl || relayMod.createConnectHost;
    const makeBridge = createMachineBridgeImpl || relayMod.createMachineBridge;
    const logLine = (line) => { safeStreamWrite(stderr, `[connect] ${line}\n`); };
    const bridge = makeBridge({
      allowWork,
      folder,
      name: grant.name,
      passkeyShare: () => readViewPasskeyConfig(stateDir),
    });
    const host = makeHost({
      stateDir,
      accountOrigin: effectiveOrigin,
      relayUrl: effectiveRelay,
      bridge,
      log: logLine,
    });
    await host.start();
    const pkCfg = readViewPasskeyConfig(stateDir);
    safeStreamWrite(stdout, `[connect] Background service connected through ${host.self.relayUrl}${allowWork ? ` · work allowed in ${folder}` : ' · work not allowed (probe only)'}${pkCfg.enabled ? ' · sharing hardware passkey' : ''}.\n`);
    return await waitUntilStopped(host);
  }

  const paired = await ensurePairedGrant({ stateDir, origin, opts, stdout, stderr });
  if (!paired.grant) return paired.exitCode;
  const grant = paired.grant;

  // Browser-access control (`--browser on|off` or interactive TTY pairing when not running as a background/TUI client).
  const showsAnother = ['ssh', 'url'].includes(readRemoteHubConfig(remoteStateDir)?.transport);
  const beforeBrowser = browserAllowed({ stateDir, grant });
  let browser = opts.browser ? opts.browser === 'on' : beforeBrowser;
  if (browser === null && localHub && !opts.pairOnly && !opts.tui && !opts.background && !opts.serviceRun && !showsAnother && stdin.isTTY && stdout.isTTY) {
    browser = true;
    safeStreamWrite(stdout, '  Not your account? Press Ctrl+C, then run: teharness connect --disconnect\n');
  }
  if (browser === false) {
    if (beforeBrowser !== false) allowBrowser(false, { stateDir, grant, ...(beforeBrowser === null ? { home: harnessStateDir } : {}) });
    safeStreamWrite(stdout, '  A browser cannot open this computer. To allow it: teharness connect --browser on\n');
    if (opts.browser) return 0;
  }
  if (browser && localHub && !opts.pairOnly && !opts.background && !opts.serviceRun && (opts.browser === 'on' || (stdin.isTTY && stdout.isTTY))) {
    if (!await openToBrowsers(localHub, stdin, stdout, stderr)) return 1;
    if (!opts.allowWork && !opts.relay && !opts.tui && opts.sharePasskey !== true && opts.passkeyTargets === undefined) return 0;
  }

  // Persist explicit work choice whenever the user passes --allow-work --folder or --no-allow-work,
  // so subsequent background service installs/restarts preserve it cleanly.
  if (typeof opts.allowWork === 'boolean') {
    mergeAndPersistServiceConfig(stateDir, opts, {
      origin,
      relayUrl: opts.relay ? relaySocketUrl(opts.relay) : undefined,
      explicitWorkFolder,
    });
  }

  // Fix #4: NEVER auto-write remote-hub.json on bare `teharness connect` (even on a fresh machine that has
  // never started `teharness` yet). Only save remote-hub.json when the user explicitly opts in via `--tui`
  // or `--save-remote`, and still protect local hub hosts from silent clobbering.
  const existingRemote = readRemoteHubConfig(remoteStateDir);
  const wantsRemoteSave = Boolean(opts.tui || opts.saveRemote);
  if (wantsRemoteSave && (!existingRemote || existingRemote.transport === 'connect' || opts.saveRemote)) {
    const localHub = await detectLocalHubHost({ harnessStateDir, env, probeHealth: probeLocalHub });
    if (localHub.isHubHost && !opts.saveRemote) {
      safeStreamWrite(stdout, `  Local TEHarness hub detected (${localHub.reason}); keeping local hub mode unchanged (pass --save-remote to save anyway, or run \`teharness tui --connect\`).\n`);
    } else {
      try {
        writeRemoteHubConfig(remoteStateDir, {
          transport: 'connect',
          peer: opts.peer || existingRemote?.peer || null,
          origin,
          relayUrl: opts.relay ? relaySocketUrl(opts.relay) : (existingRemote?.relayUrl || null),
        });
        if (localHub.isHubHost) {
          safeStreamWrite(stdout, `  Saved remote hub (--save-remote); local hub detected (${localHub.reason}). Use \`teharness --local\` to start locally or \`teharness connect --clear-remote\` to undo.\n`);
        } else {
          safeStreamWrite(stdout, '  Saved Connect remote hub: `teharness tui` will connect remotely (use `teharness --local` to run locally, or `teharness connect --clear-remote` to undo).\n');
        }
      } catch { /* best-effort */ }
    }
  }

  if (opts.background) {
    const savedConfig = mergeAndPersistServiceConfig(stateDir, opts, {
      origin: grant.origin || origin,
      relayUrl: opts.relay ? relaySocketUrl(opts.relay) : undefined,
      explicitWorkFolder,
    });
    const service = installConnectService(layout, { env, runCmd: runServiceCmd, spawnImpl: spawnServiceImpl });
    safeStreamWrite(stdout, `  Installed and started background Connect service (${describeServiceKind(service.kind, service.name)}).\n`);
    if (savedConfig.allowWork && savedConfig.folder) {
      safeStreamWrite(stdout, `  Work execution: allowed in ${savedConfig.folder} (persisted across restarts)\n`);
    } else {
      safeStreamWrite(stdout, '  Work execution: off (probe only)\n');
      safeStreamWrite(stdout, WORK_TIP_BACKGROUND + '\n');
    }
    if (service.note) safeStreamWrite(stdout, `  ${service.note}\n`);
    safeStreamWrite(stdout, '  Check status: teharness connect service status  |  Stop: teharness connect service stop\n');
    return 0;
  }

  if (opts.pairOnly) return 0;

  // Stay connected in the foreground. Imported lazily so pairing works on any supported Node; the relay transport needs Node 22+.
  // createConnectHost supervises its own peer-list polling, lease renewal, and per-session reconnect backoff.
  const relayMod = (!createConnectHostImpl || !createMachineBridgeImpl)
    ? await import('../server/lib/connect-relay.mjs')
    : null;
  const makeHost = createConnectHostImpl || relayMod.createConnectHost;
  const makeBridge = createMachineBridgeImpl || relayMod.createMachineBridge;
  const logLine = (line) => { safeStreamWrite(stderr, `[connect] ${line}\n`); };
  const allowWork = opts.allowWork === true;
  const bridge = makeBridge({
    allowWork,
    folder: explicitWorkFolder,
    name: grant.name,
    passkeyShare: () => readViewPasskeyConfig(stateDir),
  });
  const host = makeHost({
    stateDir,
    accountOrigin: origin,
    relayUrl: opts.relay ? relaySocketUrl(opts.relay) : undefined,
    bridge,
    log: logLine,
  });
  await host.start();
  if (opts.tui) {
    if (typeof launchTui !== 'function') {
      await host.stop();
      throw new Error('TUI launcher unavailable.');
    }
    let proxy = null;
    try {
      proxy = await createConnectHubProxy({ host, peerSelector: opts.peer || null });
      const tuiArgs = opts.sharePasskey === true ? ['--share-passkey'] : (opts.sharePasskey === false ? ['--no-share-passkey'] : []);
      return await launchTui(proxy.url, tuiArgs, { operatorToken: proxy.operatorToken });
    } finally {
      if (proxy) await proxy.close().catch(() => {});
      await host.stop().catch(() => {});
    }
  }

  const pkCfg = readViewPasskeyConfig(stateDir);
  safeStreamWrite(stdout, `  Staying connected through ${host.self.relayUrl}${allowWork ? ` · work allowed in ${explicitWorkFolder}` : ' · work not allowed (probe only)'}${pkCfg.enabled ? ' · sharing hardware passkey' : ''}. Ctrl+C to stop.\n`);
  if (!allowWork) {
    safeStreamWrite(stdout, WORK_TIP_FOREGROUND + '\n');
  }
  return await waitUntilStopped(host);
}

async function waitUntilStopped(host) {
  let stopping = false;
  let wakeStop = null;
  const onStopSignal = () => {
    stopping = true;
    if (wakeStop) {
      const fn = wakeStop;
      wakeStop = null;
      fn();
    }
  };
  process.on('SIGINT', onStopSignal);
  process.on('SIGTERM', onStopSignal);
  try {
    await new Promise((resolve) => {
      wakeStop = resolve;
      if (stopping) resolve();
    });
  } finally {
    wakeStop = null;
    process.off('SIGINT', onStopSignal);
    process.off('SIGTERM', onStopSignal);
    await Promise.resolve(host.stop()).catch(() => {});
  }
  return 0;
}
