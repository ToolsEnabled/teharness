/**
 * The built-in client for the private ToolsEnabled device network (`teharness connect network`).
 *
 * Customers do not install anything for the private network. On first `join`, TEHarness downloads
 * the open-source Tailscale client (BSD-3-Clause, built by ToolsEnabled from a pinned upstream tag,
 * daemon and CLI in one binary) for this platform, verifies it against the SHA-256 pins compiled
 * into this package (connect-net-pins.mjs) BEFORE it is ever executed, and keeps it in the Connect
 * state folder. It then runs it as the current user, in userspace-networking mode (no TUN device,
 * no admin rights, no route or DNS changes), with its own private state folder and control socket,
 * as a supervised per-user background service:
 *
 *   Linux     a systemd --user unit (linked from the Connect state folder; enabled at login, kept on
 *             across logouts and reboots when lingering is on). Without a user systemd manager it
 *             falls back to a detached background process.
 *   macOS     a per-user LaunchAgent (~/Library/LaunchAgents), restarted by launchd.
 *   Windows   a per-user Scheduled Task started at sign-in, restarted on failure, no console window.
 *
 * It never reads, stops or reconfigures a Tailscale app or daemon the person may already run: its
 * socket, state folder and UDP port are its own.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { connectStateDir, privateWrite } from './connect-pairing.mjs';
import { NET_CLIENT } from './connect-net-pins.mjs';

export const DEFAULT_NET_DOWNLOAD_ORIGIN = 'https://toolsenabled.ai';
export const NET_DOWNLOAD_PATH = '/download/teharness/net';
const SERVICE_BASE = 'teharness-net';
const LAUNCHD_PREFIX = 'ai.toolsenabled.';
const WINDOWS_TASK_BASE = 'TEHarness Net';
const MAX_UNIX_SOCKET_BYTES = 100; // sun_path is 104 (macOS) / 108 (Linux) bytes including the NUL

export class NetClientError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'NetClientError';
    this.code = code;
  }
}
const fail = (code, message) => { throw new NetClientError(code, message); };

/** `linux-x64`, `darwin-arm64`, `win32-x64` …, or null when this platform has no built-in client. */
export function netPlatformKey(platform = process.platform, arch = process.arch, pins = NET_CLIENT) {
  const key = `${platform}-${arch}`;
  return Object.hasOwn(pins.platforms, key) ? key : null;
}

/** One https origin, or http on a literal loopback address (tests and one-box self-hosting). */
export function netDownloadOrigin(value) {
  let url;
  try { url = new URL(String(value || '').replace(/\/+$/, '')); } catch { url = null; }
  const loopback = url && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      || url.username || url.password || (url.pathname !== '/' && url.pathname !== '')
      || url.search || url.hash) {
    fail('NET_DOWNLOAD_ORIGIN_INVALID', 'The network client download origin must be one https:// origin (http:// only on this computer).');
  }
  return url.origin;
}

const sha256Text = text => crypto.createHash('sha256').update(String(text)).digest('hex');

function defaultStateDirFor(env, platform) {
  const clean = { ...env, TEHARNESS_CONNECT_STATE_DIR: '', TESI_CONNECT_STATE_DIR: '' };
  return path.resolve(connectStateDir(clean, platform));
}

/** Where everything for the built-in client lives. Pure: creates nothing. */
export function netLayout({ stateDir = connectStateDir(), env = process.env, platform = process.platform,
  arch = process.arch, pins = NET_CLIENT } = {}) {
  const resolvedState = path.resolve(stateDir);
  const root = path.join(resolvedState, 'network');
  const key = netPlatformKey(platform, arch, pins);
  const pin = key ? pins.platforms[key] : null;
  const binDir = path.join(root, 'bin', pins.version);
  const custom = resolvedState !== defaultStateDirFor(env, platform);
  // The default Connect state folder gets the plain service name; any other folder (a second identity,
  // tests) gets its own, so two network identities never share a service, socket or state.
  const serviceId = custom ? `${SERVICE_BASE}-${sha256Text(resolvedState).slice(0, 10)}` : SERVICE_BASE;
  return {
    platform, key, pin, licensePin: pins.license, version: pins.version, root, binDir, serviceId,
    bin: pin ? path.join(binDir, pin.file) : null,
    license: path.join(binDir, 'LICENSE'),
    daemonState: path.join(root, 'state'),
    socket: socketPathFor(root, serviceId, { env, platform }),
    log: path.join(root, 'daemon.log'),
    config: path.join(root, 'network.json'),
    pidFile: path.join(root, 'daemon.pid'),
  };
}

