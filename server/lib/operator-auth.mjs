// Operator sign-in for a TEHarness hub.
//
// The hub API runs commands as the person who started it, so being on the same computer is not enough
// to use it: another OS account, or any other local program that can reach 127.0.0.1, could otherwise
// drive it. Every /api/* request therefore has to show one of:
//
//   * the operator token: a 256-bit secret in <stateDir>/operator-token (0600), sent by the terminal UI,
//     the CLI and other TEHarness programs as `Authorization: Bearer thop_...`;
//   * a browser session: the CLI asks the hub for a one-time sign-in code, opens `/?login=<code>`, and the
//     hub answers with an HttpOnly SameSite=Strict cookie (the approach Jupyter uses). The code works once
//     and expires after two minutes, so a URL left in browser history does not sign anyone in.
//
// What this does and does not stop:
//   * It stops other OS accounts: the token file and the hub registry are private to the hub's user.
//   * It does NOT stop a program running as the same OS user that can read the state folder. That includes
//     agents whose sandbox can read ~/.local/state (most of them): such a program can read operator-token
//     directly. Agents are not handed the token (it is removed from their environment), and the fenced
//     sandboxes that do not bind the state folder cannot read it, but the token is not a boundary between
//     the owner and their own unsandboxed programs.
//   * Browser cookies are scoped by host, not by port. The session cookie (named per port) is therefore
//     also sent to any other web server on 127.0.0.1 that the same browser visits, and that server could
//     replay it. Only open trusted local pages in the browser that is signed in to the hub, or sign out
//     (`POST /api/operator/logout`) when finished. Jupyter has the same property.
//
// Before a TEHarness program sends its token to a hub, it checks that the hub already holds that token:
// the hub answers a fresh random challenge with HMAC(token, challenge) at /health/operator-proof. A program
// that took over the port while the hub restarted can copy the public fingerprint but not that answer.
//
// Health (/health, /health/operator-proof) stays open. Worker run-token routes keep their own narrower
// checks. The TECI tool route accepts a per-lead TECI capability (see teciCapabilityToken) instead.
//
// Migration: an existing install keeps accepting requests that carry no credential for a limited time
// (mode "transition"), so terminal windows and browser tabs that were started by the previous release keep
// working while they are replaced. A wrong credential is always refused. The hub records which programs
// still call without a credential (`teharness auth status`), and switches to "required" at the deadline
// (checked on every request, not only at start-up) or when the operator runs `teharness auth enforce`.
// A new install starts in "required". Direct library use without an `operatorAuth` option (the test
// fixtures) gets "transition" with no deadline; no shipped entry point starts a hub that way.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { userStateDirectory } from './state-migration.mjs';

export const OPERATOR_TOKEN_FILE = 'operator-token';
export const OPERATOR_POLICY_FILE = 'operator-auth.json';
export const OPERATOR_SESSIONS_FILE = 'operator-sessions.json';
export const HUB_CREDENTIALS_FILE = 'hub-credentials.json';
export const OPERATOR_TOKEN_ENV = 'TEHARNESS_OPERATOR_TOKEN';
export const OPERATOR_AUTH_ENV = 'TEHARNESS_OPERATOR_AUTH';
export const OPERATOR_TOKEN_PATTERN = /^thop_[A-Za-z0-9_-]{43}$/;
export const OPERATOR_PROOF_PATH = '/health/operator-proof';
export const PROOF_NONCE_PATTERN = /^[A-Za-z0-9_-]{22,86}$/;
export const TECI_TOKEN_ENV = 'TEHARNESS_TECI_TOKEN';
export const TECI_TOKEN_HEADER = 'x-teharness-teci';
export const TECI_TOKEN_PATTERN = /^thteci_[A-Za-z0-9_-]{43}$/;
export const OFFLOAD_TOKEN_ENV = 'TEHARNESS_OFFLOAD_TOKEN';
export const OFFLOAD_TOKEN_HEADER = 'x-teharness-offload';
export const OFFLOAD_TOKEN_PATTERN = /^thoff_[A-Za-z0-9_-]{43}$/;
export const WORKSPACE_ADMIN_TOKEN_ENV = 'TEHARNESS_WORKSPACE_ADMIN_TOKEN';
export const WORKSPACE_ADMIN_TOKEN_HEADER = 'x-teharness-workspace-admin';
export const WORKSPACE_ADMIN_TOKEN_PATTERN = /^thwsadm_[A-Za-z0-9_-]{43}$/;
export const OPERATOR_MODES = Object.freeze(['required', 'transition']);
export const TRANSITION_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_IDLE_MS = 30 * DAY_MS;
const SESSION_MAX = 64;
const SESSION_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LOGIN_CODE_TTL_MS = 2 * 60 * 1000;
const LOGIN_CODE_MAX = 32;
const SESSION_TOUCH_MS = 10 * 60 * 1000;
const LEGACY_ROUTE_MAX = 24;

