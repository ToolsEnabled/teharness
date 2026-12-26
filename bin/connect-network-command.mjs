/**
 * `teharness connect network` — this computer on your private ToolsEnabled device network.
 *
 * ToolsEnabled Connect runs a private WireGuard network for your account (net.toolsenabled.ai).
 * Nothing needs to be installed and no Tailscale account is involved: TEHarness brings its own
 * network client (the open-source Tailscale client, BSD-3-Clause, built by ToolsEnabled and pinned
 * by SHA-256 in this package; see server/lib/connect-net-client.mjs). It runs as you, in userspace
 * mode, as a per-user background service, and never touches a Tailscale app you may already run.
 * Devices of other accounts can never reach yours.
 *
 *   join    Downloads and verifies the built-in client (first time only), starts its background
 *           service, then asks the account service for a single-use join key (authenticated with
 *           this computer's existing Connect device credential, never a session) and signs the
 *           client in with `--auth-key=file:<0600-temp>`. The key is single use, expires after about
 *           an hour, and is NEVER printed, saved or put on a command line.
 *   status  Reports this computer's private-network state.
 *   leave   Signs this computer out, stops and removes the background service and its state.
 *   nc      Opens a TCP stream to one of your devices (for `ssh -o ProxyCommand=…`).
 *
 * `--system-tailscale` (or `--tailscale <path>` / TEHARNESS_TAILSCALE_BIN) uses a Tailscale client
 * that is already installed and running on this computer instead (for power users).
 *
 * Account API (documented contract, device-credential authenticated):
 *   POST <origin>/api/connect/network/join-key   authorization: Device <deviceToken>
 *     -> 200 {"joinKey": "<single-use key>", "loginServer": "https://net.toolsenabled.ai",
 *             "expiresAtMs": 1765000000000}
 *   The key is requested only after the client is verified and answering, so a missing or broken
 *   client can never burn a single-use key.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { connectStateDir, readGrant } from '../server/lib/connect-pairing.mjs';
import {
  NetClientError, ensureNetClient, installNetService, netLayout, netServiceState, netStatus, readNetConfig,
  removeNetService, removeNetState, runNetCli, runNetCliInherit, verifiedClient, waitForDaemon, writeNetConfig,
} from '../server/lib/connect-net-client.mjs';
import { NET_CLIENT } from '../server/lib/connect-net-pins.mjs';

export const DEFAULT_NET_LOGIN_SERVER = 'https://net.toolsenabled.ai';
const JOIN_KEY_PATH = '/api/connect/network/join-key';
const KEY_SHAPE = /^[\x21-\x7E]{8,256}$/; // printable ASCII, no spaces: never logged, loosely validated
const HOST_SHAPE = /^[A-Za-z0-9._:-]{1,253}$/;

const HELP = `teharness connect network — your private ToolsEnabled device network (nothing to install, no Tailscale account)

Usage:
  teharness connect network join          Put this computer on your account's private network
  teharness connect network status        Show this computer's private-network state
  teharness connect network leave         Sign this computer out and remove the network service
  teharness connect network nc <device> <port>
                                          Open a TCP stream to one of your devices (stdin/stdout)

Reach your other devices, for example over SSH:
  ssh -o ProxyCommand="teharness connect network nc %h %p" <user>@<device-name>

Options:
  --hostname <name>      Device name to register on the network (default: this computer's name)
  --socks5 <port>        Also offer a SOCKS5 proxy to your devices on 127.0.0.1:<port> (join only)
  --login-server <url>   Coordination server (default: ${DEFAULT_NET_LOGIN_SERVER}, or TEHARNESS_NET_LOGIN_SERVER)
  --origin <https-url>   Account service for the join key (default: this computer's Connect origin)
  --system-tailscale     Use a Tailscale client already installed and running here instead of the built-in one
  --tailscale <path>     That client's CLI (implies --system-tailscale; or TEHARNESS_TAILSCALE_BIN)
  --json                 Machine-readable output for status

TEHarness downloads its built-in network client (${NET_CLIENT.version}, open-source, BSD-3-Clause) on the
first join, checks it against the SHA-256 fingerprints built into TEHarness before running it, and runs it
as you in userspace mode as a background service that starts when you sign in. It never changes a
Tailscale app you may already have. The join key is requested with this computer's Connect device
credential, used exactly once, and never printed or written anywhere. Devices on your network see only
your own devices.
`;

function parse(argv) {
  const out = { action: null, json: false, rest: [] };
  const value = flag => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value.`);
    argv.splice(i, 2);
    return v;
  };
  out.loginServer = value('--login-server');
  out.origin = value('--origin');
  out.tailscale = value('--tailscale');
  out.hostname = value('--hostname');
  const socks5 = value('--socks5');
  if (socks5 !== undefined) {
    const port = Number(socks5);
    if (!/^\d{1,5}$/.test(socks5) || port < 1024 || port > 65535) throw new Error('--socks5 needs a port number from 1024 to 65535.');
    out.socks5Port = port;
  }
  for (const token of argv) {
    if (token === '--help' || token === '-h') out.help = true;
    else if (token === '--json') out.json = true;
    else if (token === '--system-tailscale') out.systemTailscale = true;
    else if (!token.startsWith('-') && !out.action) out.action = token;
    else if (!token.startsWith('-') && out.action === 'nc') out.rest.push(token);
    else throw new Error(`Unknown option ${token}. Run \`teharness connect network --help\`.`);
  }
  return out;
}

/** One https origin, or http on a literal loopback address (tests and one-box self-hosting). */
function oneOrigin(valueText, label) {
  let url;
  try { url = new URL(String(valueText || '').replace(/\/+$/, '')); } catch { url = null; }
  const loopback = url && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      || url.username || url.password || (url.pathname !== '/' && url.pathname !== '')
      || url.search || url.hash) {
    throw new Error(`${label} must be one https:// origin (http:// only on this computer).`);
  }
  return url.origin;
}

