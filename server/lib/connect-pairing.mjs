/**
 * connect-pairing.mjs — "Connect this computer" for TEHarness, on the existing ToolsEnabled Connect pairing.
 *
 * This is NOT a new protocol. It is a Node client for the device-code pairing toolsenabled.ai already
 * serves to the ToolsEnabled Connect helpers (RFC 8628 pattern, website lib/connect.mjs):
 *
 *   POST /api/connect/device/claim  {name, deviceId, publicKey}  -> 201 {claim:{code, pollToken, expiresAtMs, intervalSeconds}}
 *   (the person opens  <origin>/connect/?code=<code>  in a signed-in session and approves it)
 *   POST /api/connect/device/poll   {pollToken}                   -> {state:'pending'|'granted'|'declined', ...grant}
 *   POST /api/connect/device/poll   {pollToken, received:true}    -> acknowledges collection
 *
 * It keeps the helper's own files, byte-for-byte in shape, in the helper's own state folder
 * (TESI_CONNECT_STATE_DIR / ~/.local/share/tesi-connect, see connected-computers.mjs):
 *
 *   identity.json  {deviceId:'dev-'+sha256(publicKeyPem)[:24], name, privateKey, publicKey}   0600
 *   device.json    {deviceToken, origin, pairId, deviceId, account, name, claimedAtMs}         0600
 *
 * so a computer connected by the ToolsEnabled helper is already connected for TEHarness and the reverse.
 * The browser never sees the device credential; this computer never sees a session.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { effectiveUserHomeDir } from './state-migration.mjs';

const WIN_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function renameWithRetrySync(src, dest, attempts = 8, delayMs = 25) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      if (!retryable || i === attempts - 1) throw err;
      Atomics.wait(WIN_SLEEP_BUF, 0, 0, delayMs * (i + 1));
    }
  }
}

function tightenWindowsAclBestEffort(target) {
  if (process.platform !== 'win32') return;
  try {
    const user = process.env.USERDOMAIN && process.env.USERNAME
      ? `${process.env.USERDOMAIN}\${process.env.USERNAME}`
      : (process.env.USERNAME || '');
    if (!user) return;
    spawnSync('icacls.exe', [target, '/inheritance:r', '/grant:r', `${user}:(F)`, 'SYSTEM:(F)', 'Administrators:(F)'], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore',
    });
  } catch {}
}

export const DEFAULT_CONNECT_ORIGIN = 'https://toolsenabled.ai';
const DEVICE_TOKEN = /^dt_[A-Za-z0-9_-]{40,60}$/;
const PAIR_ID = /^pair-[0-9a-f]{32}$/;
const TESI_DEVICE_ID = /^dev-[0-9a-f]{24}$/;
const CODE = /^[A-Z0-9]{4,12}$/;
const POLL_TOKEN = /^pt_[A-Za-z0-9_-]{20,120}$/;

export class ConnectPairingError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ConnectPairingError';
    this.code = code;
  }
}
const fail = (code, message) => { throw new ConnectPairingError(code, message); };

export function connectStateDir(env = process.env, platform = process.platform) {
  const configured = env.TEHARNESS_CONNECT_STATE_DIR || env.TESI_CONNECT_STATE_DIR;
  if (configured) return configured;
  const home = effectiveUserHomeDir(env);
  const legacyAppDir = ['TE', 'SI'].join('');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', legacyAppDir, 'Connect');
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), legacyAppDir, 'Connect', 'state');
  }
  return path.join(home, '.local', 'share', 'tesi-connect');
}

/** One exact origin: https, or http on a literal loopback address (tests and self-hosting on one box). */
export function normalizeOrigin(value) {
  let url;
  try { url = new URL(String(value || '').replace(/\/+$/, '')); } catch { url = null; }
  const loopback = url && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      || url.username || url.password || (url.pathname !== '/' && url.pathname !== '')
      || url.search || url.hash) {
    fail('CONNECT_ORIGIN_INVALID', 'The account origin must be one https:// origin (http:// only on this computer).');
  }
  return url.origin;
}