function socketPathFor(root, serviceId, { env, platform }) {
  if (platform === 'win32') {
    // A per-user named pipe; tailscaled's --windows-mode=dev makes it owned by and open only to this user.
    const who = `${env.USERDOMAIN || ''}\\${env.USERNAME || ''}`;
    return `\\\\.\\pipe\\${serviceId}-${sha256Text(root + '\0' + who).slice(0, 16)}`;
  }
  const inside = path.join(root, 'tailscaled.sock');
  if (Buffer.byteLength(inside) <= MAX_UNIX_SOCKET_BYTES) return inside;
  // Deep state folders exceed the Unix socket path limit: use a private per-user runtime folder.
  const runtime = platform === 'linux' && env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)
    ? env.XDG_RUNTIME_DIR
    : path.join(os.tmpdir(), `teharness-net-${typeof process.getuid === 'function' ? process.getuid() : 'u'}`);
  return path.join(runtime, `${serviceId}-${sha256Text(root).slice(0, 12)}.sock`);
}

/** Makes sure a fallback socket folder outside the state folder is private to this user. */
function ensureSocketDir(layout) {
  if (layout.platform === 'win32') return;
  const dir = path.dirname(layout.socket);
  if (dir === layout.root) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()
      || (typeof process.getuid === 'function' && st.uid !== process.getuid())
      || (dir.startsWith(os.tmpdir()) && (st.mode & 0o077) !== 0)) {
    fail('NET_SOCKET_DIR_UNSAFE', `The network socket folder ${dir} is not private to this user.`);
  }
}

function fileSha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** True only for a regular, non-symlinked file of exactly the pinned size and SHA-256. */
export function fileMatchesPin(file, pin) {
  let st;
  try { st = fs.lstatSync(file); } catch { return false; }
  if (!st.isFile() || st.isSymbolicLink() || st.size !== pin.size) return false;
  return fileSha256(file) === pin.sha256;
}

/**
 * Returns the layout when the cached client is present AND matches its compiled-in pin; null when it
 * is absent. A present file that does not match is refused (and never executed).
 */
export function verifiedClient(layout) {
  if (!layout.pin) fail('NET_PLATFORM_UNSUPPORTED', unsupportedMessage(layout));
  if (!fs.existsSync(layout.bin)) return null;
  if (!fileMatchesPin(layout.bin, layout.pin)) {
    fail('NET_CLIENT_PIN_MISMATCH', 'The network client on this computer does not match the version this TEHarness trusts, so it was not run. '
      + 'Run `teharness connect network leave`, then `teharness connect network join` to download a fresh copy.');
  }
  return layout;
}

function unsupportedMessage(layout) {
  return `The built-in network client is not available for this computer (${layout.platform}-${process.arch}). `
    + 'If you already run a Tailscale client here, you can use it with `--system-tailscale`.';
}

async function fetchFollowingSafeRedirects(url, fetchImpl, allowHttpLoopback) {
  let current = url;
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetchImpl(current, { redirect: 'manual', signal: AbortSignal.timeout(300_000) });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    try { await response.body?.cancel(); } catch { /* drained */ }
    let next;
    try { next = new URL(location || '', current); } catch { next = null; }
    const loopback = next && ['127.0.0.1', '[::1]', 'localhost'].includes(next.hostname);
    if (!next || (next.protocol !== 'https:' && !(allowHttpLoopback && next.protocol === 'http:' && loopback))) {
      fail('NET_DOWNLOAD_REDIRECT_REFUSED', 'The network client download was redirected somewhere other than https://, so it was refused.');
    }
    current = next.href;
  }
  fail('NET_DOWNLOAD_FAILED', 'The network client download was redirected too many times.');
}