/** True when the person asked for a Tailscale client that is already installed here. */
function wantsSystemClient(opts, env) {
  return Boolean(opts.systemTailscale || opts.tailscale || env.TEHARNESS_TAILSCALE_BIN);
}

/** Finds an installed Tailscale CLI without running anything (--system-tailscale only). */
export function findTailscale({ env = process.env, platform = process.platform, explicit } = {}) {
  const exists = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
  for (const configured of [explicit, env.TEHARNESS_TAILSCALE_BIN]) {
    if (configured) return exists(configured) ? configured : null;
  }
  const names = platform === 'win32' ? ['tailscale.exe', 'tailscale'] : ['tailscale'];
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const file = path.join(dir, name);
      if (exists(file)) return file;
    }
  }
  const wellKnown = platform === 'darwin'
    ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale']
    : platform === 'win32'
      ? [path.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')]
      : [];
  for (const file of wellKnown) if (exists(file)) return file;
  return null;
}

function systemClientMissingMessage() {
  return `--system-tailscale was given, but no Tailscale client was found on this computer.

Point at it with --tailscale <path> or TEHARNESS_TAILSCALE_BIN, or leave out --system-tailscale:
TEHarness has a built-in network client and needs nothing else installed.
`;
}

/** Replaces every occurrence of each secret with [redacted], so no output path can leak a key. */
export function redactSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) out = out.split(secret).join('[redacted]');
  }
  return out;
}

/** Runs an installed Tailscale CLI once (no shell). Collects output so callers can redact before showing. */
function runTailscale(bin, args, { timeoutMs = 120_000 } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: String(err.message || err), failedToStart: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => finish({ code: null, stdout, stderr: stderr || String(err.message || err), failedToStart: true }));
    child.on('close', code => finish({ code, stdout, stderr }));
  });
}

const serviceMessage = (body, fallback) => (typeof body?.message === 'string' && body.message.trim()
  ? body.message.trim().slice(0, 300) : fallback);

/**
 * Requests one single-use join key with the Device credential. Returns {joinKey, loginServer|null}.
 * On refusal returns {refused: '<message for the person>'} — the key never appears in any message.
 */
