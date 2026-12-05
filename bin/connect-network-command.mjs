/**
 * `teharness connect network` — this computer on your private ToolsEnabled device network.
 *
 * ToolsEnabled Connect runs a private WireGuard network for your account (net.toolsenabled.ai).
 * Your devices use the standard Tailscale client signed in to the ToolsEnabled network; no
 * Tailscale account is involved and devices of other accounts can never reach yours.
 *
 *   join    Asks the account service for a single-use join key (authenticated with this
 *           computer's existing Connect device credential, never a session) and runs
 *           `tailscale up --login-server=https://net.toolsenabled.ai --auth-key=file:<0600-temp>`.
 *           The key is single-use, expires after about an hour, and is NEVER printed or saved.
 *   status  Reports this computer's private-network state from the local Tailscale client.
 *   leave   Signs this computer out of the private network (`tailscale logout`).
 *
 * Account API (documented contract, device-credential authenticated):
 *   POST <origin>/api/connect/network/join-key   authorization: Device <deviceToken>
 *     -> 200 {"joinKey": "<single-use key>", "loginServer": "https://net.toolsenabled.ai",
 *             "expiresAtMs": 1765000000000}
 *   The key is requested only after the Tailscale client is found, so a missing client can
 *   never burn a single-use key.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { connectStateDir, readGrant } from '../server/lib/connect-pairing.mjs';

export const DEFAULT_NET_LOGIN_SERVER = 'https://net.toolsenabled.ai';
const JOIN_KEY_PATH = '/api/connect/network/join-key';
const KEY_SHAPE = /^[\x21-\x7E]{8,256}$/; // printable ASCII, no spaces: never logged, loosely validated

const HELP = `teharness connect network — your private ToolsEnabled device network (no Tailscale account)

Usage:
  teharness connect network join      Put this computer on your account's private network
  teharness connect network status    Show this computer's private-network state
  teharness connect network leave     Sign this computer out of the private network

Options:
  --login-server <url>   Coordination server (default: ${DEFAULT_NET_LOGIN_SERVER}, or TEHARNESS_NET_LOGIN_SERVER)
  --origin <https-url>   Account service for the join key (default: this computer's Connect origin)
  --tailscale <path>     Tailscale client to use (default: found on PATH, or TEHARNESS_TAILSCALE_BIN)
  --hostname <name>      Device name to register on the network (default: the client's own)
  --json                 Machine-readable output for status

The join key is requested with this computer's Connect device credential, used exactly once,
and never printed or written anywhere. Devices on your network see only your own devices.
`;

function parse(argv) {
  const out = { action: null, json: false };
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
  for (const token of argv) {
    if (token === '--help' || token === '-h') out.help = true;
    else if (token === '--json') out.json = true;
    else if (!token.startsWith('-') && !out.action) out.action = token;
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

/** Finds the stock Tailscale CLI without running anything. Returns an absolute path or null. */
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

function installMessage() {
  return `Tailscale is not installed on this computer (no \`tailscale\` command was found).

Your private ToolsEnabled network uses the standard Tailscale client, signed in to the
ToolsEnabled network — you do not need a Tailscale account. Install the client, then run
\`teharness connect network join\` again:

  Linux     https://tailscale.com/download/linux
  macOS     https://tailscale.com/download/macos
  Windows   https://tailscale.com/download/windows

If it is installed somewhere unusual, point at it with --tailscale <path> or TEHARNESS_TAILSCALE_BIN.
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

/** Runs the Tailscale CLI once (no shell). Collects output so callers can redact before showing. */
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

async function join(opts, { stdout, stderr, env }) {
  const stateDir = connectStateDir();
  const grant = readGrant({ stateDir });
  if (!grant) {
    stderr.write('This computer is not connected to a ToolsEnabled account yet. Run `teharness connect` first, then `teharness connect network join`.\n');
    return 1;
  }
  const origin = oneOrigin(opts.origin || env.TEHARNESS_CONNECT_ORIGIN || grant.origin, 'The account origin');
  if (origin !== grant.origin) {
    stderr.write(`This computer is connected to ${grant.origin}, not ${origin}. Run \`teharness connect --disconnect\` first to switch.\n`);
    return 1;
  }
  // Find the client before asking for a key: a missing client must never burn a single-use key.
  const bin = findTailscale({ env, explicit: opts.tailscale });
  if (!bin) {
    stderr.write(installMessage());
    return 1;
  }
  const override = opts.loginServer || env.TEHARNESS_NET_LOGIN_SERVER || null;
  if (override) oneOrigin(override, 'The network login server');

  stdout.write(`Requesting a single-use join key from ${origin} … (it is never shown or saved)\n`);
  const issued = await requestJoinKey({ origin, grant });
  if (issued.refused) {
    stderr.write(issued.refused + '\n');
    return 1;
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
    const args = ['up', `--login-server=${loginServer}`, `--auth-key=file:${keyHandle.file}`];
    if (opts.hostname) args.push(`--hostname=${opts.hostname}`);
    run = await runTailscale(bin, args, { timeoutMs: 120_000 });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    shredTempAuthKeyFile(keyHandle);
  }
  if (run.code !== 0) {
    const detail = redactSecrets((run.stderr || run.stdout || '').trim(), secrets);
    if (run.timedOut) stderr.write('The Tailscale client did not finish joining within 2 minutes.\n');
    else if (detail) stderr.write(detail + '\n');
    stderr.write('Joining failed. If this computer is signed in to another Tailscale network, run `teharness connect network leave` and try again.\n');
    return 1;
  }
  const said = redactSecrets(run.stdout.trim(), secrets);
  if (said) stdout.write(said + '\n');
  stdout.write(`This computer is on your private ToolsEnabled network${grant.account ? ` (${grant.account})` : ''}.\n`
    + 'Check it any time with `teharness connect network status`.\n');
  return 0;
}

async function status(opts, { stdout, stderr, env }) {
  const bin = findTailscale({ env, explicit: opts.tailscale });
  let grant = null;
  try { grant = readGrant({ stateDir: connectStateDir() }); } catch { grant = null; }
  if (!bin) {
    if (opts.json) {
      stdout.write(JSON.stringify({ available: false, joined: false, reason: 'tailscale_not_installed', account: grant?.account || null }) + '\n');
    } else {
      stderr.write(installMessage());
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

async function leave(opts, { stdout, stderr, env }) {
  const bin = findTailscale({ env, explicit: opts.tailscale });
  if (!bin) {
    stderr.write(installMessage());
    return 1;
  }
  let grant = null;
  try { grant = readGrant({ stateDir: connectStateDir() }); } catch { grant = null; }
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

export async function runConnectNetworkCommand(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const opts = parse([...argv]);
  if (opts.help || !opts.action) { stdout.write(HELP); return opts.help ? 0 : 1; }
  const io = { stdout, stderr, env };
  if (opts.action === 'join') return join(opts, io);
  if (opts.action === 'status') return status(opts, io);
  if (opts.action === 'leave') return leave(opts, io);
  throw new Error(`Unknown subcommand \`${opts.action}\`. Run \`teharness connect network --help\`.`);
}

export const _test = { parse, oneOrigin, requestJoinKey, installMessage, JOIN_KEY_PATH, writeTempAuthKeyFile, shredTempAuthKeyFile };
