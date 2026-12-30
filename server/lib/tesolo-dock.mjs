/**
 * tesolo-dock.mjs — Bidirectional TESolo <-> TEHarness Session Join, Detach,
 * Dock-In, and Pop-Out Protocol (Section 5 of INTEROP-SPEC.md).
 *
 * Implements:
 *   - `GET /api/tesolo/sessions`
 *   - `POST /api/tesolo/join`
 *   - `POST /api/tesolo/detach`
 *   - `POST /api/tesolo/dock`
 *   - `POST /api/leads/:id/popout-tesolo` (and alias `POST /api/leads/:id/detach-teharness`)
 *
 * Zero GPU reload across pop-out and dock-back:
 *   - Pop-out writes `<TESOLO_HOME>/window-instances/win-<token>.json` + `<sid>.json`
 *     (`window_pid: 0, adopt_token: <token>`) and claims the handoff lease on Colab
 *     (`attach --window-id <token>`) or Desktop (`POST /internal/leases`, 120s TTL)
 *     BEFORE detaching/archiving the TEHarness lead (and never passes `--stop-if-last`).
 *   - Dock-in acquires TEHarness's GPU lease on Colab/Desktop BEFORE returning
 *     `{ ok: true, leadId, leadName, handoffLease: true }` and writes
 *     `active-windows/<sid>.docked.json` so standalone TESolo exits without tearing down the GPU.
 */
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { effectiveUserHomeDir, isIsolatedSeatPath } from './state-migration.mjs';
import {
  DEFAULT_DESKTOP_URL,
  DEFAULT_LOCAL_GPU_PORT,
  colabSlotUrl as defaultColabSlotUrl,
  resolveInstanceCatalog as defaultResolveInstanceCatalog,
} from './model-instances.mjs';
import { resetTesoloLeadContext } from './tesolo-runtime.mjs';
import {
  buildTesoloPopoutLaunch,
  launchTesoloTerminalWindow,
  mapTeharnessProviderToTesolo,
  mapTesoloProviderToTeharness,
  slotPortForNumber,
} from './tesolo-launcher.mjs';

const TESOLO_PROVIDER_BUCKETS = Object.freeze(['', 'codex', 'claude', 'gemini', 'grok']);

const PYTHON_SQLITE_HELPER = `
import hashlib, json, os, pathlib, sqlite3, stat, sys

op = sys.argv[1]
db_path = pathlib.Path(sys.argv[2])
payload = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}

SCHEMA = """
PRAGMA temp_store = MEMORY;
CREATE TABLE IF NOT EXISTS chats (
    domain TEXT, chat TEXT, parent TEXT, previous TEXT, PRIMARY KEY(domain, chat));
CREATE TABLE IF NOT EXISTS saved_chats (
    chat TEXT PRIMARY KEY, workspace TEXT NOT NULL, label TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS numbers (
    domain TEXT, kind TEXT, n INTEGER, PRIMARY KEY(domain, kind));
CREATE TABLE IF NOT EXISTS records (
    domain TEXT, kind TEXT, id TEXT, scope TEXT, chat TEXT, body TEXT, active INTEGER,
    PRIMARY KEY(domain, id));
CREATE TABLE IF NOT EXISTS goal_links (
    domain TEXT, task TEXT, request_id TEXT, PRIMARY KEY(domain, task));
"""

if op == "read":
    if not db_path.is_file():
        print(json.dumps({"saved_chats": {}, "chats": {}}))
        sys.exit(0)
    db = sqlite3.connect(str(db_path), timeout=3.0)
    try:
        saved = {}
        try:
            for row in db.execute("SELECT chat, workspace, label FROM saved_chats"):
                saved[str(row[0])] = {"workspace": str(row[1] or ""), "label": str(row[2] or "")}
        except sqlite3.Error:
            pass
        chats = {}
        try:
            for row in db.execute("SELECT domain, chat, parent FROM chats"):
                cid = str(row[1])
                chats.setdefault(cid, []).append({"domain": str(row[0] or ""), "parent": row[2]})
        except sqlite3.Error:
            pass
        print(json.dumps({"saved_chats": saved, "chats": chats}))
    finally:
        db.close()
elif op == "upsert":
    db_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(str(db_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        os.fchmod(fd, 0o600)
    finally:
        os.close(fd)
    sid = str(payload["sid"])
    cwd_raw = str(payload.get("cwd") or os.getcwd())
    try:
        resolved_cwd = str(pathlib.Path(cwd_raw).resolve())
    except OSError:
        resolved_cwd = os.path.abspath(cwd_raw)
    ws_hash = hashlib.sha256(os.fsencode(resolved_cwd)).hexdigest()
    label = str(payload.get("label") or "")
    route = payload.get("route") or ["local", None]
    domain = hashlib.sha256(json.dumps([resolved_cwd, *route]).encode("utf-8")).hexdigest()
    db = sqlite3.connect(str(db_path), timeout=3.0)
    try:
        db.executescript(SCHEMA)
        with db:
            db.execute(
                "INSERT INTO saved_chats(chat, workspace, label) VALUES(?, ?, ?) "
                "ON CONFLICT(chat) DO UPDATE SET workspace=excluded.workspace, label=excluded.label",
                (sid, ws_hash, label),
            )
            db.execute(
                "INSERT OR IGNORE INTO chats(domain, chat, parent, previous) VALUES(?, ?, NULL, NULL)",
                (domain, sid),
            )
        print(json.dumps({"ok": True, "workspaceHash": ws_hash, "domain": domain}))
    finally:
        db.close()
`;

export function resolveTesoloStateDir({ tesoloStateDir = null, env = process.env } = {}) {
  if (typeof tesoloStateDir === 'string' && tesoloStateDir.trim()) {
    return path.resolve(tesoloStateDir.trim());
  }
  const explicit = env?.TESOLO_STATE_DIR || env?.TESOLO_STATE_HOME;
  if (typeof explicit === 'string' && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  const xdgState = env?.XDG_STATE_HOME;
  if (typeof xdgState === 'string' && xdgState.trim() && !isIsolatedSeatPath(xdgState)) {
    return path.join(path.resolve(xdgState.trim()), 'tesolo');
  }
  const home = effectiveUserHomeDir(env) || os.homedir();
  return path.join(home, '.local', 'state', 'tesolo');
}

export function resolveHermesHome({ hermesHome = null, stateDir = null, env = process.env } = {}) {
  if (typeof hermesHome === 'string' && hermesHome.trim()) {
    return path.resolve(hermesHome.trim());
  }
  const explicit = env?.TESOLO_HOME;
  if (typeof explicit === 'string' && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  if (stateDir) {
    try {
      const cfgFile = path.join(path.resolve(stateDir), 'instance-runner.json');
      if (fs.existsSync(cfgFile)) {
        const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        if (typeof parsed?.hermesHome === 'string' && parsed.hermesHome.trim()) {
          return path.resolve(parsed.hermesHome.trim());
        }
        const args = Array.isArray(parsed?.argsPrefix) ? parsed.argsPrefix : [];
        const idx = args.indexOf('--hermes-home');
        if (idx >= 0 && typeof args[idx + 1] === 'string' && args[idx + 1].trim()) {
          return path.resolve(args[idx + 1].trim());
        }
      }
    } catch {}
  }
  const home = effectiveUserHomeDir(env) || os.homedir();
  return path.join(home, '.hermes');
}

function writePrivateFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600, flag: 'wx' });
  try {
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
  return targetPath;
}

const actionsSqliteCache = new Map();
function actionsSqliteFileSig(dbPath) {
  try {
    const st = fs.statSync(dbPath);
    let wal = '';
    try {
      const wst = fs.statSync(`${dbPath}-wal`);
      wal = `|${wst.mtimeMs}:${wst.size}`;
    } catch {}
    return `${st.mtimeMs}:${st.size}${wal}`;
  } catch {
    return null;
  }
}