async function requestJoinKey({ origin, grant, fetchImpl = globalThis.fetch }) {
  let response;
  try {
    response = await fetchImpl(origin + JOIN_KEY_PATH, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: 'Device ' + grant.deviceToken,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ deviceId: grant.deviceId || null, name: grant.name || null }),
    });
  } catch {
    return { refused: 'Could not reach the Connect service. Check this computer\'s internet connection and try again.' };
  }
  let body = {};
  try { body = await response.json(); } catch { body = {}; }
  if (!body || typeof body !== 'object') body = {};
  if (response.status === 401) {
    return { refused: 'This computer\'s Connect credential is no longer accepted. Run `teharness connect` to connect it again.' };
  }
  if (response.status === 402 || response.status === 403) {
    return { refused: serviceMessage(body, 'Your ToolsEnabled plan does not include the private device network yet.') };
  }
  if (response.status !== 200 && response.status !== 201) {
    return { refused: serviceMessage(body, `The Connect service refused the join request (${response.status}).`) };
  }
  const joinKey = body.joinKey;
  if (typeof joinKey !== 'string' || !KEY_SHAPE.test(joinKey)) {
    return { refused: 'The Connect service answered without a usable join key. Try again in a moment.' };
  }
  let loginServer = null;
  if (body.loginServer !== undefined && body.loginServer !== null) {
    try { loginServer = oneOrigin(body.loginServer, 'The network login server'); } catch (err) {
      return { refused: err.message };
    }
  }
  return { joinKey, loginServer };
}

/**
 * Writes the single-use join key into a fresh 0700 temp directory / 0600 file so the key is
 * NEVER placed in child argv (invisible to `ps` and `/proc/<pid>/cmdline`). Always pair with
 * shredTempAuthKeyFile() in a finally block.
 */
export function writeTempAuthKeyFile(joinKey) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-net-'));
  try {
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'authkey');
    const buf = Buffer.from(String(joinKey) + '\n', 'utf8');
    const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
    const fd = fs.openSync(file, flags, 0o600);
    try {
      fs.writeSync(fd, buf, 0, buf.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
      buf.fill(0);
    }
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    return { dir, file, byteLen: buf.length };
  } catch (err) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