const sha256 = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

/** A short, non-secret identifier for a token, so a client can tell which hub a token belongs to. */
export function tokenFingerprint(token) {
  return sha256(`teharness-operator:${token}`).slice(0, 16);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** The hub's answer to a client's challenge: proves it holds `token` without revealing it. */
export function operatorProof(token, nonce) {
  return crypto.createHmac('sha256', String(token)).update(`teharness-operator-proof:v1:${nonce}`).digest('hex');
}

/**
 * A capability for one lead's TECI tool server: it authorizes only POST /api/teci/mcp-call for that lead,
 * the way a worker run token authorizes only that worker's commands. Derived from the operator token, so
 * it survives a hub restart and changes when the operator token is replaced.
 */
export function teciCapabilityToken(operatorToken, leadId) {
  const mac = crypto.createHmac('sha256', String(operatorToken)).update(`teharness-teci-mcp:v1:${String(leadId || '')}`).digest();
  return `thteci_${mac.toString('base64url')}`;
}

/**
 * A capability for one lead's Fleet attach proxy: authorizes only POST /api/offload/claim
 * and POST /api/offload/release for that lead to offload frontier Fleet turns to open local GPU slots.
 */
export function offloadCapabilityToken(operatorToken, leadId) {
  const mac = crypto.createHmac('sha256', String(operatorToken)).update(`teharness-offload:v1:${String(leadId || '')}`).digest();
  return `thoff_${mac.toString('base64url')}`;
}

/**
 * The workspace-admin credential: authorizes creating, changing, or removing TEHarness workspaces.
 * It is an independent random secret generated once per hub process and held only in hub memory —
 * never written to a file, and never derived from the operator token.
 * Owner programs fetch it from the hub over an operator-token-authenticated,
 * loopback-only endpoint (GET /api/operator/workspace-admin-token); run-token
 * workers and browser sessions never receive it, and remote callers are refused.
 * The enforced boundary is the operator-token file's OS-user boundary: a
 * same-UID full-access agent can read that file and fetch the credential, so
 * the gate stops remote callers, run-token workers, browser sessions, and
 * accidental creation — it does not by itself keep a same-UID full-access
 * agent from acting as an owner program.
 */
const workspaceAdminTokenByStateDir = new Map();

function workspaceAdminStateKey(stateDir) {
  const raw = String(stateDir || '');
  if (!raw) return '';
  try { return fs.realpathSync(raw); } catch { return path.resolve(raw); }
}

export function ensureWorkspaceAdminToken(stateDir) {
  const key = workspaceAdminStateKey(stateDir);
  const existing = workspaceAdminTokenByStateDir.get(key);
  if (existing && WORKSPACE_ADMIN_TOKEN_PATTERN.test(existing)) return existing;
  const token = `thwsadm_${crypto.randomBytes(32).toString('base64url')}`;
  workspaceAdminTokenByStateDir.set(key, token);
  return token;
}

export function loadWorkspaceAdminToken(stateDir) {
  const token = workspaceAdminTokenByStateDir.get(workspaceAdminStateKey(stateDir));
  return token && WORKSPACE_ADMIN_TOKEN_PATTERN.test(token) ? token : null;
}

/** The in-memory workspace-admin credential for a state dir, or null. In-process callers
 * (the hub itself, tests) use this; owner programs fetch it via fetchWorkspaceAdminToken. */
export function readWorkspaceAdminToken(stateDir) {
  return loadWorkspaceAdminToken(stateDir);
}

/** Fetch the hub's in-memory workspace-admin credential. Requires the operator token. */
export async function fetchWorkspaceAdminToken(baseUrl, operatorToken) {
  if (!baseUrl || !operatorToken) return null;
  try {
    const res = await fetch(`${String(baseUrl).replace(/\/$/, '')}/api/operator/workspace-admin-token`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
      // Never follow a redirect while carrying the operator token, and bound the wait.
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    return body && typeof body.token === 'string' && WORKSPACE_ADMIN_TOKEN_PATTERN.test(body.token) ? body.token : null;
  } catch {
    return null;
  }
}

/** Read a file that must belong to this OS user and be private to it (POSIX). */
export function readPrivateFile(file) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(file, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('OPERATOR_FILE_INVALID', `${file} is not a regular file.`);
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        fail('OPERATOR_FILE_NOT_PRIVATE', `${file} belongs to another OS user.`);
      }
      if (st.mode & 0o077) fail('OPERATOR_FILE_NOT_PRIVATE', `${file} can be read by other OS users.`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Write a private file atomically: a new 0600 file is renamed over the old one. */
export function writePrivateFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch { /* the new file was created 0600 */ }
  }
}

function readJsonPrivate(file) {
  try {
    return JSON.parse(readPrivateFile(file));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'OPERATOR_FILE_NOT_PRIVATE') throw err;
    return null;
  }
}