export function warmActionsSqliteMetadata(dbPath) {
  if (!dbPath) return Promise.resolve(null);
  const sig = actionsSqliteFileSig(dbPath);
  if (!sig) return Promise.resolve(null);
  const hit = actionsSqliteCache.get(dbPath);
  if (hit && hit.sig === sig) return Promise.resolve(hit.value);
  return new Promise((resolve) => {
    execFile('python3', ['-I', '-c', PYTHON_SQLITE_HELPER, 'read', dbPath, '{}'], {
      encoding: 'utf8',
      timeout: 8_000,
      windowsHide: true,
    }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      try {
        const parsed = JSON.parse(String(stdout).trim());
        const value = {
          saved_chats: parsed?.saved_chats && typeof parsed.saved_chats === 'object' ? parsed.saved_chats : {},
          chats: parsed?.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
        };
        actionsSqliteCache.set(dbPath, { sig, value });
        return resolve(value);
      } catch {
        return resolve(null);
      }
    });
  });
}

export function readActionsSqliteMetadata(dbPath) {
  if (!dbPath) return { saved_chats: {}, chats: {} };
  const sig = actionsSqliteFileSig(dbPath);
  if (!sig) return { saved_chats: {}, chats: {} };
  const hit = actionsSqliteCache.get(dbPath);
  if (hit && hit.sig === sig) return hit.value;
  try {
    const res = spawnSync('python3', ['-I', '-c', PYTHON_SQLITE_HELPER, 'read', dbPath, '{}'], {
      encoding: 'utf8',
      timeout: 8_000,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return { saved_chats: {}, chats: {} };
    const parsed = JSON.parse(res.stdout.trim());
    const value = {
      saved_chats: parsed?.saved_chats && typeof parsed.saved_chats === 'object' ? parsed.saved_chats : {},
      chats: parsed?.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
    };
    actionsSqliteCache.set(dbPath, { sig, value });
    return value;
  } catch {
    return { saved_chats: {}, chats: {} };
  }
}

export function upsertActionsSqliteChat(dbPath, {
  sid,
  cwd,
  label = '',
  route = ['local', null],
} = {}) {
  const res = spawnSync(
    'python3',
    ['-I', '-c', PYTHON_SQLITE_HELPER, 'upsert', dbPath, JSON.stringify({ sid, cwd, label, route })],
    {
      encoding: 'utf8',
      timeout: 8_000,
      windowsHide: true,
    },
  );
  if (res.status !== 0) {
    const errText = String(res.stderr || res.error?.message || 'sqlite3 helper failed').trim();
    throw new Error(`Failed to update TESolo actions.sqlite3: ${errText}`);
  }
  try {
    return JSON.parse(String(res.stdout || '{}').trim());
  } catch {
    return { ok: true };
  }
}

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function generateTesoloSid() {
  return crypto.randomBytes(12).toString('hex');
}

export function normalizeTesoloSid(raw) {
  const s = String(raw || '').trim();
  if (/^[a-f0-9]{24}$/i.test(s)) return s.toLowerCase();
  if (/^[A-Za-z0-9_-]{6,64}$/.test(s)) return s;
  return null;
}

export function convertLeadMessagesToTesoloRows(messages = [], providerPointer = null) {
  const list = Array.isArray(messages) ? messages : [];
  const rows = [];
  let pendingUser = null;
  let pendingUserTime = null;
  let pendingAnswers = [];

  const flushPending = () => {
    if (pendingUser === null) return;
    const answerText = pendingAnswers.length > 0
      ? pendingAnswers.join('\n\n')
      : '(turn in progress when popped out to TESolo)';
    const row = {
      time: pendingUserTime || Math.floor(Date.now() / 1000),
      user: pendingUser,
      answer: answerText,
    };
    if (providerPointer && typeof providerPointer === 'object') {
      row.provider = providerPointer;
    }
    rows.push(row);
    pendingUser = null;
    pendingUserTime = null;
    pendingAnswers = [];
  };

  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    if (m.kind === 'instance_connected' && pendingUser === null && rows.length === 0) {
      continue;
    }
    const text = typeof m.text === 'string'
      ? m.text
      : (typeof m.content === 'string' ? m.content : '');
    const parsedTime = m.at ? Math.floor(Date.parse(m.at) / 1000) : NaN;
    const unixSec = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : Math.floor(Date.now() / 1000);

    if (m.role === 'user') {
      if (pendingUser !== null) {
        if (pendingAnswers.length === 0) {
          pendingUser = `${pendingUser}\n\n${text}`.trim();
        } else {
          flushPending();
          pendingUser = text;
          pendingUserTime = unixSec;
        }
      } else {
        pendingUser = text;
        pendingUserTime = unixSec;
      }
    } else if (m.role === 'assistant') {
      if (pendingUser === null) {
        if (text.trim()) {
          pendingUser = '[Session context]';
          pendingUserTime = unixSec;
          pendingAnswers.push(text);
        }
      } else if (text) {
        pendingAnswers.push(text);
      }
    }
  }
  flushPending();

  if (rows.length === 0) {
    const fallback = {
      time: Math.floor(Date.now() / 1000),
      user: '[Opened in TEHarness]',
      answer: 'Session handed off to standalone TESolo.',
    };
    if (providerPointer && typeof providerPointer === 'object') {
      fallback.provider = providerPointer;
    }
    rows.push(fallback);
  }
  return rows;
}

export function parseTesoloJsonlTranscript(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const messages = [];
  let lastProvider = null;
  let lastTime = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    const t = Number(row.time) || 0;
    if (t > lastTime) lastTime = t;
    const iso = t > 0 ? new Date(t * 1000).toISOString() : new Date().toISOString();
    if (row.provider && typeof row.provider === 'object') {
      lastProvider = row.provider;
    }
    if (typeof row.user === 'string' && typeof row.answer === 'string') {
      if (row.user === '[Opened in TEHarness]' && row.answer === 'Session handed off to standalone TESolo.') {
        continue;
      }
      messages.push({ role: 'user', text: row.user, at: iso });
      messages.push({ role: 'assistant', text: row.answer, at: iso });
    } else if ((row.role === 'user' || row.role === 'assistant') && typeof (row.content ?? row.text) === 'string') {
      messages.push({
        role: row.role,
        text: String(row.content ?? row.text),
        at: row.at || iso,
      });
    }
  }
  return {
    messages,
    messageCount: messages.length,
    lastProvider,
    lastTime,
  };
}

export function buildLeadMessagesFromTesolo(rawMessages = [], {
  provider = 'custom',
  providerLabel = 'TESolo',
  customProviderId = null,
  model = null,
  nowIso = () => new Date().toISOString(),
} = {}) {
  const out = [];
  for (const item of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.user === 'string' && typeof item.answer === 'string') {
      if (item.user === '[Opened in TEHarness]' && item.answer === 'Session handed off to standalone TESolo.') {
        continue;
      }
      const at = Number(item.time) > 0 ? new Date(Number(item.time) * 1000).toISOString() : nowIso();
      const replyId = `m_${crypto.randomBytes(4).toString('hex')}`;
      out.push({
        id: `m_${crypto.randomBytes(4).toString('hex')}`,
        role: 'user',
        text: item.user,
        at,
        replyId,
      });
      out.push({
        id: replyId,
        role: 'assistant',
        text: item.answer,
        at,
        completedAt: at,
        streaming: false,
        turnFailed: false,
        provider,
        providerLabel,
        ...(customProviderId ? { customProviderId } : {}),
        ...(model ? { model, modelId: model, modelLabel: model } : {}),
      });
    } else if (item.role === 'user' || item.role === 'assistant') {
      const text = typeof item.text === 'string'
        ? item.text
        : (typeof item.content === 'string' ? item.content : '');
      const at = typeof item.at === 'string' && item.at ? item.at : nowIso();
      const msg = {
        id: typeof item.id === 'string' && item.id ? item.id : `m_${crypto.randomBytes(4).toString('hex')}`,
        role: item.role,
        text,
        at,
      };
      if (item.role === 'assistant') {
        msg.completedAt = item.completedAt || at;
        msg.streaming = false;
        msg.turnFailed = false;
        msg.provider = provider;
        msg.providerLabel = providerLabel;
        if (customProviderId) msg.customProviderId = customProviderId;
        if (model) {
          msg.model = model;
          msg.modelId = model;
          msg.modelLabel = model;
        }
      }
      out.push(msg);
    }
  }
  return out;
}