/** The same atomic, owner-only write the helper uses (mkstemp + fsync + rename, dir 0700, file 0600). */
export function privateWrite(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink()) fail('CONNECT_STATE_UNSAFE', 'The Connect state folder cannot be a symbolic link.');
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  const tmp = path.join(dir, `.write-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    renameWithRetrySync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  else tightenWindowsAclBestEffort(file);
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    fail('CONNECT_STATE_UNREADABLE', `${path.basename(file)} could not be read; it was left untouched.`);
  }
}

export function cleanComputerName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return (name || 'This computer').slice(0, 80);
}

/** Connect device id from the public key exactly as the helper computes it: sha256 of the trimmed PEM. */
export function tesiDeviceIdFor(publicKeyPem) {
  return 'dev-' + crypto.createHash('sha256').update(publicKeyPem.trim()).digest('hex').slice(0, 24);
}

/** Reads this computer's identity, creating it once (Ed25519) when absent. Never rewrites a present one. */
export function ensureIdentity({ stateDir = connectStateDir(), name } = {}) {
  const file = path.join(stateDir, 'identity.json');
  const saved = readJsonFile(file);
  if (saved && saved.deviceId && saved.privateKey && saved.publicKey) {
    let key;
    try { key = crypto.createPrivateKey(saved.privateKey); } catch { key = null; }
    if (!key || key.asymmetricKeyType !== 'ed25519') fail('CONNECT_IDENTITY_INVALID', 'identity.json does not hold an Ed25519 key; it was left untouched.');
    return saved;
  }
  if (saved) fail('CONNECT_IDENTITY_INVALID', 'identity.json is incomplete; it was left untouched.');
  const pair = crypto.generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).trim();
  const identity = {
    deviceId: tesiDeviceIdFor(publicKey),
    name: cleanComputerName(name || os.hostname()),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey,
  };
  privateWrite(file, JSON.stringify(identity));
  return identity;
}

/** The saved grant, or null. A grant for another origin is reported, never used. */
export function readGrant({ stateDir = connectStateDir() } = {}) {
  const grant = readJsonFile(path.join(stateDir, 'device.json'));
  if (!grant) return null;
  if (!DEVICE_TOKEN.test(grant.deviceToken || '') || !PAIR_ID.test(grant.pairId || '')) {
    fail('CONNECT_GRANT_INVALID', 'device.json is not a readable Connect grant; it was left untouched.');
  }
  return grant;
}

export function approvalUrl(origin, code) {
  return `${origin}/connect/?code=${encodeURIComponent(code)}`;
}

async function postJson(fetchImpl, url, body, timeoutMs = 15_000) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    fail('CONNECT_UNREACHABLE', 'Could not reach the Connect service. Check this computer\'s internet connection and try again.');
  }
  let parsed = {};
  try { parsed = await response.json(); } catch { parsed = {}; }
  return { status: response.status, body: parsed && typeof parsed === 'object' ? parsed : {} };
}

const serviceMessage = (body, fallback) => (typeof body?.message === 'string' && body.message.trim()
  ? body.message.trim().slice(0, 300) : fallback);

/** Opens one claim. Returns {code, pollToken, expiresAtMs, intervalSeconds, approveUrl}. */
export async function startClaim({ origin = DEFAULT_CONNECT_ORIGIN, stateDir = connectStateDir(), name,
  fetchImpl = globalThis.fetch } = {}) {
  origin = normalizeOrigin(origin);
  const identity = ensureIdentity({ stateDir, name });
  const { status, body } = await postJson(fetchImpl, origin + '/api/connect/device/claim', {
    name: cleanComputerName(name || identity.name), deviceId: identity.deviceId, publicKey: identity.publicKey,
  });
  const claim = body.claim;
  if (status !== 201 || !claim || !CODE.test(claim.code || '') || !POLL_TOKEN.test(claim.pollToken || '')
      || !Number.isSafeInteger(claim.expiresAtMs)) {
    fail('CONNECT_CLAIM_REFUSED', serviceMessage(body, `Could not start the connection (${status}).`));
  }
  const intervalSeconds = Number.isSafeInteger(claim.intervalSeconds) && claim.intervalSeconds >= 1 && claim.intervalSeconds <= 30
    ? claim.intervalSeconds : 2;
  return { origin, code: claim.code, pollToken: claim.pollToken, expiresAtMs: claim.expiresAtMs, intervalSeconds,
    approveUrl: approvalUrl(origin, claim.code), deviceName: cleanComputerName(name || identity.name) };
}

/**
 * Polls one claim until the person approves or declines it, or it expires. On approval the grant is
 * written to device.json BEFORE the acknowledgement, so a lost ack never loses the credential.
 * Returns {state:'granted', grant} | {state:'declined'} | {state:'expired'}.
 */
export async function waitForApproval(claim, { stateDir = connectStateDir(), fetchImpl = globalThis.fetch,
  now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)), signal } = {}) {
  const origin = normalizeOrigin(claim.origin);
  let intervalMs = claim.intervalSeconds * 1000;
  while (now() < claim.expiresAtMs) {
    if (signal?.aborted) return { state: 'cancelled' };
    let reply;
    try {
      reply = await postJson(fetchImpl, origin + '/api/connect/device/poll', { pollToken: claim.pollToken });
    } catch (err) {
      if (err.code !== 'CONNECT_UNREACHABLE') throw err;
      await sleep(Math.min(intervalMs * 2, 10_000));
      continue;
    }
    const { status, body } = reply;
    if (status === 404 || status === 410) return { state: 'expired' };
    if (status === 429) { intervalMs = Math.min(intervalMs * 2, 10_000); await sleep(intervalMs); continue; }
    if (status === 200 && body.state === 'granted') {
      const device = body.device || {};
      if (!DEVICE_TOKEN.test(body.deviceToken || '') || !PAIR_ID.test(device.pairId || '')) {
        fail('CONNECT_GRANT_INVALID', 'The Connect service answered with an unreadable credential. Nothing was saved.');
      }
      const grant = {
        deviceToken: body.deviceToken,
        origin,
        pairId: device.pairId,
        deviceId: typeof device.deviceId === 'string' ? device.deviceId : null,
        account: typeof body.account?.email === 'string' ? body.account.email.replace(/[\x00-\x1f\x7f-\x9f]/g, '') : null,   // it is shown in a terminal
        name: cleanComputerName(device.name || claim.deviceName),
        claimedAtMs: now(),
      };
      privateWrite(path.join(stateDir, 'device.json'), JSON.stringify(grant));
      try { await postJson(fetchImpl, origin + '/api/connect/device/poll', { pollToken: claim.pollToken, received: true }); }
      catch { /* cleanup only: the server copy expires on its own short deadline */ }
      return { state: 'granted', grant };
    }
    if (status === 200 && (body.state === 'declined' || body.state === 'rejected')) return { state: 'declined' };
    if (status !== 200) fail('CONNECT_POLL_REFUSED', serviceMessage(body, `The Connect service refused the request (${status}).`));
    await sleep(intervalMs);
  }
  return { state: 'expired' };
}

/** Asks the service whether this computer's credential is still active. Never prints the token. */
export async function deviceStatus({ stateDir = connectStateDir(), fetchImpl = globalThis.fetch } = {}) {
  const grant = readGrant({ stateDir });
  if (!grant) return { status: 'unpaired' };
  let response;
  try {
    response = await fetchImpl(normalizeOrigin(grant.origin) + '/api/connect/device/status', {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Device ' + grant.deviceToken },
    });
  } catch {
    return { status: 'unavailable', name: grant.name, account: grant.account, origin: grant.origin };
  }
  const base = { name: grant.name, account: grant.account, origin: grant.origin, pairId: grant.pairId };
  if (response.status === 401) return { status: 'revoked', ...base };
  if (!response.ok) return { status: 'unavailable', ...base };
  let body = {};
  try { body = await response.json(); } catch { body = {}; }
  if (body.active !== true) return { status: 'unavailable', ...base };
  return { status: body.connected ? (body.paused ? 'paused' : 'connected') : 'paired', ...base };
}

/**
 * Forgets this computer's credential locally, the way the helper does: the file is renamed, never deleted,
 * so nothing is lost by mistake. Removing it from the account is the person's act on the website.
 */
export function forgetLocalGrant({ stateDir = connectStateDir(), now = () => Date.now() } = {}) {
  const file = path.join(stateDir, 'device.json');
  if (!fs.existsSync(file)) return { forgotten: false };
  const kept = path.join(stateDir, `device.revoked-${now()}.json`);
  fs.renameSync(file, kept);
  return { forgotten: true, kept };
}

export const _test = { TESI_DEVICE_ID, DEVICE_TOKEN, PAIR_ID };