/** Overwrites the temp auth-key file with zeros, unlinks it, and removes its private temp dir. */
export function shredTempAuthKeyFile(handle) {
  if (!handle) return;
  try {
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const fd = fs.openSync(handle.file, fs.constants.O_RDWR | noFollow);
    try {
      const zeros = Buffer.alloc(Math.max(Number(handle.byteLen) || 0, 64), 0);
      fs.writeSync(fd, zeros, 0, zeros.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* file already removed or inaccessible */ }
  try { fs.unlinkSync(handle.file); } catch {}
  try { fs.rmSync(handle.dir, { recursive: true, force: true }); } catch {}
}

/** Shared start of `join`: the grant, the origin and the login-server override. */
function joinPreflight(opts, { stderr, env }) {
  const stateDir = connectStateDir(env);
  const grant = readGrant({ stateDir });
  if (!grant) {
    stderr.write('This computer is not connected to a ToolsEnabled account yet. Run `teharness connect` first, then `teharness connect network join`.\n');
    return null;
  }
  const origin = oneOrigin(opts.origin || env.TEHARNESS_CONNECT_ORIGIN || grant.origin, 'The account origin');
  if (origin !== grant.origin) {
    stderr.write(`This computer is connected to ${grant.origin}, not ${origin}. Run \`teharness connect --disconnect\` first to switch.\n`);
    return null;
  }
  const override = opts.loginServer || env.TEHARNESS_NET_LOGIN_SERVER || null;
  if (override) oneOrigin(override, 'The network login server');
  return { stateDir, grant, origin, override };
}

/** Requests the key, hands it to `up` through a 0600 file, and always shreds it. Returns {ok, run, secrets}. */
async function signInWithJoinKey({ grant, origin, override, stdout, stderr, runUp }) {
  stdout.write(`Requesting a single-use join key from ${origin} … (it is never shown or saved)\n`);
  const issued = await requestJoinKey({ origin, grant });
  if (issued.refused) {
    stderr.write(issued.refused + '\n');
    return { ok: false };
  }
  const loginServer = oneOrigin(override || issued.loginServer || DEFAULT_NET_LOGIN_SERVER, 'The network login server');
  const keyHandle = writeTempAuthKeyFile(issued.joinKey);
  const secrets = [issued.joinKey, grant.deviceToken, keyHandle.file];
  const onSignal = () => { shredTempAuthKeyFile(keyHandle); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let run;
  try {
    stdout.write(`Joining your private network at ${loginServer} …\n`);
    run = await runUp(loginServer, keyHandle.file);
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    shredTempAuthKeyFile(keyHandle);
  }
  return { ok: run.code === 0, run, secrets };
}

// ------------------------------------------------------------------------------------------------
// Built-in client (default)
// ------------------------------------------------------------------------------------------------

function netErrorMessage(err) {
  return err instanceof NetClientError ? err.message : `The network client could not be prepared: ${err.message}`;
}

async function joinBuiltIn(opts, { stdout, stderr, env }) {
  const pre = joinPreflight(opts, { stderr, env });
  if (!pre) return 1;
  const { stateDir, grant, origin, override } = pre;

  // 1. The verified client and its running service come first: a missing download, a fingerprint
  //    mismatch or a service that will not start must never burn a single-use key.
  let layout;
  try {
    ({ layout } = await ensureNetClient({
      stateDir, env,
      onDownload: ({ version, platform, bytes }) => stdout.write(
        `Getting the ToolsEnabled network client ${version} for ${platform} (${Math.round(bytes / 1e6)} MB, first time only) …\n`),
    }));
  } catch (err) {
    stderr.write(netErrorMessage(err) + '\n');
    return 1;
  }
  const previous = readNetConfig(layout);
  const config = { socks5Port: opts.socks5Port ?? previous?.socks5Port ?? null };
  const stateBefore = netServiceState(layout, { env });
  const configChanged = !previous || (previous.socks5Port ?? null) !== config.socks5Port || previous.version !== NET_CLIENT.version;
  let service = null;
  let installedNow = false;
  if (!stateBefore.active || configChanged) {
    try {
      writeNetConfig(layout, config);
      service = installNetService(layout, config, { env });
      installedNow = !stateBefore.installed;
    } catch (err) {
      stderr.write(netErrorMessage(err) + '\n');
      try { removeNetService(layout, { env }); } catch {}
      return 1;
    }
  }
  const ready = await waitForDaemon(layout, { timeoutMs: 45_000 });
  if (!ready) {
    stderr.write('The network client did not start. '
      + (stateBefore.kind === 'systemd' ? `Its log: \`journalctl --user -u ${layout.serviceId}.service\`.` : `Its log: ${layout.log}.`) + '\n');
    if (installedNow) removeNetService(layout, { env });
    return 1;
  }
  if (ready.BackendState === 'Running') {
    stdout.write('This computer is already on your private ToolsEnabled network.\n');
    return statusBuiltIn({ ...opts, json: false }, { stdout, stderr, env });
  }

  // 2. Only now: the single-use key.
  const signed = await signInWithJoinKey({
    grant, origin, override, stdout, stderr,
    runUp: (loginServer, keyFile) => {
      const args = ['up', `--login-server=${loginServer}`, `--auth-key=file:${keyFile}`, '--reset',
        '--accept-dns=false', '--timeout=90s'];
      if (opts.hostname) args.push(`--hostname=${opts.hostname}`);
      return runNetCli(layout, args, { timeoutMs: 120_000, env });
    },
  });
  if (!signed.ok) {
    if (signed.run) {
      const detail = redactSecrets((signed.run.stderr || signed.run.stdout || '').trim(), signed.secrets);
      if (signed.run.timedOut) stderr.write('The network client did not finish joining within 2 minutes.\n');
      else if (detail) stderr.write(detail + '\n');
      stderr.write('Joining failed. Run `teharness connect network join` to try again with a fresh key.\n');
    }
    if (installedNow) { removeNetService(layout, { env }); removeNetState(layout); }
    return 1;
  }
  const said = redactSecrets(signed.run.stdout.trim(), signed.secrets);
  if (said) stdout.write(said + '\n');
  const { parsed } = await netStatus(layout);
  const self = parsed?.Self && typeof parsed.Self === 'object' ? parsed.Self : {};
  const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.filter(ip => typeof ip === 'string') : [];
  stdout.write(`This computer is on your private ToolsEnabled network${grant.account ? ` (${grant.account})` : ''}`
    + `${ips.length ? ` as ${self.HostName || 'this computer'} — ${ips.join(', ')}` : ''}.\n`
    + `It stays on in the background (${service?.kind === 'systemd' ? `systemd --user ${service.name}`
      : service?.kind === 'launchd' ? `LaunchAgent ${service.name}`
        : service?.kind === 'task' ? `scheduled task "${service.name}"` : (service?.name || 'background service')}).\n`
    + (service?.note ? service.note + '\n' : '')
    + (config.socks5Port ? `SOCKS5 proxy to your devices: 127.0.0.1:${config.socks5Port}\n` : '')
    + 'Reach another device: ssh -o ProxyCommand="teharness connect network nc %h %p" <user>@<device-name>\n'
    + 'Check it any time with `teharness connect network status`.\n');
  return 0;
}

async function statusBuiltIn(opts, { stdout, stderr, env }) {
  const layout = netLayout({ stateDir: connectStateDir(env), env });
  let grant = null;
  try { grant = readGrant({ stateDir: connectStateDir(env) }); } catch { grant = null; }
  const base = { client: 'built-in', clientVersion: NET_CLIENT.version, account: grant?.account || null };
  let present;
  try { present = layout.pin && verifiedClient(layout); } catch (err) {
    if (opts.json) stdout.write(JSON.stringify({ ...base, available: false, joined: false, reason: 'client_unverified' }) + '\n');
    else stderr.write(netErrorMessage(err) + '\n');
    return 1;
  }
  if (!present) {
    if (opts.json) stdout.write(JSON.stringify({ ...base, available: false, joined: false, reason: layout.pin ? 'not_joined' : 'platform_unsupported' }) + '\n');
    else stdout.write('Private network: not set up on this computer. Run `teharness connect network join`.\n');
    return 1;
  }
  const service = netServiceState(layout, { env });
  const { parsed, run } = await netStatus(layout);
  if (!parsed) {
    if (opts.json) {
      stdout.write(JSON.stringify({ ...base, available: false, joined: false, reason: 'client_not_running', service }) + '\n');
    } else {
      const detail = redactSecrets((run.stderr || '').trim().split('\n').pop() || '', [grant?.deviceToken]);
      stderr.write(`The network client is not answering${detail ? ` (${detail})` : ''}. Run \`teharness connect network join\` to start it again.\n`);
    }
    return 1;
  }
  const backendState = parsed.BackendState;
  const joined = backendState === 'Running';
  const self = parsed.Self && typeof parsed.Self === 'object' ? parsed.Self : {};
  const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.filter(ip => typeof ip === 'string') : [];
  const peerList = parsed.Peer && typeof parsed.Peer === 'object' ? Object.values(parsed.Peer) : [];
  const devices = peerList.map(p => ({
    name: typeof p.HostName === 'string' ? p.HostName : null,
    ips: Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs.filter(ip => typeof ip === 'string') : [],
    online: p.Online === true,
    path: p.CurAddr ? 'direct' : (p.Relay ? `relay:${p.Relay}` : null),
  }));
  if (opts.json) {
    stdout.write(JSON.stringify({
      ...base, available: true, joined, backendState,
      hostName: typeof self.HostName === 'string' ? self.HostName : null,
      ips, peers: devices.length, devices, service,
    }) + '\n');
    return joined ? 0 : 1;
  }
  if (joined) {
    stdout.write(`Private network: joined${grant?.account ? ` (account ${grant.account})` : ''} — built-in client ${NET_CLIENT.version}.\n`
      + `  This computer: ${self.HostName || 'unnamed'}${ips.length ? ` — ${ips.join(', ')}` : ''}\n`
      + `  Your other devices visible here: ${devices.length}\n`
      + devices.map(d => `    ${d.name || 'unnamed'}${d.ips.length ? ` — ${d.ips.join(', ')}` : ''}${d.online ? '' : ' (offline)'}\n`).join('')
      + `  Background service: ${service.name || service.kind}${service.active ? ' (running)' : ' (not running)'}\n`);
    return 0;
  }
  stdout.write(`Private network: not joined (client state ${backendState}). Run \`teharness connect network join\`.\n`);
  return 1;
}

async function leaveBuiltIn(opts, { stdout, stderr, env }) {
  const layout = netLayout({ stateDir: connectStateDir(env), env });
  const service = netServiceState(layout, { env });
  const hasState = fs.existsSync(layout.root);
  if (!hasState && !service.installed) {
    stdout.write('This computer is not on the private network.\n');
    return 0;
  }
  let signedOut = false;
  let present = null;
  try { present = layout.pin ? verifiedClient(layout) : null; } catch { present = null; }
  if (present) {
    const { parsed } = await netStatus(layout);
    if (parsed && parsed.BackendState !== 'NeedsLogin' && parsed.BackendState !== 'NoState') {
      const run = await runNetCli(layout, ['logout'], { timeoutMs: 60_000, env });
      signedOut = run.code === 0;
    } else if (parsed) {
      signedOut = true; // never signed in
    }
  }
  removeNetService(layout, { env });
  removeNetState(layout);
  const after = netServiceState(layout, { env });
  if (after.installed || after.active || fs.existsSync(layout.root)) {
    stderr.write('The network service could not be removed completely. Try `teharness connect network leave` again.\n');
    return 1;
  }
  if (!signedOut) {
    stdout.write('Removed the network service and its state from this computer, but could not sign it out of the network first.\n'
      + 'Remove the device from your account\'s devices page so it no longer appears there.\n');
    return 1;
  }
  stdout.write('This computer left the private network; its background service and state were removed.\n'
    + 'Rejoining needs a fresh single-use key: `teharness connect network join`.\n');
  return 0;
}

function ncTarget(opts) {
  const [host, port, ...extra] = opts.rest;
  const portNumber = Number(port);
  if (!host || !HOST_SHAPE.test(host) || !/^\d{1,5}$/.test(port || '') || portNumber < 1 || portNumber > 65535 || extra.length) {
    throw new Error('Usage: teharness connect network nc <device> <port>');
  }
  return { host, port: String(portNumber) };
}

async function ncBuiltIn(opts, { stderr, env }) {
  const { host, port } = ncTarget(opts);
  const layout = netLayout({ stateDir: connectStateDir(env), env });
  let present;
  try { present = layout.pin && verifiedClient(layout); } catch (err) {
    stderr.write(netErrorMessage(err) + '\n');
    return 1;
  }
  if (!present) {
    stderr.write('This computer is not on your private network yet. Run `teharness connect network join` first.\n');
    return 1;
  }
  return runNetCliInherit(layout, ['nc', host, port], { env });
}

// ------------------------------------------------------------------------------------------------
// Installed Tailscale client (--system-tailscale): unchanged behaviour for power users
// ------------------------------------------------------------------------------------------------

async function joinSystem(opts, { stdout, stderr, env }) {
  const pre = joinPreflight(opts, { stderr, env });
  if (!pre) return 1;
  const { grant, origin, override } = pre;
  // Find the client before asking for a key: a missing client must never burn a single-use key.
  const bin = findTailscale({ env, explicit: opts.tailscale });
  if (!bin) {
    stderr.write(systemClientMissingMessage());
    return 1;
  }
  const signed = await signInWithJoinKey({
    grant, origin, override, stdout, stderr,
    runUp: (loginServer, keyFile) => {
      const args = ['up', `--login-server=${loginServer}`, `--auth-key=file:${keyFile}`];
      if (opts.hostname) args.push(`--hostname=${opts.hostname}`);
      return runTailscale(bin, args, { timeoutMs: 120_000 });
    },
  });
  if (!signed.ok) {
    if (signed.run) {
      const detail = redactSecrets((signed.run.stderr || signed.run.stdout || '').trim(), signed.secrets);
      if (signed.run.timedOut) stderr.write('The Tailscale client did not finish joining within 2 minutes.\n');
      else if (detail) stderr.write(detail + '\n');
      stderr.write('Joining failed. If this computer is signed in to another Tailscale network, run `teharness connect network leave --system-tailscale` and try again.\n');
    }
    return 1;
  }
  const said = redactSecrets(signed.run.stdout.trim(), signed.secrets);
  if (said) stdout.write(said + '\n');
  stdout.write(`This computer is on your private ToolsEnabled network${grant.account ? ` (${grant.account})` : ''}.\n`
    + 'Check it any time with `teharness connect network status --system-tailscale`.\n');
  return 0;
}

async function statusSystem(opts, { stdout, stderr, env }) {
  const bin = findTailscale({ env, explicit: opts.tailscale });
  let grant = null;
  try { grant = readGrant({ stateDir: connectStateDir(env) }); } catch { grant = null; }
  if (!bin) {
    if (opts.json) {
      stdout.write(JSON.stringify({ available: false, joined: false, reason: 'tailscale_not_installed', account: grant?.account || null }) + '\n');
    } else {
      stderr.write(systemClientMissingMessage());
    }
    return 1;
  }
  const run = await runTailscale(bin, ['status', '--json'], { timeoutMs: 15_000 });
  let parsed = null;
  if (run.code === 0) { try { parsed = JSON.parse(run.stdout); } catch { parsed = null; } }
  if (!parsed || typeof parsed !== 'object') {
    if (opts.json) {
      stdout.write(JSON.stringify({ available: false, joined: false, reason: 'tailscale_not_running', account: grant?.account || null }) + '\n');
    } else {
      const detail = redactSecrets((run.stderr || '').trim().split('\n').pop() || '', [grant?.deviceToken]);
      stderr.write(`The Tailscale client could not report a state${detail ? ` (${detail})` : ''}. Is its service running?\n`);
    }
    return 1;
  }
  const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState : 'Unknown';
  const joined = backendState === 'Running';
  const self = parsed.Self && typeof parsed.Self === 'object' ? parsed.Self : {};
  const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.filter(ip => typeof ip === 'string') : [];
  const peers = parsed.Peer && typeof parsed.Peer === 'object' ? Object.keys(parsed.Peer).length : 0;
  if (opts.json) {
    stdout.write(JSON.stringify({
      available: true, joined, backendState,
      hostName: typeof self.HostName === 'string' ? self.HostName : null,
      ips, peers, account: grant?.account || null,
    }) + '\n');
    return joined ? 0 : 1;
  }
  if (joined) {
    stdout.write(`Private network: joined${grant?.account ? ` (account ${grant.account})` : ''}.\n`
      + `  This computer: ${self.HostName || 'unnamed'}${ips.length ? ` — ${ips.join(', ')}` : ''}\n`
      + `  Your other devices visible here: ${peers}\n`);
    return 0;
  }
  stdout.write(`Private network: not joined (client state ${backendState}). Run \`teharness connect network join\`.\n`);
  return 1;
}

async function leaveSystem(opts, { stdout, stderr, env }) {
  const bin = findTailscale({ env, explicit: opts.tailscale });
  if (!bin) {
    stderr.write(systemClientMissingMessage());
    return 1;
  }
  let grant = null;
  try { grant = readGrant({ stateDir: connectStateDir(env) }); } catch { grant = null; }
  const run = await runTailscale(bin, ['logout'], { timeoutMs: 60_000 });
  if (run.code !== 0) {
    const detail = redactSecrets((run.stderr || run.stdout || '').trim(), [grant?.deviceToken]);
    stderr.write((run.timedOut ? 'The Tailscale client did not finish signing out within 1 minute.'
      : (detail || 'The Tailscale client could not sign out.')) + '\n');
    return 1;
  }
  stdout.write('This computer left the private network. Rejoining needs a fresh single-use key: `teharness connect network join`.\n'
    + 'You can also remove the device from your account\'s devices page at any time.\n');
  return 0;
}

async function ncSystem(opts, { stderr, env }) {
  const { host, port } = ncTarget(opts);
  const bin = findTailscale({ env, explicit: opts.tailscale });
  if (!bin) {
    stderr.write(systemClientMissingMessage());
    return 1;
  }
  return new Promise(resolve => {
    const child = spawn(bin, ['nc', host, port], { stdio: 'inherit' });
    child.on('error', () => resolve(1));
    child.on('close', code => resolve(code ?? 1));
  });
}

export async function runConnectNetworkCommand(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const opts = parse([...argv]);
  if (opts.help || !opts.action) { stdout.write(HELP); return opts.help ? 0 : 1; }
  if (opts.action !== 'nc' && opts.rest.length) throw new Error(`Unexpected argument ${opts.rest[0]}.`);
  if (opts.socks5Port !== undefined && opts.action !== 'join') throw new Error('--socks5 applies to `join` only.');
  const io = { stdout, stderr, env };
  const system = wantsSystemClient(opts, env);
  if (system && opts.socks5Port !== undefined) throw new Error('--socks5 applies to the built-in client only.');
  if (opts.action === 'join') return system ? joinSystem(opts, io) : joinBuiltIn(opts, io);
  if (opts.action === 'status') return system ? statusSystem(opts, io) : statusBuiltIn(opts, io);
  if (opts.action === 'leave') return system ? leaveSystem(opts, io) : leaveBuiltIn(opts, io);
  if (opts.action === 'nc') return system ? ncSystem(opts, io) : ncBuiltIn(opts, io);
  throw new Error(`Unknown subcommand \`${opts.action}\`. Run \`teharness connect network --help\`.`);
}

export const _test = {
  parse, oneOrigin, requestJoinKey, systemClientMissingMessage, JOIN_KEY_PATH, writeTempAuthKeyFile,
  shredTempAuthKeyFile, wantsSystemClient, ncTarget,
};