function normalizeDesktopEndpointKey(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const p = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host}${p}`.toLowerCase();
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase();
  }
}

export function defaultDesktopLeaseOwner() {
  try {
    const shortHost = String(os.hostname() || '').split('.')[0].trim();
    return `teharness@${shortHost || 'local'}`;
  } catch {
    return 'teharness@local';
  }
}

export function collectDesktopLeaseEntries({
  leads = [],
  activeRuns = null,
  customProviders = [],
  desktopEndpointUrl = DEFAULT_DESKTOP_URL,
  extraLeases = [],
  pid = process.pid,
} = {}) {
  const targetEndpoint = normalizeDesktopEndpointKey(desktopEndpointUrl || DEFAULT_DESKTOP_URL);
  const cpById = new Map();
  for (const cp of Array.isArray(customProviders) ? customProviders : []) {
    if (cp && cp.id) cpById.set(String(cp.id), cp);
  }
  const byId = new Map();
  const pidStr = Number.isFinite(Number(pid)) && Number(pid) > 0 ? String(Math.trunc(Number(pid))) : '';

  for (const l of Array.isArray(leads) ? leads : []) {
    if (!l || l.twinOf || l.archived || !l.id) continue;
    const mi = l.modelInstance;
    let isDesktop = false;
    let presetId = null;

    if (mi && typeof mi === 'object') {
      if (mi.detached || mi.managedId) continue;
      const targetStr = String(mi.target || '').trim().toLowerCase();
      const slotDesktop = targetStr === 'desktop' || mi.slot === 0 || mi.slot === null;
      const localLead = l.provider === 'custom' || Boolean(l.customProviderId);
      if (slotDesktop && localLead) {
        isDesktop = true;
        presetId = mi.presetId || null;
      }
    } else if (targetEndpoint && l.provider === 'custom' && l.customProviderId) {
      const cp = cpById.get(String(l.customProviderId));
      if (cp && cp.kind !== 'custom-cli' && normalizeDesktopEndpointKey(cp.baseUrl) === targetEndpoint) {
        isDesktop = true;
      }
    }

    if (!isDesktop) continue;
    const lid = String(l.id).trim().slice(0, 96);
    if (!lid) continue;
    const isWorking = Boolean(activeRuns && typeof activeRuns.has === 'function' && activeRuns.has(l.id));
    byId.set(lid, {
      id: lid,
      kind: 'teharness',
      pid: pidStr,
      preset_id: presetId ? String(presetId).slice(0, 64) : null,
      label: String(l.name || l.id).trim().slice(0, 96),
      status: isWorking ? 'working' : String(l.status || 'ready').slice(0, 24),
    });
  }

  for (const extra of Array.isArray(extraLeases) ? extraLeases : []) {
    if (!extra || typeof extra !== 'object') continue;
    const lid = String(extra.id || extra.lease_id || '').trim().slice(0, 96);
    if (!lid) continue;
    byId.set(lid, {
      id: lid,
      kind: String(extra.kind || 'teharness').slice(0, 32),
      pid: extra.pid != null ? String(extra.pid) : pidStr,
      preset_id: extra.preset_id ? String(extra.preset_id).slice(0, 64) : null,
      label: String(extra.label || lid).trim().slice(0, 96),
      status: extra.status ? String(extra.status).slice(0, 24) : 'ready',
    });
  }

  return [...byId.values()].slice(0, 64);
}

function normalizeDesktopLeaseBody(payload) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const owner = String(src.owner || defaultDesktopLeaseOwner()).trim().slice(0, 64) || defaultDesktopLeaseOwner();
  const rawTtl = Number(src.ttl_s ?? src.ttl_sec ?? src.ttlSeconds ?? 90);
  const ttl_s = Number.isFinite(rawTtl) && rawTtl > 0 ? Math.max(5, Math.min(900, rawTtl)) : 90;
  let leases;
  if (Array.isArray(src.leases)) {
    leases = src.leases
      .filter((x) => x && typeof x === 'object' && String(x.id || x.lease_id || '').trim())
      .map((x) => ({
        id: String(x.id || x.lease_id).trim().slice(0, 96),
        kind: String(x.kind || owner.split('@')[0] || 'teharness').slice(0, 32),
        pid: x.pid != null ? String(x.pid) : '',
        preset_id: x.preset_id ? String(x.preset_id).slice(0, 64) : null,
        label: String(x.label || x.id || x.lease_id || '').trim().slice(0, 96),
        status: x.status ? String(x.status).slice(0, 24) : null,
      }))
      .slice(0, 64);
  } else if (src.lease_id || src.id) {
    const lid = String(src.lease_id || src.id).trim().slice(0, 96);
    leases = lid ? [{
      id: lid,
      kind: String(src.kind || owner.split('@')[0] || 'teharness').slice(0, 32),
      pid: src.pid != null ? String(src.pid) : '',
      preset_id: src.preset_id ? String(src.preset_id).slice(0, 64) : null,
      label: String(src.label || lid).trim().slice(0, 96),
      status: src.status ? String(src.status).slice(0, 24) : null,
    }] : [];
  } else {
    leases = [];
  }
  return { owner, leases, ttl_s };
}

export async function publishDesktopInternalLease(desktopEndpointUrl, payload, {
  fetchImpl = fetch,
  timeoutMs = 3_500,
} = {}) {
  const raw = String(desktopEndpointUrl || DEFAULT_DESKTOP_URL).trim();
  let origin;
  try {
    origin = new URL(raw).origin;
  } catch {
    origin = `http://127.0.0.1:${DEFAULT_LOCAL_GPU_PORT}`;
  }
  const normalized = normalizeDesktopLeaseBody(payload);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${origin}/internal/leases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(normalized),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: Boolean(res?.ok), status: res?.status || 0, data, payload: normalized };
  } catch {
    return { ok: false, offline: true, payload: normalized };
  } finally {
    clearTimeout(timer);
  }
}

export function createDesktopLeasePublisher({
  getState,
  activeRuns = null,
  getCustomProviders = null,
  getDesktopBaseUrl = () => DEFAULT_DESKTOP_URL,
  fetchImpl = fetch,
  intervalMs = 20_000,
  ttlSeconds = 90,
  timeoutMs = 3_500,
  owner = defaultDesktopLeaseOwner(),
  enabled = true,
  pid = process.pid,
} = {}) {
  let timer = null;
  let stopped = false;
  let lastPublishedCount = 0;
  let lastOkAt = 0;
  const checkEnabled = () => (typeof enabled === 'function' ? Boolean(enabled()) : Boolean(enabled));

  async function publishNow({
    extraLeases = [],
    ttlSeconds: overrideTtl = null,
    force = false,
    desktopEndpointUrl = null,
  } = {}) {
    if (!checkEnabled() && !force) {
      return { ok: true, skipped: true, disabled: true, count: 0 };
    }
    const state = typeof getState === 'function' ? getState() : null;
    const leads = Array.isArray(state?.leads) ? state.leads : [];
    const customProviders = typeof getCustomProviders === 'function' ? (getCustomProviders() || []) : [];
    const endpoint = String(
      desktopEndpointUrl
      || (typeof getDesktopBaseUrl === 'function' ? getDesktopBaseUrl() : null)
      || DEFAULT_DESKTOP_URL,
    ).trim() || DEFAULT_DESKTOP_URL;

    const leases = collectDesktopLeaseEntries({
      leads,
      activeRuns,
      customProviders,
      desktopEndpointUrl: endpoint,
      extraLeases,
      pid,
    });

    if (leases.length === 0 && lastPublishedCount === 0 && !force) {
      return { ok: true, skipped: true, count: 0 };
    }

    const effTtl = Number.isFinite(Number(overrideTtl)) && Number(overrideTtl) > 0
      ? Number(overrideTtl)
      : ttlSeconds;
    const res = await publishDesktopInternalLease(
      endpoint,
      { owner, leases, ttl_s: effTtl },
      { fetchImpl, timeoutMs },
    );
    if (res.ok) {
      lastPublishedCount = leases.length;
      lastOkAt = Date.now();
    } else if (leases.length > 0) {
      // Keep non-zero so subsequent heartbeats retry as soon as Desktop comes online.
      lastPublishedCount = leases.length;
    }
    return { ...res, count: leases.length };
  }

  function start() {
    if (!checkEnabled()) return;
    stopped = false;
    void publishNow().catch(() => {});
    if (timer) return;
    const ms = Math.max(250, Number(intervalMs) || 20_000);
    timer = setInterval(() => {
      if (stopped) return;
      void publishNow().catch(() => {});
    }, ms);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    owner,
    publishNow,
    start,
    stop,
    get lastOkAt() { return lastOkAt; },
    get lastPublishedCount() { return lastPublishedCount; },
  };
}