function newToken() {
  return `thop_${crypto.randomBytes(32).toString('base64url')}`;
}

/** The token in a state folder, or null. A token that other OS users could read is not returned. */
export function readOperatorToken(stateDir) {
  try {
    const value = readPrivateFile(path.join(stateDir, OPERATOR_TOKEN_FILE)).trim();
    return OPERATOR_TOKEN_PATTERN.test(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The hub's token, created on first use. A token file that other OS users could read, or that is not a
 * token, is replaced: anyone may already have copied it.
 */
export function ensureOperatorToken(stateDir) {
  const file = path.join(stateDir, OPERATOR_TOKEN_FILE);
  let reason = 'created';
  try {
    const value = readPrivateFile(file).trim();
    if (OPERATOR_TOKEN_PATTERN.test(value)) return { token: value, created: false, rotated: false };
    reason = 'invalid';
  } catch (err) {
    if (err.code === 'OPERATOR_FILE_NOT_PRIVATE') reason = 'not_private';
    else if (err.code === 'OPERATOR_FILE_INVALID') reason = 'invalid';
    else if (err.code !== 'ENOENT') throw err;
  }
  const token = newToken();
  writePrivateFile(file, `${token}\n`);
  return { token, created: reason === 'created', rotated: reason !== 'created', reason };
}

/**
 * The migration policy for a state folder. `freshState` means the hub found no saved state, so nothing
 * from a previous release can be running against it.
 */
export function resolveOperatorAuthPolicy(stateDir, { env = process.env, now = Date.now(), freshState = false } = {}) {
  const forced = String(env[OPERATOR_AUTH_ENV] || '').trim().toLowerCase();
  if (forced && !OPERATOR_MODES.includes(forced)) {
    fail('OPERATOR_AUTH_MODE_INVALID', `${OPERATOR_AUTH_ENV} must be "required" or "transition".`);
  }
  const file = path.join(stateDir, OPERATOR_POLICY_FILE);
  let policy = readJsonPrivate(file);
  let changed = false;
  if (!policy || typeof policy !== 'object' || !OPERATOR_MODES.includes(policy.mode)) {
    const at = new Date(now).toISOString();
    policy = freshState
      ? { version: 1, mode: 'required', createdAt: at, enforcedAt: at, enforcedBy: 'new-install' }
      : { version: 1, mode: 'transition', createdAt: at, transitionStartedAt: at,
        transitionUntil: new Date(now + TRANSITION_DAYS * DAY_MS).toISOString() };
    changed = true;
  }
  if (policy.mode === 'transition') {
    const until = Date.parse(policy.transitionUntil || '');
    if (!Number.isFinite(until) || now >= until) {
      policy = { ...policy, mode: 'required', enforcedAt: new Date(now).toISOString(), enforcedBy: 'deadline' };
      changed = true;
    }
  }
  if (changed) writePrivateFile(file, `${JSON.stringify(policy, null, 2)}\n`);
  if (forced) return { ...policy, mode: forced, source: 'env' };
  return { ...policy, source: 'policy' };
}

export function enforceOperatorAuthPolicy(stateDir, { now = Date.now(), by = 'operator' } = {}) {
  const file = path.join(stateDir, OPERATOR_POLICY_FILE);
  const previous = readJsonPrivate(file) || { version: 1 };
  const policy = { ...previous, version: 1, mode: 'required', enforcedAt: new Date(now).toISOString(), enforcedBy: by };
  writePrivateFile(file, `${JSON.stringify(policy, null, 2)}\n`);
  return policy;
}

// --- Where a client finds the token for a hub ---------------------------------------------------------

/** Per-user list of local hubs by port, so a CLI with another state folder can still find a hub's token. */
export function hubRegistryDir() {
  return path.join(userStateDirectory(), 'hubs');
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** Remove registry entries whose hub process has exited (a hub killed with SIGKILL cannot remove its own). */
export function pruneLocalHubRegistry({ dir = hubRegistryDir(), alive = processAlive } = {}) {
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!/^\d{1,5}\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    let entry = null;
    try { entry = readJsonPrivate(file); } catch { entry = null; }
    if (entry && alive(entry.pid)) continue;
    try { fs.unlinkSync(file); removed += 1; } catch { /* gone or not ours */ }
  }
  return removed;
}

export function registerLocalHub({ port, stateDir, fingerprint }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  pruneLocalHubRegistry();
  const file = path.join(hubRegistryDir(), `${port}.json`);
  writePrivateFile(file, `${JSON.stringify({ version: 1, port, stateDir, fingerprint, pid: process.pid,
    registeredAt: new Date().toISOString() })}\n`);
  return file;
}

export function unregisterLocalHub({ port, fingerprint }) {
  const file = path.join(hubRegistryDir(), `${port}.json`);
  const entry = readJsonPrivate(file);
  if (entry && entry.fingerprint === fingerprint && entry.pid === process.pid) {
    try { fs.unlinkSync(file); } catch { /* best effort */ }
  }
}

function registeredStateDir(port) {
  if (!Number.isInteger(port)) return null;
  try {
    const entry = readJsonPrivate(path.join(hubRegistryDir(), `${port}.json`));
    if (!entry || !processAlive(entry.pid)) return null;
    return typeof entry.stateDir === 'string' && path.isAbsolute(entry.stateDir) ? entry.stateDir : null;
  } catch {
    return null;
  }
}

/** The hub that runs on this state folder now: { port, pid, fingerprint }. Null when none does. */
export function runningHub(stateDir) {
  try {
    const folder = fs.realpathSync.native(stateDir);
    for (const name of fs.readdirSync(hubRegistryDir())) {
      const port = Number(/^(\d{1,5})\.json$/.exec(name)?.[1]);
      if (registeredStateDir(port) === folder) return readJsonPrivate(path.join(hubRegistryDir(), name));
    }
  } catch { /* none was registered yet */ }
  return null;
}

function isLoopbackHostname(hostname) {
  const name = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return name === 'localhost' || name === '::1' || /^127\./.test(name);
}

function urlPort(u) {
  return Number(u.port || (u.protocol === 'https:' ? 443 : 80));
}

/** Saved credentials for hubs this computer reaches through a tunnel (client side). */
export function readHubCredential(stateDir, key) {
  const data = readJsonPrivate(path.join(stateDir, HUB_CREDENTIALS_FILE));
  const entry = data?.hubs?.[key];
  return entry && OPERATOR_TOKEN_PATTERN.test(entry.token || '') ? entry.token : null;
}

export function saveHubCredential(stateDir, key, token) {
  if (!OPERATOR_TOKEN_PATTERN.test(token || '')) fail('OPERATOR_TOKEN_INVALID', 'Not a TEHarness operator token.');
  const file = path.join(stateDir, HUB_CREDENTIALS_FILE);
  let data = null;
  try { data = readJsonPrivate(file); } catch { data = null; }
  const hubs = data && typeof data.hubs === 'object' && data.hubs ? data.hubs : {};
  hubs[key] = { token, fingerprint: tokenFingerprint(token), savedAt: new Date().toISOString() };
  writePrivateFile(file, `${JSON.stringify({ version: 1, hubs }, null, 2)}\n`);
}

/**
 * The tokens this program could present to the hub at `baseUrl`, best first. Nothing is sent anywhere:
 * the caller compares fingerprints with the hub's /health answer before using one.
 */
export function candidateOperatorTokens(baseUrl, { stateDir = null, env = process.env, credentialKeys = [] } = {}) {
  const out = [];
  const add = (token, source) => {
    if (OPERATOR_TOKEN_PATTERN.test(token || '') && !out.some(row => row.token === token)) {
      out.push({ token, source, fingerprint: tokenFingerprint(token) });
    }
  };
  add(String(env?.[OPERATOR_TOKEN_ENV] || '').trim(), 'env');
  let u = null;
  try { u = new URL(baseUrl); } catch { u = null; }
  if (stateDir) {
    for (const key of [...credentialKeys, u?.origin].filter(Boolean)) add(readHubCredential(stateDir, key), `saved:${key}`);
  }
  if (u && isLoopbackHostname(u.hostname)) {
    if (stateDir) add(readOperatorToken(stateDir), 'state');
    const registered = registeredStateDir(urlPort(u));
    if (registered) add(readOperatorToken(registered), 'registry');
  }
  return out;
}

/** Pick the candidate whose fingerprint matches the hub's /health answer. */
export function chooseOperatorToken(candidates, health) {
  const auth = health?.operatorAuth;
  if (!auth || typeof auth.fingerprint !== 'string') return null;
  return candidates.find(row => row.fingerprint === auth.fingerprint) || null;
}

export function bearer(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/**
 * True only when the server at `baseUrl` proves it holds `token`: it must answer a fresh random challenge
 * with HMAC(token, challenge). Call this before sending the token anywhere; a program that grabbed the port
 * (for example while the hub restarted) can copy the public fingerprint but cannot answer.
 */
export async function verifyHubHoldsToken(baseUrl, token, { fetchImpl = globalThis.fetch, timeoutMs = 3000 } = {}) {
  if (!OPERATOR_TOKEN_PATTERN.test(token || '')) return false;
  try {
    const origin = new URL(baseUrl).origin;
    const nonce = crypto.randomBytes(32).toString('base64url');
    const res = await fetchImpl(`${origin}${OPERATOR_PROOF_PATH}?nonce=${nonce}`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    if (!res.ok) { await res.body?.cancel?.(); return false; }
    const data = await res.json();
    return typeof data?.proof === 'string' && /^[a-f0-9]{64}$/.test(data.proof) && safeEqual(data.proof, operatorProof(token, nonce));
  } catch {
    return false;
  }
}

/** chooseOperatorToken, then verifyHubHoldsToken: the token to send, or null. */
export async function chooseVerifiedOperatorToken(baseUrl, candidates, health, { fetchImpl = globalThis.fetch } = {}) {
  const chosen = chooseOperatorToken(candidates, health);
  if (!chosen) return null;
  return (await verifyHubHoldsToken(baseUrl, chosen.token, { fetchImpl })) ? chosen : null;
}

/**
 * Authorization headers for a TEHarness program calling the hub at `baseUrl`: reads the hub's /health
 * fingerprint, picks the matching readable token, and sends it only after the hub proves it holds it.
 * Empty for an older hub or when none fits.
 */
export async function hubAuthHeaders(baseUrl, { stateDir = null, env = process.env, fetchImpl = globalThis.fetch, credentialKeys = [] } = {}) {
  try {
    const origin = new URL(baseUrl).origin;
    const res = await fetchImpl(`${origin}/health`, { signal: AbortSignal.timeout(2000), redirect: 'manual' });
    if (!res.ok) { await res.body?.cancel?.(); return {}; }
    const health = await res.json();
    const chosen = await chooseVerifiedOperatorToken(baseUrl, candidateOperatorTokens(baseUrl, { stateDir, env, credentialKeys }), health, { fetchImpl });
    return bearer(chosen?.token);
  } catch {
    return {};
  }
}

// --- Server side --------------------------------------------------------------------------------------

function parseCookies(header) {
  const out = new Map();
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!out.has(name)) out.set(name, part.slice(eq + 1).trim());
  }
  return out;
}

export function operatorCookieName(port) {
  return `teharness_op_${Number.isInteger(port) && port > 0 ? port : 'hub'}`;
}

/**
 * The hub's gate. `mode` is "required" or "transition"; `policy` (optional) is the persisted migration
 * record from resolveOperatorAuthPolicy, written back when the operator enforces.
 */
export function createOperatorGate({ stateDir, mode = 'required', policy = null, register = false, now = () => Date.now(), log = () => {} } = {}) {
  if (!OPERATOR_MODES.includes(mode)) fail('OPERATOR_AUTH_MODE_INVALID', `Unknown operator sign-in mode "${mode}".`);
  const issued = ensureOperatorToken(stateDir);
  if (issued.rotated) log(`operator token replaced (${issued.reason}); TEHarness programs read the new one from ${OPERATOR_TOKEN_FILE}`);
  // Provision the independent workspace-admin credential at hub startup so the gate has a
  // stored credential to check against from the first request.
  ensureWorkspaceAdminToken(stateDir);
  const token = issued.token;
  const fingerprint = tokenFingerprint(token);
  const sessionsFile = path.join(stateDir, OPERATOR_SESSIONS_FILE);
  let currentMode = mode;
  let currentPolicy = policy;
  let port = null;
  const loginCodes = new Map(); // sha256(code) -> expiresAt
  const legacy = { count: 0, firstSeenAt: null, lastSeenAt: null, routes: new Map(), clients: new Map() };

  const sessions = new Map(); // sha256(sid) -> {createdAt, lastSeenAt}
  try {
    const saved = readJsonPrivate(sessionsFile);
    for (const row of Array.isArray(saved?.sessions) ? saved.sessions : []) {
      if (typeof row?.id === 'string' && /^[a-f0-9]{64}$/.test(row.id) && Number.isFinite(row.lastSeenAt)) {
        sessions.set(row.id, { createdAt: Number(row.createdAt) || row.lastSeenAt, lastSeenAt: row.lastSeenAt, admin: row.admin === true });
      }
    }
  } catch (err) {
    // A sessions file other users could read is dropped: every browser signs in again.
    log(`operator sessions reset (${err.code || err.message})`);
  }
  let sessionsDirty = false;
  const persistSessions = () => {
    const cutoff = now() - SESSION_IDLE_MS;
    for (const [id, row] of sessions) if (row.lastSeenAt < cutoff) sessions.delete(id);
    while (sessions.size > SESSION_MAX) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)[0];
      sessions.delete(oldest[0]);
    }
    const rows = [...sessions.entries()].map(([id, row]) => ({ id, ...row }));
    try {
      writePrivateFile(sessionsFile, `${JSON.stringify({ version: 1, sessions: rows })}\n`);
      sessionsDirty = false;
    } catch (err) {
      log(`operator sessions not saved (${err.code || err.message})`);
    }
  };

  function cookieName() {
    return operatorCookieName(port);
  }

  function presented(req) {
    const header = String(req.headers?.authorization || '');
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    const headerToken = match ? match[1] : null;
    const altToken = typeof req.headers?.['x-teharness-operator'] === 'string' ? req.headers['x-teharness-operator'].trim() : null;
    const cookie = parseCookies(req.headers?.cookie).get(cookieName()) || null;
    return { token: headerToken ?? altToken, cookie };
  }

  function sessionRow(sid) {
    if (!SESSION_PATTERN.test(sid || '')) return null;
    const row = sessions.get(sha256(sid));
    if (!row) return null;
    const at = now();
    if (row.lastSeenAt < at - SESSION_IDLE_MS) {
      sessions.delete(sha256(sid));
      sessionsDirty = true;
      return null;
    }
    return row;
  }

  function sessionValid(sid, touch = true) {
    const row = sessionRow(sid);
    if (!row) return false;
    const at = now();
    if (touch && at - row.lastSeenAt > SESSION_TOUCH_MS) {
      row.lastSeenAt = at;
      persistSessions();
    }
    return true;
  }

  function recordLegacy(req, pathname) {
    const at = new Date(now()).toISOString();
    legacy.count += 1;
    legacy.firstSeenAt ??= at;
    legacy.lastSeenAt = at;
    const route = `${String(req.method || 'GET').toUpperCase()} ${String(pathname).replace(/\/[A-Za-z0-9_-]{12,}(?=\/|$)/g, '/:id')}`;
    if (legacy.routes.has(route) || legacy.routes.size < LEGACY_ROUTE_MAX) legacy.routes.set(route, (legacy.routes.get(route) || 0) + 1);
    const browser = req.headers?.origin !== undefined || req.headers?.['sec-fetch-site'] !== undefined;
    const client = browser ? 'browser page' : String(req.headers?.['user-agent'] || 'program').slice(0, 80);
    if (legacy.clients.has(client) || legacy.clients.size < LEGACY_ROUTE_MAX) legacy.clients.set(client, (legacy.clients.get(client) || 0) + 1);
  }

  // The transition ends at its recorded deadline even while the hub keeps running.
  function applyDeadline() {
    if (currentMode !== 'transition' || !currentPolicy || currentPolicy.source === 'env') return;
    const until = Date.parse(currentPolicy.transitionUntil || '');
    if (!Number.isFinite(until) || now() < until) return;
    try {
      currentPolicy = { ...enforceOperatorAuthPolicy(stateDir, { now: now(), by: 'deadline' }), source: 'policy' };
    } catch (err) {
      log(`operator sign-in deadline reached but not saved (${err.code || err.message})`);
    }
    currentMode = 'required';
    log('operator sign-in transition ended at its deadline; every /api/* request now needs a credential');
  }

  /** Decide one /api/* request. */
  function check(req, pathname = '/api/') {
    applyDeadline();
    const { token: shown, cookie } = presented(req);
    if (shown !== null && shown !== undefined && shown !== '') {
      // A credential that is present but wrong is refused in every mode.
      if (OPERATOR_TOKEN_PATTERN.test(shown) && safeEqual(shown, token)) return { ok: true, via: 'token' };
      return { ok: false, status: 401, error: 'operator_auth_invalid' };
    }
    if (cookie && sessionValid(cookie)) {
      const row = sessionRow(cookie);
      return { ok: true, via: 'session', admin: row?.admin === true };
    }
    if (currentMode === 'transition') {
      recordLegacy(req, pathname);
      return { ok: true, via: 'legacy' };
    }
    return { ok: false, status: 401, error: cookie ? 'operator_session_expired' : 'operator_auth_required' };
  }

  function createLoginCode(admin = false) {
    const at = now();
    for (const [hash, entry] of loginCodes) if (entry.expires <= at) loginCodes.delete(hash);
    while (loginCodes.size >= LOGIN_CODE_MAX) loginCodes.delete(loginCodes.keys().next().value);
    const code = crypto.randomBytes(32).toString('base64url');
    loginCodes.set(sha256(code), { expires: at + LOGIN_CODE_TTL_MS, admin: admin === true });
    return { code, expiresInSec: Math.round(LOGIN_CODE_TTL_MS / 1000) };
  }

  /** Exchange a one-time code for a new browser session id, or null. */
  function redeemLoginCode(code) {
    if (typeof code !== 'string' || !SESSION_PATTERN.test(code)) return null;
    const hash = sha256(code);
    const entry = loginCodes.get(hash);
    loginCodes.delete(hash);
    if (!entry || entry.expires <= now()) return null;
    const sid = crypto.randomBytes(32).toString('base64url');
    const at = now();
    sessions.set(sha256(sid), { createdAt: at, lastSeenAt: at, admin: entry.admin === true });
    persistSessions();
    return sid;
  }

  /** A browser's sign-in, /?login=<one-time code>: a valid code becomes an HttpOnly SameSite=Strict session cookie. The code
   *  is removed from the address either way. False when the request carries none. */
  function signIn(req, res, url) {
    if (!['GET', 'HEAD'].includes(req.method) || url.pathname.startsWith('/api/') || !url.searchParams.has('login')) return false;
    const sid = redeemLoginCode(url.searchParams.get('login'));
    url.searchParams.delete('login');
    // Collapse leading slashes/backslashes so crafted paths like /.//evil.example/?login=x can never produce a protocol-relative redirect.
    const location = `/${url.pathname.replace(/^[\\/]+/, '')}${url.search}`;
    res.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...(sid ? { 'set-cookie': sessionCookie(sid) } : {}) });
    res.end();
    return true;
  }

  /** A new one-time address that signs a browser in. The session carries workspace-admin
   *  authority only when the minting request also presents the workspace-admin credential,
   *  so a browser session never derives admin authority from the operator token alone. */
  function loginLink(req) {
    const { code, expiresInSec } = createLoginCode(isWorkspaceAdmin(req));
    return { ok: true, code, expiresInSec, url: `http://${req.headers.host || `127.0.0.1:${port}`}/?login=${code}` };
  }

  function sessionCookie(sid) {
    return `${cookieName()}=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.round(SESSION_IDLE_MS / 1000)}`;
  }

  function clearedCookie() {
    return `${cookieName()}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  function hasValidSession(req) {
    const { cookie } = presented(req);
    return Boolean(cookie && sessionValid(cookie, false));
  }

  function revokeSession(req) {
    const { cookie } = presented(req);
    if (cookie && SESSION_PATTERN.test(cookie) && sessions.delete(sha256(cookie))) persistSessions();
  }

  /** The TECI capability for one lead (handed to that lead's TECI tool server in its environment). */
  function teciTokenFor(leadId) {
    return teciCapabilityToken(token, leadId);
  }

  /** True when `shown` is the TECI capability for `leadId`. */
  function checkTeciToken(shown, leadId) {
    return TECI_TOKEN_PATTERN.test(shown || '') && safeEqual(shown, teciCapabilityToken(token, leadId));
  }

  /** The Local GPU Offload capability for one lead (handed to that lead's Fleet attach proxy). */
  function offloadTokenFor(leadId) {
    return offloadCapabilityToken(token, leadId);
  }

  /** True when `shown` is the Local GPU Offload capability for `leadId`. */
  function checkOffloadToken(shown, leadId) {
    return OFFLOAD_TOKEN_PATTERN.test(shown || '') && safeEqual(shown, offloadCapabilityToken(token, leadId));
  }

  /** The workspace-admin credential for this hub (handed only to the operator's own programs). */
  function workspaceAdminTokenFor() {
    return ensureWorkspaceAdminToken(stateDir);
  }

  /** True when `shown` is this hub's workspace-admin credential. */
  function checkWorkspaceAdminToken(shown) {
    const expected = loadWorkspaceAdminToken(stateDir);
    return Boolean(expected) && WORKSPACE_ADMIN_TOKEN_PATTERN.test(shown || '') && safeEqual(shown, expected);
  }

  /** True when `req` presents the workspace-admin capability in its header. */
  function isWorkspaceAdmin(req) {
    return checkWorkspaceAdminToken(typeof req?.headers?.[WORKSPACE_ADMIN_TOKEN_HEADER] === 'string'
      ? req.headers[WORKSPACE_ADMIN_TOKEN_HEADER].trim() : '');
  }

  /** Answer for /health/operator-proof, or null for a malformed challenge. */
  function proofFor(nonce) {
    if (typeof nonce !== 'string' || !PROOF_NONCE_PATTERN.test(nonce)) return null;
    return { fingerprint, proof: operatorProof(token, nonce) };
  }

  function enforce(by = 'operator') {
    currentPolicy = enforceOperatorAuthPolicy(stateDir, { now: now(), by });
    currentMode = 'required';
    return status();
  }

  function status() {
    applyDeadline();
    return {
      mode: currentMode,
      fingerprint,
      transitionUntil: currentMode === 'transition' ? (currentPolicy?.transitionUntil || null) : null,
      enforcedAt: currentMode === 'required' ? (currentPolicy?.enforcedAt || null) : null,
      enforcedBy: currentMode === 'required' ? (currentPolicy?.enforcedBy || null) : null,
      source: currentPolicy?.source || 'option',
      sessions: sessions.size,
      legacy: {
        count: legacy.count,
        firstSeenAt: legacy.firstSeenAt,
        lastSeenAt: legacy.lastSeenAt,
        routes: Object.fromEntries([...legacy.routes.entries()].sort((a, b) => b[1] - a[1])),
        clients: Object.fromEntries([...legacy.clients.entries()].sort((a, b) => b[1] - a[1])),
      },
    };
  }

  /** What /health tells anyone: the mode, and a fingerprint so clients know which saved token fits. */
  function publicStatus() {
    applyDeadline();
    return { mode: currentMode, fingerprint };
  }

  function setPort(value) {
    port = Number.isInteger(value) && value > 0 ? value : null;
    if (port && register) {
      try { registerLocalHub({ port, stateDir, fingerprint }); } catch (err) { log(`hub registry not written (${err.code || err.message})`); }
    }
  }

  function close() {
    if (sessionsDirty) persistSessions();
    if (port && register) unregisterLocalHub({ port, fingerprint });
  }

  return Object.freeze({
    get mode() { return currentMode; },
    get port() { return port; },
    fingerprint,
    tokenForInternalUse: () => token,
    check, createLoginCode, redeemLoginCode, signIn, loginLink, sessionCookie, clearedCookie, hasValidSession, revokeSession,
    enforce, status, publicStatus, setPort, close, cookieName, teciTokenFor, checkTeciToken, offloadTokenFor, checkOffloadToken,
    workspaceAdminTokenFor, checkWorkspaceAdminToken, isWorkspaceAdmin, proofFor,
  });
}