/** Downloads url to dest only if its bytes match pin exactly; nothing unverified is ever left at dest. */
async function downloadPinned(url, dest, pin, { fetchImpl, mode }) {
  const allowHttpLoopback = new URL(url).protocol === 'http:';
  let response;
  try {
    response = await fetchFollowingSafeRedirects(url, fetchImpl, allowHttpLoopback);
  } catch (err) {
    if (err instanceof NetClientError) throw err;
    fail('NET_DOWNLOAD_FAILED', 'Could not download the network client. Check this computer\'s internet connection and try again.');
  }
  if (response.status !== 200 || !response.body) {
    try { await response.body?.cancel(); } catch {}
    fail('NET_DOWNLOAD_FAILED', `Could not download the network client (HTTP ${response.status}). Try again in a moment.`);
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > pin.size) {
    try { await response.body.cancel(); } catch {}
    fail('NET_CLIENT_PIN_MISMATCH', 'The downloaded network client is not the version this TEHarness trusts, so it was not installed.');
  }
  const tmp = path.join(path.dirname(dest), `.download-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  const hash = crypto.createHash('sha256');
  let total = 0;
  let ok = false;
  try {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > pin.size) {
        try { await reader.cancel(); } catch {}
        fail('NET_CLIENT_PIN_MISMATCH', 'The downloaded network client is not the version this TEHarness trusts, so it was not installed.');
      }
      hash.update(value);
      fs.writeSync(fd, value);
    }
    fs.fsyncSync(fd);
    if (total !== pin.size || hash.digest('hex') !== pin.sha256) {
      fail('NET_CLIENT_PIN_MISMATCH', 'The downloaded network client is not the version this TEHarness trusts, so it was not installed.');
    }
    ok = true;
  } catch (err) {
    if (err instanceof NetClientError) throw err;
    fail('NET_DOWNLOAD_FAILED', 'The network client download was interrupted. Try again.');
  } finally {
    fs.closeSync(fd);
    if (!ok) { try { fs.unlinkSync(tmp); } catch {} }
  }
  if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, dest);
}

/**
 * Makes sure the pinned client for this platform is in the Connect state folder, downloading and
 * verifying it when needed. Throws NetClientError before anything is executed or any key is requested.
 */
export async function ensureNetClient({ stateDir = connectStateDir(), env = process.env, fetchImpl = globalThis.fetch,
  platform = process.platform, arch = process.arch, onDownload = () => {}, pins = NET_CLIENT } = {}) {
  const layout = netLayout({ stateDir, env, platform, arch, pins });
  if (!layout.pin) fail('NET_PLATFORM_UNSUPPORTED', unsupportedMessage(layout));
  const haveBin = verifiedClient(layout) !== null;
  const haveLicense = fileMatchesPin(layout.license, layout.licensePin);
  if (haveBin && haveLicense) return { layout, downloaded: false };
  const origin = netDownloadOrigin(env.TEHARNESS_NET_DOWNLOAD_ORIGIN || DEFAULT_NET_DOWNLOAD_ORIGIN);
  const base = `${origin}${NET_DOWNLOAD_PATH}/${layout.version}`;
  fs.mkdirSync(layout.binDir, { recursive: true, mode: 0o700 });
  for (const dir of [layout.root, path.dirname(layout.binDir), layout.binDir]) {
    if (fs.lstatSync(dir).isSymbolicLink()) fail('NET_STATE_UNSAFE', 'The network client folder cannot be a symbolic link.');
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  }
  onDownload({ version: layout.version, platform: layout.key, bytes: layout.pin.size });
  if (!haveLicense) await downloadPinned(`${base}/LICENSE`, layout.license, layout.licensePin, { fetchImpl, mode: 0o600 });
  if (!haveBin) await downloadPinned(`${base}/${layout.key}/${layout.pin.file}`, layout.bin, layout.pin, { fetchImpl, mode: 0o700 });
  if (!fileMatchesPin(layout.bin, layout.pin)) fail('NET_CLIENT_PIN_MISMATCH', 'The network client could not be verified.');
  return { layout, downloaded: true };
}

/** The daemon's command line. The CLI half of the same binary is reached with TS_BE_CLI=1. */
export function daemonArgs(layout, config = {}) {
  const args = [
    '--tun=userspace-networking',
    `--statedir=${layout.daemonState}`,
    `--socket=${layout.socket}`,
    '--port=0',
    '--no-logs-no-support',
  ];
  if (layout.platform === 'win32') args.push('--windows-mode=dev');
  if (config.socks5Port) args.push(`--socks5-server=127.0.0.1:${config.socks5Port}`);
  return args;
}

/** A child environment without inherited TS_* knobs (e.g. TS_AUTHKEY), so only our flags apply. */
function clientEnv(env = process.env, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^TS_/i.test(k)) out[k] = v;
  return { ...out, ...extra };
}

/** Runs the built-in client's CLI once against this computer's own daemon. Output is collected. */
export function runNetCli(layout, args, { timeoutMs = 60_000, env = process.env } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(layout.bin, [`--socket=${layout.socket}`, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: clientEnv(env, { TS_BE_CLI: '1' }),
      });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: String(err.message || err), failedToStart: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', c => { stdout += c.toString('utf8'); });
    child.stderr.on('data', c => { stderr += c.toString('utf8'); });
    child.on('error', err => finish({ code: null, stdout, stderr: stderr || String(err.message || err), failedToStart: true }));
    child.on('close', code => finish({ code, stdout, stderr }));
  });
}

/** Runs the built-in client's CLI with this process's own stdin/stdout (for `nc` as an SSH ProxyCommand). */
export function runNetCliInherit(layout, args, { env = process.env } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(layout.bin, [`--socket=${layout.socket}`, ...args], {
        stdio: 'inherit', windowsHide: true, env: clientEnv(env, { TS_BE_CLI: '1' }),
      });
    } catch {
      resolve(1);
      return;
    }
    child.on('error', () => resolve(1));
    child.on('close', code => resolve(code ?? 1));
  });
}

/** Parsed `status --json` from the daemon, or null when it is not answering. */
export async function netStatus(layout, opts = {}) {
  const run = await runNetCli(layout, ['status', '--json'], { timeoutMs: 15_000, ...opts });
  if (!run.stdout.trim()) return { parsed: null, run };
  try {
    const parsed = JSON.parse(run.stdout);
    return { parsed: parsed && typeof parsed === 'object' && typeof parsed.BackendState === 'string' ? parsed : null, run };
  } catch {
    return { parsed: null, run };
  }
}

export function readNetConfig(layout) {
  try { return JSON.parse(fs.readFileSync(layout.config, 'utf8')); } catch { return null; }
}

export function writeNetConfig(layout, config) {
  privateWrite(layout.config, JSON.stringify({ version: layout.version, ...config }));
}

// ------------------------------------------------------------------------------------------------
// Per-user background service
// ------------------------------------------------------------------------------------------------

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000, windowsHide: true, ...opts });

/** systemd unit-file quoting: one argument, with %, $, \ and " escaped. */
export function systemdQuote(arg) {
  return '"' + String(arg).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$') + '"';
}

export function systemdUnitText(layout, config = {}) {
  const exec = [layout.bin, ...daemonArgs(layout, config)].map(systemdQuote).join(' ');
  return `# Generated by TEHarness (teharness connect network join). Remove with: teharness connect network leave
[Unit]
Description=TEHarness private ToolsEnabled network (built-in client, userspace, this user only)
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

const xmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function launchdLabel(layout) { return LAUNCHD_PREFIX + layout.serviceId; }

export function launchdPlistPath(layout, env = process.env) {
  const home = env.HOME || os.homedir();
  return path.join(home, 'Library', 'LaunchAgents', `${launchdLabel(layout)}.plist`);
}

export function launchdPlistText(layout, config = {}) {
  const items = [layout.bin, ...daemonArgs(layout, config)].map(a => `    <string>${xmlEscape(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Generated by TEHarness (teharness connect network join). Remove with: teharness connect network leave -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(launchdLabel(layout))}</string>
  <key>ProgramArguments</key>
  <array>
${items}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(layout.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(layout.log)}</string>
</dict>
</plist>
`;
}

export function windowsTaskName(layout) {
  return layout.serviceId === SERVICE_BASE ? WINDOWS_TASK_BASE : `${WINDOWS_TASK_BASE} ${layout.serviceId.slice(SERVICE_BASE.length + 1)}`;
}

/** Windows command-line quoting (CommandLineToArgvW rules) for one argument. */
export function windowsQuote(arg) {
  const s = String(arg);
  if (s && !/[\s"]/.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (const ch of s) {
    if (ch === '\\') { backslashes += 1; continue; }
    if (ch === '"') { out += '\\'.repeat(backslashes * 2 + 1) + '"'; backslashes = 0; continue; }
    out += '\\'.repeat(backslashes) + ch;
    backslashes = 0;
  }
  return out + '\\'.repeat(backslashes * 2) + '"';
}

/** PowerShell for the per-user task. Values arrive in environment variables, never inside the script. */
export function windowsTaskScript(action) {
  const body = action === 'install' ? `
  $u = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $a = New-ScheduledTaskAction -Execute $env:TEHN_EXE -Argument $env:TEHN_ARGS -WorkingDirectory $env:TEHN_DIR
  $t = New-ScheduledTaskTrigger -AtLogOn -User $u
  $p = New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited
  $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Hidden -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $env:TEHN_TASK -Action $a -Trigger $t -Principal $p -Settings $s -Description 'TEHarness private ToolsEnabled network (built-in client, this user only)' -Force | Out-Null
  Stop-ScheduledTask -TaskName $env:TEHN_TASK -ErrorAction SilentlyContinue
  Start-ScheduledTask -TaskName $env:TEHN_TASK` : action === 'remove' ? `
  $task = Get-ScheduledTask -TaskName $env:TEHN_TASK -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $env:TEHN_TASK -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $env:TEHN_TASK -Confirm:$false
  }
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:TEHN_EXE } | Stop-Process -Force -ErrorAction SilentlyContinue` : `
  $task = Get-ScheduledTask -TaskName $env:TEHN_TASK -ErrorAction SilentlyContinue
  if (-not $task) { Write-Output 'absent'; exit 0 }
  Write-Output ([string]$task.State)`;
  return `$ErrorActionPreference = 'Stop'\ntry {${body}\n  exit 0\n} catch {\n  [Console]::Error.WriteLine($_.Exception.Message)\n  exit 1\n}\n`;
}

function powershell(script, env) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { env: { ...process.env, ...env }, timeout: 60_000 });
}

function hasSystemdUser() {
  const r = run('systemctl', ['--user', 'show-environment'], { timeout: 10_000 });
  return r.status === 0;
}

function lingerNote() {
  const user = os.userInfo().username;
  const r = run('loginctl', ['show-user', user, '--property=Linger', '--value'], { timeout: 10_000 });
  if (r.status !== 0 || r.stdout.trim() === 'yes') return null;
  const enable = run('loginctl', ['enable-linger', user], { timeout: 15_000 });
  if (enable.status === 0) return 'Turned on lingering for your user so the network stays on after you sign out.';
  return 'The network starts when you sign in. To keep it on after you sign out, run `loginctl enable-linger`.';
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** True only when pid is the built-in client from this layout (Linux /proc check; elsewhere pid file only). */
function pidIsOurClient(pid, layout) {
  if (!Number.isSafeInteger(pid) || pid < 2 || !pidAlive(pid)) return false;
  if (process.platform !== 'linux') return true;
  try { return fs.readlinkSync(`/proc/${pid}/exe`) === layout.bin; } catch { return false; }
}

/** Which background mechanism this computer uses for the built-in client. */
export function serviceKind(layout) {
  if (layout.platform === 'darwin') return 'launchd';
  if (layout.platform === 'win32') return 'task';
  return hasSystemdUser() ? 'systemd' : 'process';
}

/** Installs (or refreshes) and starts the per-user background service. Returns {kind, name, note}. */
export function installNetService(layout, config = {}, { env = process.env } = {}) {
  ensureSocketDir(layout);
  fs.mkdirSync(layout.daemonState, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(layout.daemonState, 0o700);
  const kind = serviceKind(layout);
  if (kind === 'systemd') {
    const name = `${layout.serviceId}.service`;
    const unitFile = path.join(layout.root, name);
    privateWrite(unitFile, systemdUnitText(layout, config));
    const fragment = run('systemctl', ['--user', 'show', '-p', 'FragmentPath', '--value', name]).stdout.trim();
    const linkStep = fragment === unitFile ? ['daemon-reload'] : ['link', unitFile];
    for (const step of [linkStep, ['enable', name], ['restart', name]]) {
      const r = run('systemctl', ['--user', ...step]);
      if (r.status !== 0) fail('NET_SERVICE_FAILED', `Could not start the network service (systemctl --user ${step[0]}): ${(r.stderr || '').trim().split('\n').pop() || 'unknown error'}`);
    }
    return { kind, name, note: lingerNote() };
  }
  if (kind === 'launchd') {
    const label = launchdLabel(layout);
    const plist = launchdPlistPath(layout, env);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    privateWrite(plist, launchdPlistText(layout, config));
    const uid = process.getuid();
    for (const domain of [`gui/${uid}`, `user/${uid}`]) run('launchctl', ['bootout', `${domain}/${label}`]);
    let domain = null;
    let last = null;
    for (const candidate of [`gui/${uid}`, `user/${uid}`]) {
      for (let attempt = 0; attempt < 3 && !domain; attempt += 1) {
        last = run('launchctl', ['bootstrap', candidate, plist]);
        if (last.status === 0) domain = candidate;
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      }
      if (domain) break;
    }
    if (!domain) fail('NET_SERVICE_FAILED', `Could not start the network service (launchctl bootstrap): ${(last?.stderr || '').trim() || 'unknown error'}`);
    run('launchctl', ['enable', `${domain}/${label}`]);
    run('launchctl', ['kickstart', '-k', `${domain}/${label}`]);
    return { kind, name: label, note: null };
  }
  if (kind === 'task') {
    const name = windowsTaskName(layout);
    const r = powershell(windowsTaskScript('install'), {
      TEHN_TASK: name, TEHN_EXE: layout.bin, TEHN_DIR: layout.root,
      TEHN_ARGS: daemonArgs(layout, config).map(windowsQuote).join(' '),
    });
    if (r.status !== 0) fail('NET_SERVICE_FAILED', `Could not start the network service (Task Scheduler): ${(r.stderr || '').trim().split('\n').pop() || 'unknown error'}`);
    return { kind, name, note: null };
  }
  // No user service manager (containers, some WSL setups): a detached process that lasts until reboot.
  removeNetService(layout, { env });
  const out = fs.openSync(layout.log, 'a', 0o600);
  const child = spawn(layout.bin, daemonArgs(layout, config), {
    detached: true, stdio: ['ignore', out, out], env: clientEnv(env), cwd: layout.root,
  });
  fs.closeSync(out);
  child.unref();
  privateWrite(layout.pidFile, JSON.stringify({ pid: child.pid, startedAtMs: Date.now() }));
  return { kind, name: `pid ${child.pid}`, note: 'No user service manager was found, so the network runs until this computer restarts. Run `teharness connect network join` again after a restart.' };
}

/** Reports whether the background service is installed and running. Never changes anything. */
export function netServiceState(layout, { env = process.env } = {}) {
  const kind = serviceKind(layout);
  if (kind === 'systemd') {
    const name = `${layout.serviceId}.service`;
    const r = run('systemctl', ['--user', 'show', '-p', 'LoadState,ActiveState,UnitFileState', '--value', name]);
    const [load, active, file] = r.stdout.trim().split('\n');
    return { kind, name, installed: load === 'loaded', active: active === 'active', enabled: file === 'enabled' || file === 'linked' };
  }
  if (kind === 'launchd') {
    const label = launchdLabel(layout);
    const uid = process.getuid();
    const active = [`gui/${uid}`, `user/${uid}`].some(d => run('launchctl', ['print', `${d}/${label}`]).status === 0);
    return { kind, name: label, installed: fs.existsSync(launchdPlistPath(layout, env)), active, enabled: active };
  }
  if (kind === 'task') {
    const name = windowsTaskName(layout);
    const r = powershell(windowsTaskScript('query'), { TEHN_TASK: name });
    const state = r.status === 0 ? r.stdout.trim() : 'unknown';
    return { kind, name, installed: state !== 'absent' && state !== 'unknown', active: state === 'Running', enabled: state !== 'absent' && state !== 'Disabled' };
  }
  let pid = null;
  try { pid = JSON.parse(fs.readFileSync(layout.pidFile, 'utf8')).pid; } catch {}
  const active = pidIsOurClient(pid, layout);
  return { kind, name: pid ? `pid ${pid}` : null, installed: active, active, enabled: false };
}

/** Stops and removes the background service. Safe to call when nothing is installed. */
export function removeNetService(layout, { env = process.env } = {}) {
  const kind = serviceKind(layout);
  if (kind === 'systemd') {
    const name = `${layout.serviceId}.service`;
    const known = run('systemctl', ['--user', 'show', '-p', 'LoadState', '--value', name]).stdout.trim();
    if (known && known !== 'not-found') {
      run('systemctl', ['--user', 'disable', '--now', name]);
      run('systemctl', ['--user', 'reset-failed', name]);
    }
    try { fs.unlinkSync(path.join(layout.root, name)); } catch {}
    return { kind, name };
  }
  if (kind === 'launchd') {
    const label = launchdLabel(layout);
    const uid = process.getuid();
    for (const domain of [`gui/${uid}`, `user/${uid}`]) run('launchctl', ['bootout', `${domain}/${label}`]);
    try { fs.unlinkSync(launchdPlistPath(layout, env)); } catch {}
    return { kind, name: label };
  }
  if (kind === 'task') {
    const name = windowsTaskName(layout);
    powershell(windowsTaskScript('remove'), { TEHN_TASK: name, TEHN_EXE: layout.bin || '' });
    return { kind, name };
  }
  let pid = null;
  try { pid = JSON.parse(fs.readFileSync(layout.pidFile, 'utf8')).pid; } catch {}
  if (pidIsOurClient(pid, layout)) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
    const until = Date.now() + 8000;
    while (Date.now() < until && pidAlive(pid)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    if (pidAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  }
  try { fs.unlinkSync(layout.pidFile); } catch {}
  return { kind, name: pid ? `pid ${pid}` : null };
}

/** Waits until the daemon answers on its socket. Returns the parsed status or null on timeout. */
export async function waitForDaemon(layout, { timeoutMs = 30_000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const { parsed } = await netStatus(layout);
    if (parsed) return parsed;
    await sleep(500);
  }
  return null;
}

/** Removes everything the built-in client keeps (state, socket, cached binary, config). */
export function removeNetState(layout) {
  fs.rmSync(layout.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  if (layout.platform !== 'win32' && path.dirname(layout.socket) !== layout.root) {
    try { fs.unlinkSync(layout.socket); } catch {}
  }
}

export const _test = { socketPathFor, clientEnv, MAX_UNIX_SOCKET_BYTES, SERVICE_BASE, defaultStateDirFor };