export function listTesoloSessionsOnDisk({
  tesoloStateDir,
  hermesHome,
  linkedLeads = [],
} = {}) {
  const sqliteMeta = readActionsSqliteMetadata(path.join(tesoloStateDir, 'actions.sqlite3'));
  const savedMeta = sqliteMeta.saved_chats || {};
  const bySid = new Map();
  const linkedBySid = new Map();
  for (const l of Array.isArray(linkedLeads) ? linkedLeads : []) {
    if (l?.tesoloLink?.sid && !l.archived) {
      linkedBySid.set(String(l.tesoloLink.sid), l.id);
    }
  }

  // 1. Scan chats/**/*.jsonl
  const chatsDir = path.join(tesoloStateDir, 'chats');
  for (const bucket of TESOLO_PROVIDER_BUCKETS) {
    const dir = bucket ? path.join(chatsDir, bucket) : chatsDir;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
      if (ent.name === 'contract-events.jsonl') continue;
      const sid = normalizeTesoloSid(ent.name.slice(0, -6));
      if (!sid) continue;
      const fullPath = path.join(dir, ent.name);
      let st;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      const parsed = parseTesoloJsonlTranscript(fullPath);
      const ptr = parsed?.lastProvider || null;
      const tesoloProv = bucket || ptr?.name || null;
      const provider = mapTesoloProviderToTeharness(tesoloProv);
      const dbRow = savedMeta[sid] || null;
      const firstUser = parsed?.messages?.find((m) => m.role === 'user')?.text || '';
      const fallbackTitle = firstUser.replace(/\s+/g, ' ').trim().slice(0, 60);
      bySid.set(sid, {
        sid,
        title: dbRow?.label || fallbackTitle || `TESolo ${sid.slice(0, 8)}`,
        label: dbRow?.label || '',
        active: false,
        pid: null,
        provider,
        tesoloProvider: tesoloProv,
        model: ptr?.model || null,
        effort: ptr?.effort || null,
        threadId: ptr?.thread || null,
        cwd: null,
        workspaceHash: dbRow?.workspace || null,
        messageCount: parsed?.messageCount || 0,
        updatedAt: new Date(st.mtimeMs).toISOString(),
        updatedAtMs: st.mtimeMs,
        chatPath: fullPath,
        windowInstance: null,
        linkedLeadId: linkedBySid.get(sid) || null,
      });
    }
  }

  // 2. Scan active-windows/*.json (skip *.docked.json)
  const activeDir = path.join(tesoloStateDir, 'active-windows');
  let activeEntries = [];
  try {
    activeEntries = fs.readdirSync(activeDir, { withFileTypes: true });
  } catch {}
  for (const ent of activeEntries) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.endsWith('.docked.json')) continue;
    const rawSid = ent.name.slice(0, -5);
    const sid = normalizeTesoloSid(rawSid);
    if (!sid) continue;
    const fullPath = path.join(activeDir, ent.name);
    let rec;
    let st;
    try {
      st = fs.statSync(fullPath);
      rec = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    const pid = Number(rec.pid || rec.window_pid) || null;
    const alive = rec.alive === true || (pid ? isProcessAlive(pid) : false);
    const existing = bySid.get(sid);
    const tesoloProv = rec.tesoloProvider || rec.provider || existing?.tesoloProvider || null;
    const provider = rec.teharnessProvider || (tesoloProv ? mapTesoloProviderToTeharness(tesoloProv) : (existing?.provider || 'custom'));
    const dbRow = savedMeta[sid] || null;
    const title = rec.title || rec.label || dbRow?.label || existing?.title || `TESolo ${sid.slice(0, 8)}`;
    const inlineTopLevelWin = (rec.slot !== undefined && rec.slot !== null) || rec.windowToken
      ? {
          ...(rec.slot !== undefined && rec.slot !== null ? { slot: rec.slot } : {}),
          ...(rec.port !== undefined && rec.port !== null ? { port: rec.port } : {}),
          ...(rec.target ? { target: rec.target } : {}),
          ...(rec.windowToken ? { window_token: rec.windowToken } : {}),
          ...(rec.allocationId ? { allocation_id: rec.allocationId } : {}),
          ...(rec.endpoint ? { endpoint_url: rec.endpoint } : {}),
          ...(rec.model ? { model: rec.model, model_id: rec.model } : {}),
        }
      : null;
    bySid.set(sid, {
      ...(existing || {
        sid,
        messageCount: 0,
        chatPath: null,
        workspaceHash: dbRow?.workspace || null,
      }),
      title,
      label: rec.label || dbRow?.label || existing?.label || '',
      active: alive,
      pid: alive ? pid : (pid || null),
      provider,
      tesoloProvider: tesoloProv,
      model: rec.model || existing?.model || null,
      effort: rec.effort || existing?.effort || null,
      threadId: rec.threadId || rec.thread || rec.providerSession?.thread || existing?.threadId || null,
      cwd: rec.cwd || rec.workspace || existing?.cwd || null,
      updatedAt: new Date(Math.max(st.mtimeMs, existing?.updatedAtMs || 0)).toISOString(),
      updatedAtMs: Math.max(st.mtimeMs, existing?.updatedAtMs || 0),
      windowInstance: rec.windowInstance || rec.instance || inlineTopLevelWin || existing?.windowInstance || null,
      linkedLeadId: linkedBySid.get(sid) || existing?.linkedLeadId || null,
    });
  }

  // 3. Enrich with <hermesHome>/window-instances/<sid>.json or win-<token>.json when present
  if (hermesHome) {
    const winInstDir = path.join(hermesHome, 'window-instances');
    for (const [sid, session] of bySid.entries()) {
      const tok = session.windowInstance?.adopt_token || session.windowInstance?.window_token || null;
      if (tok && typeof tok === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(tok)) {
        const winTokenFile = path.join(winInstDir, `win-${tok}.json`);
        try {
          if (fs.existsSync(winTokenFile)) {
            const wrec = JSON.parse(fs.readFileSync(winTokenFile, 'utf8'));
            if (wrec && typeof wrec === 'object') {
              session.windowInstance = { ...session.windowInstance, ...wrec };
              if (!session.model && (wrec.model_id || wrec.model)) {
                session.model = wrec.model_id || wrec.model;
              }
              continue;
            }
          }
        } catch {}
      }
      if (session.windowInstance) continue;
      const sidWinFile = path.join(winInstDir, `${sid}.json`);
      try {
        if (fs.existsSync(sidWinFile)) {
          const wrec = JSON.parse(fs.readFileSync(sidWinFile, 'utf8'));
          if (wrec && typeof wrec === 'object') {
            session.windowInstance = wrec;
            if (!session.model && (wrec.model_id || wrec.model)) {
              session.model = wrec.model_id || wrec.model;
            }
          }
        }
      } catch {}
    }
  }

  return [...bySid.values()]
    .sort((a, b) => (b.active !== a.active ? (b.active ? 1 : -1) : (b.updatedAtMs - a.updatedAtMs)))
    .map(({ updatedAtMs: _ignore, ...rest }) => rest);
}

function buildFallbackWindowFromPayload(body) {
  if (!body || typeof body !== 'object') return null;
  const hasSlot = body.slot !== undefined && body.slot !== null && body.slot !== '';
  const hasToken = typeof body.windowToken === 'string' && body.windowToken.trim().length > 0;
  if (!hasSlot && !hasToken) return null;
  return {
    ...(hasSlot ? { slot: Number(body.slot) } : {}),
    ...(body.port !== undefined && body.port !== null ? { port: Number(body.port) } : {}),
    ...(body.target ? { target: String(body.target) } : {}),
    ...(hasToken ? { window_token: body.windowToken.trim() } : {}),
    ...(body.allocationId ? { allocation_id: String(body.allocationId) } : {}),
    ...(body.endpoint ? { endpoint_url: String(body.endpoint) } : {}),
    ...(body.model ? { model: String(body.model), model_id: String(body.model) } : {}),
  };
}

function readWindowInstanceRecordForSid({ hermesHome, sid, inlineWindow = null, body = null }) {
  const effectiveHermesHome = (typeof body?.hermesHome === 'string' && body.hermesHome.trim())
    ? body.hermesHome.trim()
    : hermesHome;
  const winDir = effectiveHermesHome ? path.join(effectiveHermesHome, 'window-instances') : null;
  const topLevel = buildFallbackWindowFromPayload(body);
  const inlineObj = (inlineWindow && typeof inlineWindow === 'object')
    ? { ...(topLevel || {}), ...inlineWindow }
    : topLevel;

  const readTokenFile = (tok) => {
    if (!winDir || typeof tok !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(tok)) return null;
    const winTokenFile = path.join(winDir, `win-${tok}.json`);
    try {
      if (fs.existsSync(winTokenFile)) {
        const parsed = JSON.parse(fs.readFileSync(winTokenFile, 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {}
    return null;
  };

  if (inlineObj) {
    const token = inlineObj.adopt_token || inlineObj.window_token || body?.windowToken || null;
    const diskWin = readTokenFile(token);
    if (diskWin) return { ...inlineObj, ...diskWin };
    return inlineObj;
  }
  if (!winDir || !sid) return null;
  const sidFile = path.join(winDir, `${sid}.json`);
  try {
    if (fs.existsSync(sidFile)) {
      const rec = JSON.parse(fs.readFileSync(sidFile, 'utf8'));
      if (rec && typeof rec === 'object') {
        const token = rec.adopt_token || rec.window_token;
        const diskWin = readTokenFile(token);
        if (diskWin) return { ...rec, ...diskWin };
        return rec;
      }
    }
  } catch {}
  return null;
}

export function createTesoloDockRoutes({
  getState,
  stateDir,
  options = {},
  sendJson,
  readJsonBody,
  nowIso,
  saveState,
  fullSnapshot,
  publicLead,
  broadcast,
  store,
  chatArchive,
  enrichArchivedChat,
  ensureLeadFields,
  resolveWorkspaceForCwd,
  resolveLinkedLeadServices,
  getLeadProviderMeta,
  gpuProviderFor,
  runningGpus,
  normalizeLeadModelInstance,
  resolveInstanceCatalog = defaultResolveInstanceCatalog,
  loadInstanceRunnerConfig,
  invokeInstanceRunner,
  colabBinding,
  detachArgs,
  colabSlotUrl = defaultColabSlotUrl,
  leaveRental,
  instanceBindingError,
  interruptLead,
  stopAllLeadWorkers = null,
  workerRunner = null,
  deletingLeads,
  clearLeadLocalPrewarmState,
  clearLeadRestartStaggerTimer,
  addBoardActivity,
  getHubUrl,
  localComputerId = 'local',
  localComputerName = 'This computer',
  publishDesktopLeasesNow = null,
  getCustomProviders = null,
  activeRuns = null,
}) {
  function getDirs() {
    const env = options.env || process.env;
    const tesoloStateDir = resolveTesoloStateDir({
      tesoloStateDir: options.tesoloStateDir,
      env,
    });
    const hermesHome = resolveHermesHome({
      hermesHome: options.hermesHome,
      stateDir,
      env,
    });
    return { tesoloStateDir, hermesHome, env };
  }

  function buildModelInstanceFromWindow(winRec, existingModelInst = null) {
    if (existingModelInst && typeof existingModelInst === 'object' && !existingModelInst.detached) {
      return normalizeLeadModelInstance({ ...existingModelInst, detached: false, updatedAt: nowIso() });
    }
    if (!winRec || typeof winRec !== 'object') return null;
    const rawSlot = winRec.slot;
    if (rawSlot === undefined || rawSlot === null || rawSlot === '') {
      if (winRec.managedId) return normalizeLeadModelInstance({ ...winRec, detached: false, updatedAt: nowIso() });
      return null;
    }
    const slotNum = Number(rawSlot);
    if (!Number.isInteger(slotNum) || slotNum < 0 || slotNum > 8) return null;
    const runner = loadInstanceRunnerConfig(stateDir);
    const port = Number(winRec.port) || slotPortForNumber(slotNum) || DEFAULT_LOCAL_GPU_PORT;
    const target = String(winRec.target || (slotNum === 0 ? 'desktop' : 'l4')).trim().toLowerCase();
    const endpointUrl = winRec.endpoint_url
      || winRec.endpointUrl
      || (slotNum === 0
        ? (runner.configured ? runner.desktopBaseUrl : `http://127.0.0.1:${port}/v1`)
        : colabSlotUrl(runner, slotNum));
    const catalog = resolveInstanceCatalog(stateDir);
    return normalizeLeadModelInstance({
      target,
      slot: slotNum,
      detached: false,
      endpointUrl,
      baseUrl: endpointUrl,
      modelFamily: winRec.model_family || winRec.modelFamily,
      model: winRec.model_id || winRec.model || undefined,
      presetId: winRec.preset_id || winRec.presetId || null,
      allocationId: winRec.allocation_id || winRec.allocationId || '',
      outputLimit: Number(winRec.output_limit || winRec.outputLimit) || undefined,
      instanceSlots: Math.max(1, Number(winRec.instance_slots || winRec.instanceSlots) || 1),
      updatedAt: nowIso(),
    }, catalog);
  }

  function hydrateLeadFromSessionPayload({
    existingLead = null,
    sid,
    body = {},
    diskSession = null,
    diskMessages = null,
    winRec = null,
    focusActive = false,
  }) {
    const state = getState();
    const rawProvider = body.teharnessProvider
      || (body.provider ? mapTesoloProviderToTeharness(body.provider) : null)
      || diskSession?.provider
      || existingLead?.provider
      || 'custom';
    const modelInstance = buildModelInstanceFromWindow(
      winRec,
      body.modelInstance || existingLead?.modelInstance || null,
    );
    const effectiveProvider = modelInstance ? 'custom' : rawProvider;
    const cwd = path.resolve(
      body.cwd
      || body.workspace
      || diskSession?.cwd
      || existingLead?.workspace
      || options.defaultWorkspace
      || process.cwd(),
    );
    const wsInfo = resolveWorkspaceForCwd(cwd, body.workspaceId || existingLead?.workspaceId || null);

    let customProviderId = existingLead?.customProviderId || null;
    let customProviderLabel = existingLead?.customProviderLabel || null;
    let resolvedModel = body.model || diskSession?.model || winRec?.model_id || winRec?.model || existingLead?.model || null;

    if (effectiveProvider === 'custom') {
      if (modelInstance) {
        const cp = gpuProviderFor(modelInstance);
        customProviderId = cp.id;
        customProviderLabel = cp.label;
        // The window says which GPU it uses. Which model runs there, the GPU says itself.
        resolvedModel = modelInstance.model || resolvedModel;
        if (!modelInstance.managedId) void runningGpus.read(modelInstance.endpointUrl);
      } else if (body.customProviderId) {
        customProviderId = String(body.customProviderId);
      }
    }

    const requestedTitle = String(
      body.name || body.leadName || body.title || body.label || diskSession?.title || existingLead?.name || `TESolo · ${sid.slice(0, 8)}`,
    ).trim().slice(0, 60);

    const lead = existingLead || {
      id: `lead-${crypto.randomBytes(3).toString('hex')}`,
      name: requestedTitle,
      computerId: localComputerId,
      computerName: localComputerName,
      provider: effectiveProvider,
      ...(customProviderId ? { customProviderId, customProviderLabel } : {}),
      workspaceId: wsInfo.workspaceId,
      workspace: cwd,
      branch: 'main',
      status: 'ready',
      mode: body.mode === 'READ' ? 'READ' : 'ACT',
      effort: body.effort || diskSession?.effort || 'high',
      model: resolvedModel,
      messages: [],
      asks: [],
      workers: [],
      diffs: [],
      queue: [],
    };

    lead.name = requestedTitle || lead.name;
    lead.provider = effectiveProvider;
    lead.workspaceId = wsInfo.workspaceId;
    lead.workspace = cwd;
    lead.archived = false;
    if (customProviderId) {
      lead.customProviderId = customProviderId;
      if (customProviderLabel) lead.customProviderLabel = customProviderLabel;
    }
    if (resolvedModel) {
      lead.model = resolvedModel;
      lead.modelLabel = lead.modelLabel || resolvedModel;
      lead.modelShort = lead.modelShort || resolvedModel;
    }
    if (body.effort || diskSession?.effort) {
      lead.effort = body.effort || diskSession.effort;
    }
    if (modelInstance) {
      lead.modelInstance = modelInstance;
    }

    const threadId = body.threadId
      || body.providerSession?.thread
      || diskSession?.threadId
      || existingLead?.cliSession?.threadId
      || existingLead?.threadId
      || null;
    if (threadId && ['codex', 'claude', 'antigravity', 'grok'].includes(effectiveProvider)) {
      lead.threadId = String(threadId);
      lead.cliSessionId = String(threadId);
      lead.providerSessionId = String(threadId);
    }

    const provMeta = getLeadProviderMeta(lead);
    const sourceMessages = Array.isArray(body.messages) && body.messages.length > 0
      ? body.messages
      : (Array.isArray(diskMessages) ? diskMessages : null);
    if (sourceMessages && sourceMessages.length > 0) {
      lead.messages = buildLeadMessagesFromTesolo(sourceMessages, {
        provider: effectiveProvider,
        providerLabel: customProviderLabel || provMeta?.name || 'TESolo',
        customProviderId,
        model: resolvedModel,
        nowIso,
      });
    }
    if (threadId && ['codex', 'claude', 'antigravity', 'grok'].includes(effectiveProvider)) {
      lead.cliSession = {
        provider: effectiveProvider,
        threadId: String(threadId),
        cwd,
        accountId: lead.accountId || null,
        lastMessageCount: Array.isArray(lead.messages) ? lead.messages.length : 0,
      };
    }

    ensureLeadFields(lead);
    if (!state.leads.includes(lead)) {
      state.leads.push(lead);
    }
    if (focusActive) {
      state.activeLeadId = lead.id;
      lead.unread = 0;
    }
    return lead;
  }

  let sessionsRespCache = { key: '', at: 0, sessions: null };
  function invalidateSessionsCache() {
    sessionsRespCache = { key: '', at: 0, sessions: null };
  }
  function warmCache() {
    if (process.env.NODE_TEST_CONTEXT) return;
    const { tesoloStateDir } = getDirs();
    void warmActionsSqliteMetadata(path.join(tesoloStateDir, 'actions.sqlite3'));
  }

  async function handleGetSessions(res, urlObj = null) {
    const { tesoloStateDir, hermesHome } = getDirs();
    const isRefresh = urlObj?.searchParams?.get('refresh') === '1';
    const linkedLeads = getState().leads || [];
    const linkedSig = linkedLeads.filter((l) => l?.tesoloLink?.sid && !l.archived).map((l) => `${l.id}:${l.tesoloLink.sid}`).join('|');
    const cacheKey = `${tesoloStateDir}|${hermesHome}|${linkedSig}`;
    if (!process.env.NODE_TEST_CONTEXT && !isRefresh && sessionsRespCache.sessions && sessionsRespCache.key === cacheKey && (Date.now() - sessionsRespCache.at) < 15_000) {
      return sendJson(res, 200, {
        ok: true,
        sessions: sessionsRespCache.sessions,
        tesoloStateDir,
        cached: true,
      });
    }
    if (!process.env.NODE_TEST_CONTEXT) {
      await warmActionsSqliteMetadata(path.join(tesoloStateDir, 'actions.sqlite3'));
    }
    const sessions = listTesoloSessionsOnDisk({
      tesoloStateDir,
      hermesHome,
      linkedLeads,
    });
    sessionsRespCache = { key: cacheKey, at: Date.now(), sessions };
    return sendJson(res, 200, {
      ok: true,
      sessions,
      tesoloStateDir,
    });
  }

  async function handleJoin(req, res) {
    const body = await readJsonBody(req);
    const { tesoloStateDir, hermesHome } = getDirs();
    const sid = normalizeTesoloSid(body?.sid) || generateTesoloSid();
    const sessions = listTesoloSessionsOnDisk({ tesoloStateDir, hermesHome, linkedLeads: getState().leads });
    const diskSession = sessions.find((s) => s.sid === sid) || null;
    const diskTranscript = diskSession?.chatPath ? parseTesoloJsonlTranscript(diskSession.chatPath) : null;
    const winRec = readWindowInstanceRecordForSid({
      hermesHome,
      sid,
      inlineWindow: body?.windowInstance || diskSession?.windowInstance || null,
      body,
    });

    const state = getState();
    const existing = state.leads.find((l) => l && !l.twinOf && (l.tesoloLink?.sid === sid || (body?.leadId && l.id === body.leadId))) || null;

    // Sync lead history/provider/GPU binding WITHOUT calling invokeInstanceRunner('attach') so the GPU slot is never double-claimed.
    const lead = hydrateLeadFromSessionPayload({
      existingLead: existing,
      sid,
      body: body || {},
      diskSession,
      diskMessages: diskTranscript?.messages || null,
      winRec,
      focusActive: Boolean(body?.focus),
    });

    lead.tesoloLink = {
      sid,
      pid: Number(body?.pid || diskSession?.pid) || null,
      mode: 'linked',
      attachedAt: nowIso(),
    };
    lead.tesoloSid = sid;

    const cwd = path.resolve(lead.workspace || options.defaultWorkspace || process.cwd());
    const services = resolveLinkedLeadServices(lead, cwd);
    store.saveLeadHistorySync(lead);
    saveState();
    broadcast('state', fullSnapshot());

    return sendJson(res, 200, {
      ok: true,
      mode: 'linked',
      sid,
      leadId: lead.id,
      leadName: lead.name,
      hubUrl: getHubUrl(),
      services: {
        knowledgeConfig: services.knowledgeConfig || null,
        mcpConfigFile: services.mcpConfigFile || null,
        workspaceId: lead.workspaceId || null,
      },
      lead: publicLead(lead),
    });
  }

  async function handleDetach(req, res) {
    const body = await readJsonBody(req);
    const sid = normalizeTesoloSid(body?.sid);
    const requestedLeadId = typeof body?.leadId === 'string' ? body.leadId.trim() : '';
    const state = getState();
    const lead = state.leads.find((l) => l && !l.twinOf && (
      (sid && l.tesoloLink?.sid === sid)
      || (requestedLeadId && l.id === requestedLeadId)
      || (sid && l.tesoloSid === sid)
    )) || null;

    if (!lead) {
      return sendJson(res, 404, {
        ok: false,
        error: 'linked_session_not_found',
        message: 'No linked TESolo lead found for that session.',
      });
    }

    const wasLinkedShadow = lead.tesoloLink?.mode === 'linked';
    const effectiveSid = sid || lead.tesoloLink?.sid || lead.tesoloSid || null;
    delete lead.tesoloLink;

    let archivedRecord = null;
    // Never stop or detach any GPU slot when detaching a linked TESolo window!
    if (wasLinkedShadow && body?.keepLead !== true) {
      store.saveLeadHistorySync(lead);
      const provMeta = getLeadProviderMeta(lead);
      archivedRecord = chatArchive.archiveLead(lead, {
        providerLabel: provMeta?.name || lead.provider,
        computerName: localComputerName,
        closedAt: nowIso(),
      });
      state.leads = state.leads.filter((l) => l.id !== lead.id && l.twinOf !== lead.id);
      state.sideLeadIds = (state.sideLeadIds || []).filter((id) => id !== lead.id);
      if (state.activeLeadId === lead.id) {
        const nextLead = state.leads.find((l) => !l.twinOf) || null;
        state.activeLeadId = nextLead ? nextLead.id : null;
      }
      resetTesoloLeadContext(lead.id);
    }

    saveState();
    if (typeof publishDesktopLeasesNow === 'function') {
      void publishDesktopLeasesNow().catch(() => {});
    }
    const snap = fullSnapshot();
    broadcast('state', snap);
    return sendJson(res, 200, {
      ok: true,
      detached: true,
      sid: effectiveSid,
      leadId: lead.id,
      leadName: lead.name,
      archivedShadowLead: Boolean(archivedRecord),
      archivedChat: archivedRecord ? enrichArchivedChat(archivedRecord) : null,
      state: snap,
    });
  }

  async function handleDock(req, res) {
    const body = await readJsonBody(req);
    const { tesoloStateDir, hermesHome, env } = getDirs();
    const sid = normalizeTesoloSid(body?.sid) || generateTesoloSid();
    const sessions = listTesoloSessionsOnDisk({ tesoloStateDir, hermesHome, linkedLeads: getState().leads });
    const diskSession = sessions.find((s) => s.sid === sid) || null;

    if (!diskSession && (!Array.isArray(body?.messages) || body.messages.length === 0) && !body?.provider && !body?.threadId) {
      return sendJson(res, 404, {
        ok: false,
        error: 'tesolo_session_not_found',
        message: `TESolo session "${sid}" was not found in ${tesoloStateDir}.`,
      });
    }

    const diskTranscript = diskSession?.chatPath ? parseTesoloJsonlTranscript(diskSession.chatPath) : null;
    const winRec = readWindowInstanceRecordForSid({
      hermesHome,
      sid,
      inlineWindow: body?.windowInstance || diskSession?.windowInstance || null,
      body,
    });

    const state = getState();
    const existing = state.leads.find((l) => l && !l.twinOf && (
      l.tesoloLink?.sid === sid
      || l.tesoloSid === sid
      || (body?.leadId && l.id === body.leadId)
    )) || null;

    const lead = hydrateLeadFromSessionPayload({
      existingLead: existing,
      sid,
      body: body || {},
      diskSession,
      diskMessages: diskTranscript?.messages || null,
      winRec,
      focusActive: true,
    });
    delete lead.tesoloLink;
    lead.tesoloSid = sid;

    // Acquire TEHarness's GPU slot lease BEFORE returning or signaling TESolo to close!
    let handoffLease = false;
    const mi = lead.modelInstance;
    if (mi && !mi.detached) {
      const runner = loadInstanceRunnerConfig(stateDir);
      if (colabBinding(mi)) {
        if (runner.configured) {
          const attachArgs = ['attach', '--slot', String(mi.slot), '--window-id', lead.id];
          if (mi.allocationId) {
            attachArgs.push('--expected-allocation-id', String(mi.allocationId));
          }
          const attachRes = await invokeInstanceRunner(stateDir, attachArgs, { timeoutMs: 45_000 });
          if (attachRes?.ok && attachRes.attached !== false) {
            if (attachRes.allocation_id) {
              lead.modelInstance = normalizeLeadModelInstance({
                ...mi,
                allocationId: attachRes.allocation_id,
                detached: false,
                updatedAt: nowIso(),
              });
            }
            handoffLease = true;
          }
        } else {
          handoffLease = true;
        }
      } else if (mi.target === 'desktop' || Number(mi.slot) === 0) {
        const deskUrl = mi.endpointUrl || (runner.configured ? runner.desktopBaseUrl : DEFAULT_DESKTOP_URL);
        if (typeof publishDesktopLeasesNow === 'function') {
          await publishDesktopLeasesNow({
            desktopEndpointUrl: deskUrl,
            ttlSeconds: 120,
            force: true,
          });
        } else {
          const allDesktopLeases = collectDesktopLeaseEntries({
            leads: getState().leads,
            activeRuns,
            customProviders: typeof getCustomProviders === 'function' ? (getCustomProviders() || []) : [],
            desktopEndpointUrl: deskUrl,
            extraLeases: [{
              id: lead.id,
              kind: 'teharness',
              preset_id: mi.presetId || null,
              label: lead.name || lead.id,
              status: lead.status || 'ready',
            }],
          });
          await publishDesktopInternalLease(
            deskUrl,
            {
              owner: defaultDesktopLeaseOwner(),
              leases: allDesktopLeases,
              ttl_s: 120,
            },
            { fetchImpl: options.fetchImpl || fetch },
          );
        }
        handoffLease = true;
      } else if (mi.managedId) {
        handoffLease = true;
      }
    }

    // Mark window record with skip_stop_on_release and write active-windows/<sid>.docked.json
    // so any live standalone TESolo window exits cleanly in App.drain() without stopping the GPU.
    const token = winRec?.adopt_token || winRec?.window_token || body?.windowToken || null;
    const winHome = (typeof body?.hermesHome === 'string' && body.hermesHome.trim()) ? body.hermesHome.trim() : hermesHome;
    if (token && winHome) {
      const winTokenFile = path.join(winHome, 'window-instances', `win-${token}.json`);
      try {
        if (fs.existsSync(winTokenFile)) {
          const curWin = JSON.parse(fs.readFileSync(winTokenFile, 'utf8'));
          writePrivateFileAtomic(winTokenFile, `${JSON.stringify({
            ...curWin,
            skip_stop_on_release: true,
            docked_to_lead_id: lead.id,
            docked_at: nowIso(),
          }, null, 2)}\n`);
        }
      } catch {}
    }

    const activeWinFile = path.join(tesoloStateDir, 'active-windows', `${sid}.json`);
    if (body?.writeDockedSignal !== false && (fs.existsSync(activeWinFile) || diskSession?.active || body?.fromTui === true)) {
      const dockedSignalPath = path.join(tesoloStateDir, 'active-windows', `${sid}.docked.json`);
      writePrivateFileAtomic(dockedSignalPath, `${JSON.stringify({
        sid,
        leadId: lead.id,
        leadName: lead.name,
        handoffLease,
        skip_stop_on_release: true,
        dockedAt: nowIso(),
      }, null, 2)}\n`);
    }

    addBoardActivity({
      id: `b_${crypto.randomBytes(3).toString('hex')}`,
      at: nowIso(),
      author: lead.id,
      provider: lead.provider,
      tag: 'TESOLO',
      text: `Docked TESolo session ${sid.slice(0, 8)} into lead "${lead.name}"${handoffLease ? ' (zero-reload GPU lease handoff)' : ''}.`,
    });
    store.saveLeadHistorySync(lead);
    saveState();
    if (typeof publishDesktopLeasesNow === 'function') {
      void publishDesktopLeasesNow().catch(() => {});
    }
    const snap = fullSnapshot();
    broadcast('state', snap);

    return sendJson(res, 200, {
      ok: true,
      sid,
      leadId: lead.id,
      leadName: lead.name,
      handoffLease,
      lead: publicLead(lead),
      state: snap,
    });
  }

  async function handlePopoutLead(req, res, lead) {
    const body = await readJsonBody(req);
    const leaving = await leaveRental(res, lead, body);
    if (leaving.error) return instanceBindingError(res, leaving);
    const { tesoloStateDir, hermesHome, env } = getDirs();
    const state = getState();

    // 1. Interrupt active turn and stop active workers if any.
    deletingLeads.add(lead.id);
    try {
      await interruptLead(lead, 'Popped out to standalone TESolo', { silent: true, cause: 'tesolo_popout' });
      if (typeof stopAllLeadWorkers === 'function') {
        await stopAllLeadWorkers(lead, 'Popped out to standalone TESolo');
      } else if (workerRunner?.stopAllForLead) {
        await workerRunner.stopAllForLead(lead, 'Popped out to standalone TESolo');
      }
    } finally {
      deletingLeads.delete(lead.id);
    }

    const sid = normalizeTesoloSid(body?.sid || lead.tesoloLink?.sid || lead.tesoloSid) || generateTesoloSid();
    const cwd = path.resolve(lead.workspace || options.defaultWorkspace || process.cwd());
    const mapped = mapTeharnessProviderToTesolo(lead.provider);
    const threadId = lead.cliSession?.threadId || lead.threadId || lead.cliSessionId || null;

    const providerPointer = (mapped.tesoloProvider && threadId)
      ? {
          name: mapped.tesoloProvider,
          command: mapped.bin,
          thread: String(threadId),
          ...(lead.model ? { model: String(lead.model) } : {}),
          ...(lead.effort ? { effort: String(lead.effort) } : {}),
        }
      : null;

    // 2. Write <tesoloStateDir>/chats/[bucket/]<sid>.jsonl (mode 0600)
    const chatBucketDir = mapped.tesoloProvider
      ? path.join(tesoloStateDir, 'chats', mapped.tesoloProvider)
      : path.join(tesoloStateDir, 'chats');
    fs.mkdirSync(chatBucketDir, { recursive: true, mode: 0o700 });
    const chatPath = path.join(chatBucketDir, `${sid}.jsonl`);
    const rows = convertLeadMessagesToTesoloRows(lead.messages, providerPointer);
    const jsonlContent = `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
    writePrivateFileAtomic(chatPath, jsonlContent);

    // 3. Index in <tesoloStateDir>/actions.sqlite3 (`saved_chats` + `chats`) via Python stdlib sqlite3 helper
    const curInst = normalizeLeadModelInstance(lead.modelInstance);
    const hasActiveGpu = Boolean(curInst && !curInst.detached && (colabBinding(curInst) || curInst.target === 'desktop' || Number(curInst.slot) === 0 || curInst.managedId));
    const slotNum = hasActiveGpu && !curInst.managedId
      ? (colabBinding(curInst) ? Number(curInst.slot) : 0)
      : null;
    const slotPort = slotNum !== null ? slotPortForNumber(slotNum) : null;
    const sqliteRoute = mapped.tesoloProvider
      ? [mapped.tesoloProvider, mapped.bin]
      : (slotPort !== null ? ['local', slotPort] : ['direct', curInst?.endpointUrl || null, lead.model || null]);
    const actionsDbPath = path.join(tesoloStateDir, 'actions.sqlite3');
    upsertActionsSqliteChat(actionsDbPath, {
      sid,
      cwd,
      label: lead.name || `TESolo ${sid.slice(0, 8)}`,
      route: sqliteRoute,
    });

    // 4. Zero-reload GPU slot lease transfer (`win-<token>.json` + `<sid>.json` with `window_pid: 0, adopt_token`)
    //    executed BEFORE detaching/archiving `lead.id` (and NEVER passing `--stop-if-last`!).
    let adoptToken = null;
    let windowRecordPath = null;
    let windowBinding = null;
    const runner = loadInstanceRunnerConfig(stateDir);

    if (hasActiveGpu && slotNum !== null) {
      adoptToken = crypto.randomBytes(12).toString('hex');
      const target = slotNum === 0 ? 'desktop' : String(curInst.target || 'l4').toLowerCase();
      const endpointUrl = curInst.endpointUrl
        || (slotNum === 0
          ? (runner.configured ? runner.desktopBaseUrl : DEFAULT_DESKTOP_URL)
          : colabSlotUrl(runner, slotNum));
      const modelId = curInst.model || lead.model || '';
      const winRecord = {
        window_token: adoptToken,
        adopt_token: adoptToken,
        window_pid: 0,
        sid,
        session_id: sid,
        slot: slotNum,
        port: slotPort,
        target,
        origin: slotNum === 0 ? 'desktop' : 'teharness-handoff',
        model: modelId,
        model_id: modelId,
        model_family: curInst.modelFamily || null,
        preset_id: curInst.presetId || null,
        allocation_id: curInst.allocationId || '',
        endpoint_url: endpointUrl,
        output_limit: Number(curInst.outputLimit) || 8192,
        instance_slots: Math.max(1, Number(curInst.instanceSlots) || 1),
        handoff_from_lead_id: lead.id,
        created_at: nowIso(),
      };
      const winInstDir = path.join(hermesHome, 'window-instances');
      windowRecordPath = writePrivateFileAtomic(
        path.join(winInstDir, `win-${adoptToken}.json`),
        `${JSON.stringify(winRecord, null, 2)}\n`,
      );
      writePrivateFileAtomic(
        path.join(winInstDir, `${sid}.json`),
        `${JSON.stringify(winRecord, null, 2)}\n`,
      );

      if (colabBinding(curInst)) {
        if (runner.configured) {
          // Claim slot under adoptToken BEFORE detaching lead.id, and detach WITHOUT --stop-if-last!
          const attachArgs = ['attach', '--slot', String(slotNum), '--window-id', adoptToken];
          if (curInst.allocationId) {
            attachArgs.push('--expected-allocation-id', String(curInst.allocationId));
          }
          await invokeInstanceRunner(stateDir, attachArgs, { timeoutMs: 45_000 });
          await invokeInstanceRunner(stateDir, detachArgs(curInst, lead.id), { timeoutMs: 45_000 });
        }
      } else {
        // Desktop slot 0: publish 120s handoff lease on /internal/leases under distinct owner
        // before archiving lead.id so sibling TEHarness leases remain intact!
        await publishDesktopInternalLease(
          endpointUrl,
          {
            owner: 'tesolo-handoff',
            leases: [{
              id: `win-${adoptToken}`,
              kind: 'tesolo-handoff',
              pid: '0',
              preset_id: curInst.presetId || null,
              label: `TESolo handoff (${sid.slice(0, 8)})`,
              status: 'handoff',
            }],
            ttl_s: 120,
          },
          { fetchImpl: options.fetchImpl || fetch },
        );
      }

      windowBinding = {
        adoptToken,
        slot: slotNum,
        port: slotPort,
        target,
        origin: winRecord.origin,
        model: modelId,
        allocationId: curInst.allocationId || '',
        outputLimit: winRecord.output_limit,
        endpointUrl,
        hermesHome,
      };
    } else if (hasActiveGpu && curInst.managedId) {
      const winInstDir = path.join(hermesHome, 'window-instances');
      writePrivateFileAtomic(
        path.join(winInstDir, `${sid}.json`),
        `${JSON.stringify({ ...curInst, sid, handoff_from_lead_id: lead.id, created_at: nowIso() }, null, 2)}\n`,
      );
    }

    // Remove any stale `.docked.json` marker for this sid before opening standalone TESolo.
    try {
      fs.rmSync(path.join(tesoloStateDir, 'active-windows', `${sid}.docked.json`), { force: true });
    } catch {}

    // 5. Archive lead cleanly in TEHarness and remove from active leads.
    store.saveLeadHistorySync(lead);
    const provMeta = getLeadProviderMeta(lead);
    const archivedRecord = chatArchive.archiveLead(lead, {
      providerLabel: provMeta?.name || lead.provider,
      computerName: localComputerName,
      closedAt: nowIso(),
    });
    state.leads = state.leads.filter((l) => l.id !== lead.id && l.twinOf !== lead.id);
    clearLeadLocalPrewarmState(lead.id);
    clearLeadRestartStaggerTimer(lead.id);
    resetTesoloLeadContext(lead.id);
    state.sideLeadIds = (state.sideLeadIds || []).filter((id) => id !== lead.id);
    if (state.activeLeadId === lead.id) {
      const nextActive = state.leads.find((l) => !l.twinOf) || null;
      state.activeLeadId = nextActive ? nextActive.id : null;
      if (nextActive) nextActive.unread = 0;
    }

    addBoardActivity({
      id: `b_${crypto.randomBytes(3).toString('hex')}`,
      at: nowIso(),
      author: 'teharness',
      provider: lead.provider,
      tag: 'TESOLO',
      text: `Popped out lead "${lead.name}" to standalone TESolo (${sid.slice(0, 8)}).`,
    });
    saveState();
    if (typeof publishDesktopLeasesNow === 'function') {
      void publishDesktopLeasesNow().catch(() => {});
    }
    const snap = fullSnapshot();
    broadcast('state', snap);

    // 6. Build standalone TESolo command & optionally spawn GUI terminal window.
    const launchInfo = buildTesoloPopoutLaunch({
      sid,
      cwd,
      provider: lead.provider,
      model: lead.model,
      effort: lead.effort,
      windowBinding,
      endpointUrl: hasActiveGpu ? curInst?.endpointUrl : null,
      tesoloStateDir,
      env,
    });
    const launched = await launchTesoloTerminalWindow(launchInfo, {
      spawnWindow: body?.spawnWindow !== false,
      title: `TESolo · ${lead.name || sid.slice(0, 8)}`,
      env,
      platform: options.platform || process.platform,
      spawnImpl: options.terminalSpawnImpl || undefined,
    });

    return sendJson(res, 200, {
      ok: true,
      sid,
      adoptToken,
      spawnedWindow: launched.spawnedWindow,
      terminal: launched.terminal,
      launchCommand: launchInfo.launchCommand,
      chatPath,
      actionsDbPath,
      windowRecordPath,
      archivedLeadId: lead.id,
      archivedChat: archivedRecord ? enrichArchivedChat(archivedRecord) : null,
      state: snap,
    });
  }

  async function handle(req, res, urlObj) {
    const p = urlObj.pathname;
    if (req.method === 'GET' && p === '/api/tesolo/sessions') {
      await handleGetSessions(res, urlObj);
      return true;
    }
    if (req.method === 'POST' && p === '/api/tesolo/join') {
      invalidateSessionsCache();
      await handleJoin(req, res);
      return true;
    }
    if (req.method === 'POST' && p === '/api/tesolo/detach') {
      invalidateSessionsCache();
      await handleDetach(req, res);
      return true;
    }
    if (req.method === 'POST' && p === '/api/tesolo/dock') {
      invalidateSessionsCache();
      await handleDock(req, res);
      return true;
    }
    return false;
  }

  return {
    handle,
    handlePopoutLead,
    warmCache,
  };
}
