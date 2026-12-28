/**
 * store.mjs — Crash-Safe Serialized Atomic Store & Bounded JSONL Audit Log for TEHarness.
 *
 * Durability & safety guarantees:
 *   - Serialized async write queue: coalesces rapid bursts while guaranteeing the latest state
 *     is durably written (`temp file -> fsync -> chmod 0600 -> atomic rename`).
 *   - Single previous-good backup (`<stateFile>.bak`, mode `0600`): atomically updated before
 *     replacing an existing valid JSON state file (never overwrites `.bak` with corrupt bytes;
 *     zero unbounded backup accumulation).
 *   - Automatic corrupted-JSON recovery: durably quarantines the exact original bytes of invalid
 *     state to `<stateFile>.corrupt-<timestamp>-<id>` (`0600`), automatically restores from
 *     `<stateFile>.bak` if valid, and otherwise falls back cleanly with a structured diagnostic
 *     without crashing startup. Read or quarantine-write errors stop initialization.
 *   - Bounded append-only JSONL audit log (`state/events.jsonl`): scrubs secret patterns and
 *     sensitive keys before logging, and auto-rotates at 2 MiB to `events.jsonl.1` (`0600`).
 */
import fs from 'node:fs';
import { parseLocalJson, scheduleAsyncFileSync } from './local-json.mjs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';

import { scrubSecrets, scrubWorkerRunTokens } from './safety-guard.mjs';

export const DEFAULT_AUDIT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const HISTORY_FORMAT = 'split-v1';
const ENQUEUE_COALESCE_MS = 1500;
const BG_DURABILITY_SYNC_MS = 8000;
const STREAMING_HISTORY_COALESCE_MS = 15_000;
const LARGE_HISTORY_DEFER_BYTES = 256 * 1024;
const HARDLINK_BACKUP_MIN_BYTES = 32768;

const SENSITIVE_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|credential|authorization)/i;

// On Windows even a normal reader of the destination can briefly deny replacement.
const renameWaits = [5, 10, 20, 40, 80, 100];
const syncWait = new Int32Array(new SharedArrayBuffer(4));
function replaceOrWait(source, destination, attempt) {
  try {
    fs.renameSync(source, destination);
    return 0;
  } catch (err) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt >= renameWaits.length) throw err;
    return renameWaits[attempt];
  }
}

// A chmod of a file already at 0600 can still queue a journal commit.
// Keep the correction for restrictive umasks and platform-specific modes.
function ensurePrivateModeSync(file, mode) {
  if (process.platform !== 'win32') {
    try { if ((fs.statSync(file).mode & 0o7777) === mode) return; } catch {}
  }
  fs.chmodSync(file, mode);
}

function sanitizeForAudit(value, depth = 0) {
  if (depth > 6) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubSecrets(value).slice(0, 1000);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 32).map((v) => sanitizeForAudit(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeForAudit(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function corruptTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function parseStrictJson(raw) {
  try {
    return { ok: true, reason: null, parsed: parseLocalJson(raw) };
  } catch (err) {
    if (err.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      return { ok: false, reason: 'Invalid UTF-8', parsed: undefined };
    }
    if (err instanceof SyntaxError) {
      return { ok: false, reason: 'Invalid JSON', parsed: undefined };
    }
    throw err;
  }
}

function isValidStateObject(parsed) {
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
}

export function createSerializedStore({
  stateDir,
  accessPath = file => file,
  validateState = isValidStateObject,
  stateFilename = 'harness-state.json',
  auditFilename = 'events.jsonl',
  auditMaxBytes = DEFAULT_AUDIT_MAX_BYTES,
} = {}) {
  const dir = stateDir || path.resolve(process.cwd(), 'state');
  const stateFile = path.join(dir, stateFilename);
  const backupFile = `${stateFile}.bak`;
  const auditFile = path.join(dir, auditFilename);
  const auditRotatedFile = `${auditFile}.1`;
  const historyDir = path.join(dir, 'lead-history');

  fs.mkdirSync(accessPath(dir), { recursive: true, mode: 0o700 });

  const health = {
    healthy: true,
    stateFile,
    backupFile,
    auditFile,
    writeCount: 0,
    backupCount: 0,
    auditCount: 0,
    lastSavedAt: null,
    lastError: null,
    recoveredFromCorrupt: null,
    recoveredFromBackup: false,
    lastDiagnostic: null,
  };

  let pendingSave = null;
  let syncGeneration = 0;
  // Archive and resume also commit histories independently of the primary.
  let historyRevision = 0;
  const directHistoryRevisions = new Map();
  let drainPromise = null;
  let drainTimer = null;
  let drainResolve = null;
  let lastStateDigest = null;
  let lastCommittedStat = null;
  let lastCommittedSerialized = null;
  let legacyMigrationPending = false;
  let preserveLegacyBackup = false;
  const historyDigests = new Map();
  const msgJsonCache = new WeakMap();
  const leadHistoryMemo = new Map();
  const lastLeadWriteAt = new Map();
  const deferredStreamingLeads = new Set();
  let deferredFlushTimer = null;
  let flushingNow = false;
  let lastLiveStateRef = null;
  let auditChain = Promise.resolve();
  const pendingSyncPaths = new Set();
  let bgSyncTimer = null;
  let bgSyncInFlight = null;

  function recordCommittedStat(serialized) {
    try {
      const st = fs.lstatSync(accessPath(stateFile));
      lastCommittedStat = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
      lastCommittedSerialized = serialized;
    } catch {
      lastCommittedStat = null;
      lastCommittedSerialized = null;
    }
  }

  function statMatchesLastCommit(resolvedPath) {
    if (!lastCommittedStat) return false;
    try {
      const st = fs.lstatSync(resolvedPath);
      return st.ino === lastCommittedStat.ino
        && st.size === lastCommittedStat.size
        && st.mtimeMs === lastCommittedStat.mtimeMs;
    } catch {
      return false;
    }
  }

  async function drainDurabilitySyncNow() {
    if (bgSyncTimer) {
      clearTimeout(bgSyncTimer);
      bgSyncTimer = null;
    }
    while (bgSyncInFlight || pendingSyncPaths.size > 0) {
      if (bgSyncInFlight) {
        await bgSyncInFlight;
        continue;
      }
      const batch = [...pendingSyncPaths];
      pendingSyncPaths.clear();
      if (!batch.length) break;
      bgSyncInFlight = (async () => {
        for (const target of batch) {
          let handle = null;
          try {
            handle = await fsp.open(target, 'r');
            await handle.sync();
          } catch {
            // Best-effort off-thread durability flush (file may have been replaced or removed).
          } finally {
            if (handle) try { await handle.close(); } catch {}
          }
        }
      })().finally(() => { bgSyncInFlight = null; });
      await bgSyncInFlight;
    }
  }

  function scheduleDurabilitySync(paths) {
    for (const p of paths) {
      if (p) pendingSyncPaths.add(p);
    }
    if (process.platform !== 'win32') pendingSyncPaths.add(accessPath(dir));
    if (bgSyncTimer || bgSyncInFlight) return;
    bgSyncTimer = setTimeout(() => {
      bgSyncTimer = null;
      void drainDurabilitySyncNow().catch(() => {});
    }, BG_DURABILITY_SYNC_MS);
    bgSyncTimer.unref?.();
  }

  // A history is replaced without waiting for the disk, so after a power loss the newest file can be empty.
  // Before each replacement the current copy is kept under a second name (a hard link: no data is copied),
  // and the disk flush of the new file is scheduled off the request thread. The kept copy has normally been
  // flushed long before, so a lead's conversation can be restored from it.
  function previousHistoryPath(file) {
    return `${file}.prev`;
  }

  function keepPreviousHistorySync(destination) {
    const prev = previousHistoryPath(destination);
    const link = `${prev}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    try {
      fs.linkSync(accessPath(destination), accessPath(link));
      fs.renameSync(accessPath(link), accessPath(prev));
    } catch {
      // No current copy yet, or links are not supported here: the write goes ahead without one.
      try { fs.unlinkSync(accessPath(link)); } catch {}
    }
  }

  function parseHistory(raw) {
    const parsed = parseStrictJson(Buffer.from(raw));
    return parsed.ok && isValidStateObject(parsed.parsed) && Array.isArray(parsed.parsed.messages) ? parsed.parsed : null;
  }

  // Moves an unreadable history aside under a new name in the same folder (never deleted) and returns that name.
  function setAsideDamagedHistory(file) {
    const target = `${file}.corrupt-${corruptTimestamp()}-${crypto.randomUUID().slice(0, 8)}`;
    fs.renameSync(accessPath(file), accessPath(target));
    if (process.platform !== 'win32') {
      try {
        const parent = fs.openSync(accessPath(historyDir), 'r');
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      } catch { /* The rename stands; the folder flush is best effort. */ }
    }
    return path.basename(target);
  }

  function historyPath(leadId) {
    // Lead ids are generated internally, but keep the filename safe for imported C3 state.
    const safe = String(leadId).replace(/[^A-Za-z0-9._-]/g, '_');
    return path.join(historyDir, `${safe}.json`);
  }

  function digest(serialized) {
    return crypto.createHash('sha256').update(serialized).digest('hex');
  }

  function stateFileMatches(nextDigest) {
    if (lastStateDigest !== nextDigest) return false;
    const resolved = accessPath(stateFile);
    if (statMatchesLastCommit(resolved)) return true;
    try {
      return digest(fs.readFileSync(resolved)) === nextDigest;
    } catch {
      return false;
    }
  }

  function snapPlainObj(obj, depth = 0) {
    if (depth >= 2 || typeof obj.toJSON === 'function') return { json: JSON.stringify(obj) };
    const keys = Object.keys(obj);
    if (keys.length > 24) return { json: JSON.stringify(obj) };
    const vals = new Array(keys.length);
    for (let i = 0; i < keys.length; i += 1) {
      const v = obj[keys[i]];
      if (v && typeof v === 'object') {
        if (Array.isArray(v)) {
          vals[i] = { isArr: true, ref: v, len: v.length, tail: v.length > 0 ? v[v.length - 1] : null };
        } else {
          vals[i] = { isSub: true, ref: v, sub: snapPlainObj(v, depth + 1) };
        }
      } else {
        vals[i] = v;
      }
    }
    return { keys, vals };
  }

  function samePlainSnap(obj, snap) {
    if (!snap) return false;
    if (snap.json !== undefined) return JSON.stringify(obj) === snap.json;
    const keys = Object.keys(obj);
    if (keys.length !== snap.keys.length) return false;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (k !== snap.keys[i]) return false;
      const v = obj[k];
      const sv = snap.vals[i];
      if (sv && typeof sv === 'object') {
        if (sv.isArr) {
          if (v !== sv.ref || v.length !== sv.len || (v.length > 0 && v[v.length - 1] !== sv.tail)) return false;
        } else if (sv.isSub) {
          if (v !== sv.ref || !samePlainSnap(v, sv.sub)) return false;
        } else {
          return false;
        }
      } else if (v !== sv) {
        return false;
      }
    }
    return true;
  }

  function serializeMessageCached(m) {
    if (!m || typeof m !== 'object' || Array.isArray(m) || m.streaming === true || typeof m.toJSON === 'function') {
      const json = scrubWorkerRunTokens(JSON.stringify(m));
      return { json, token: null };
    }
    const cached = msgJsonCache.get(m);
    const keys = Object.keys(m);
    if (cached && cached.keys.length === keys.length) {
      let same = true;
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (k !== cached.keys[i]) { same = false; break; }
        const v = m[k];
        if (v !== cached.vals[i]) { same = false; break; }
        if (Array.isArray(v)) {
          if (v.length !== cached.arrLens[i] || (v.length > 0 && v[v.length - 1] !== cached.arrTails[i])) {
            same = false;
            break;
          }
        } else if (v && typeof v === 'object') {
          if (!samePlainSnap(v, cached.objSnaps[i])) {
            same = false;
            break;
          }
        }
      }
      if (same) return { json: cached.json, token: cached.token };
    }
    const vals = new Array(keys.length);
    const arrLens = new Array(keys.length);
    const arrTails = new Array(keys.length);
    const objSnaps = new Array(keys.length);
    for (let i = 0; i < keys.length; i += 1) {
      const v = m[keys[i]];
      vals[i] = v;
      if (Array.isArray(v)) {
        arrLens[i] = v.length;
        arrTails[i] = v.length > 0 ? v[v.length - 1] : null;
        objSnaps[i] = null;
      } else if (v && typeof v === 'object') {
        arrLens[i] = -1;
        arrTails[i] = null;
        objSnaps[i] = snapPlainObj(v, 0);
      } else {
        arrLens[i] = -1;
        arrTails[i] = null;
        objSnaps[i] = null;
      }
    }
    const json = scrubWorkerRunTokens(JSON.stringify(m));
    const token = Symbol();
    msgJsonCache.set(m, { keys, vals, arrLens, arrTails, objSnaps, json, token });
    return { json, token };
  }

  function serializeLeadHistory(lead, { deferStreaming = false, forceDeferLargeStreaming = false } = {}) {
    const list = Array.isArray(lead?.messages) ? lead.messages : [];
    const workerLogs = {};
    const workerLogRefs = [];
    if (Array.isArray(lead?.workers)) {
      for (const w of lead.workers) {
        if (w && typeof w === 'object' && w.id && Array.isArray(w.logs) && w.logs.length > 0) {
          workerLogs[w.id] = w.logs;
          workerLogRefs.push(w.id, w.logs, w.logs.length, w.logs[w.logs.length - 1]);
        }
      }
    }
    const prev = leadHistoryMemo.get(lead.id);
    let workerLogsSame = Boolean(prev && prev.workerLogRefs.length === workerLogRefs.length);
    if (workerLogsSame) {
      for (let i = 0; i < workerLogRefs.length; i += 1) {
        if (workerLogRefs[i] !== prev.workerLogRefs[i]) { workerLogsSame = false; break; }
      }
    }
    const prevCommitted = Boolean(prev && historyDigests.get(lead.id) === prev.digest);
    const tailStreaming = list.length > 0 && list[list.length - 1]?.streaming === true;
    // Even for an actively streaming lead, if the single streaming tail message JSON is byte-identical
    // to what was already committed on disk (e.g. an unrelated saveSync for another lead or telogins),
    // skip joining and SHA-256 hashing the entire multi-MB history file.
    let tailJsonPrecomputed = null;
    if (prevCommitted && workerLogsSame && tailStreaming && prev.msgCount === list.length) {
      let prefixSame = true;
      for (let i = 0; i < list.length - 1; i += 1) {
        const res = serializeMessageCached(list[i]);
        if (res.token === null || res.token !== prev.msgTokens[i]) { prefixSame = false; break; }
      }
      if (prefixSame) {
        if (
          deferStreaming
          && prev.sizeBytes >= LARGE_HISTORY_DEFER_BYTES
          && (forceDeferLargeStreaming || (Date.now() - (lastLeadWriteAt.get(lead.id) || 0)) < STREAMING_HISTORY_COALESCE_MS)
        ) {
          return { leadId: lead.id, serialized: null, digest: prev.digest, deferred: true };
        }
        tailJsonPrecomputed = serializeMessageCached(list[list.length - 1]).json;
        if (prev.tailJson !== null && tailJsonPrecomputed === prev.tailJson) {
          return { leadId: lead.id, serialized: null, digest: prev.digest };
        }
      }
    }

    let canReuseDigest = Boolean(prevCommitted && prev.msgCount === list.length && workerLogsSame);
    let prefixReuse = Boolean(prev && prev.prefixJoined !== null && prev.msgCount === list.length && list.length > 1);
    const msgJsons = new Array(list.length);
    const msgTokens = new Array(list.length);
    const prefixEnd = list.length - 1;
    for (let i = 0; i < list.length; i += 1) {
      if (i === prefixEnd && tailJsonPrecomputed !== null) {
        msgJsons[i] = tailJsonPrecomputed;
        msgTokens[i] = null;
        canReuseDigest = false;
        continue;
      }
      const res = serializeMessageCached(list[i]);
      msgJsons[i] = res.json;
      msgTokens[i] = res.token;
      if (canReuseDigest && (res.token === null || res.token !== prev.msgTokens[i])) {
        canReuseDigest = false;
      }
      if (prefixReuse && i < prefixEnd && (res.token === null || res.token !== prev.msgTokens[i])) {
        prefixReuse = false;
      }
    }
    if (canReuseDigest) {
      return { leadId: lead.id, serialized: null, digest: prev.digest };
    }
    const hasWorkerLogs = workerLogRefs.length > 0;
    const prefix = `{"historyFormat":${JSON.stringify(HISTORY_FORMAT)},"leadId":${JSON.stringify(lead.id)},"messages":[`;
    const suffix = hasWorkerLogs
      ? `],"workerLogs":${scrubWorkerRunTokens(JSON.stringify(workerLogs))}}`
      : `]}`;
    let joinedMsgs;
    let nextPrefixJoined = null;
    if (list.length > 1) {
      nextPrefixJoined = prefixReuse ? prev.prefixJoined : msgJsons.slice(0, prefixEnd).join(',');
      joinedMsgs = `${nextPrefixJoined},${msgJsons[prefixEnd]}`;
    } else {
      joinedMsgs = msgJsons.length === 1 ? msgJsons[0] : '';
    }
    const serialized = `${prefix}${joinedMsgs}${suffix}`;
    const nextDigest = digest(serialized);
    leadHistoryMemo.set(lead.id, {
      msgCount: list.length,
      msgTokens,
      workerLogRefs,
      digest: nextDigest,
      prefixJoined: nextPrefixJoined,
      tailJson: list.length > 0 ? msgJsons[prefixEnd] : null,
      sizeBytes: serialized.length,
    });
    return { leadId: lead.id, serialized, digest: nextDigest };
  }

  function scheduleDeferredStreamingFlush() {
    if (deferredFlushTimer || !lastLiveStateRef || deferredStreamingLeads.size === 0) return;
    deferredFlushTimer = setTimeout(() => {
      deferredFlushTimer = null;
      if (deferredStreamingLeads.size === 0 || !lastLiveStateRef) return;
      enqueueSave(lastLiveStateRef, { deferSerialization: true });
    }, STREAMING_HISTORY_COALESCE_MS);
    deferredFlushTimer.unref?.();
  }

  function prepareState(data, { touchedLeadIds = null, deferStreaming = false } = {}) {
    const split = Array.isArray(data?.leads)
      && data.leads.some((lead) => lead && typeof lead.id === 'string' && Array.isArray(lead.messages));
    if (!split && data?.historyFormat !== HISTORY_FORMAT) {
      const serialized = scrubWorkerRunTokens(JSON.stringify(data));
      return { serialized, stateDigest: digest(serialized), histories: [] };
    }
    const touched = touchedLeadIds === null
      ? null
      : (touchedLeadIds instanceof Set ? touchedLeadIds : new Set(touchedLeadIds));
    const histories = [];
    let anyDeferred = false;
    let largeStreamingSerializedThisTick = 0;
    const compact = { ...data, historyFormat: HISTORY_FORMAT,
      leads: (data.leads || []).map((lead) => {
        if (!lead || typeof lead !== 'object') return lead;
        if (touched === null || touched.has(lead.id) || !historyDigests.has(lead.id)) {
          const hist = serializeLeadHistory(lead, {
            deferStreaming,
            forceDeferLargeStreaming: deferStreaming && largeStreamingSerializedThisTick >= 1,
          });
          if (hist.deferred) {
            deferredStreamingLeads.add(lead.id);
            anyDeferred = true;
          } else {
            deferredStreamingLeads.delete(lead.id);
            if (hist.serialized && hist.serialized.length >= LARGE_HISTORY_DEFER_BYTES && Array.isArray(lead.messages) && lead.messages.at(-1)?.streaming === true) {
              largeStreamingSerializedThisTick += 1;
            }
          }
          histories.push(hist);
        }
        const { messages, ...rest } = lead;
        if (Array.isArray(rest.workers)) {
          rest.workers = rest.workers.map((w) => {
            if (!w || typeof w !== 'object' || !Array.isArray(w.logs)) return w;
            const { logs, ...wRest } = w;
            return wRest;
          });
        }
        return rest;
      }) };
    if (anyDeferred) scheduleDeferredStreamingFlush();
    const serialized = scrubWorkerRunTokens(JSON.stringify(compact));
    return { serialized, stateDigest: digest(serialized), histories };
  }

  function loadSplitHistories(state) {
    if (state?.historyFormat !== HISTORY_FORMAT || !Array.isArray(state.leads)) return state;
    for (const lead of state.leads) {
      if (!lead || typeof lead.id !== 'string') continue;
      // Accept a hybrid written by an older/partial migration. Inline history is
      // authoritative for that lead; the next save rewrites it as split-v1.
      if (Array.isArray(lead.messages)) continue;
      const file = historyPath(lead.id);
      let raw;
      try {
        raw = fs.readFileSync(accessPath(file), 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT' && !fs.lstatSync(accessPath(file), { throwIfNoEntry: false })) {
          lead.messages = [];
          continue;
        }
        throw err;
      }
      let history = parseHistory(raw);
      let damaged = null;
      if (!history) {
        // One unreadable history (for example zero bytes left by a power loss during a save) must not stop
        // the hub for every lead. Its bytes are kept under a new name; the previous copy is used when valid.
        const setAside = setAsideDamagedHistory(file);
        let previous = null;
        try { previous = parseHistory(fs.readFileSync(accessPath(previousHistoryPath(file)), 'utf8')); } catch {}
        damaged = { setAside, restored: Boolean(previous) };
        history = previous || { messages: [] };
        health.historyRecoveries = [...(health.historyRecoveries || []),
          { leadId: lead.id, setAside, restoredFromPrevious: Boolean(previous), at: new Date().toISOString() }].slice(-20);
        health.lastError = `Recovered unreadable lead history for ${lead.id} (kept as ${setAside})`;
      }
      lead.messages = history.messages;
      if (damaged) {
        lead.messages.push({
          id: `m_${crypto.randomBytes(4).toString('hex')}`,
          role: 'system',
          kind: 'history_recovered',
          at: new Date().toISOString(),
          text: damaged.restored
            ? `This lead's saved conversation could not be read after the computer stopped unexpectedly. The previous saved copy was restored, so the last messages before the stop may be missing. The unreadable file was kept as ${damaged.setAside}.`
            : `This lead's saved conversation could not be read after the computer stopped unexpectedly, and no earlier copy was available, so the conversation shown here starts again. The lead keeps its settings and workers. The unreadable file was kept as ${damaged.setAside}.`,
        });
      }
      const savedWorkerLogs = history.workerLogs && typeof history.workerLogs === 'object' ? history.workerLogs : null;
      if (Array.isArray(lead.workers)) {
        for (const w of lead.workers) {
          if (w && typeof w === 'object' && !Array.isArray(w.logs)) {
            w.logs = (savedWorkerLogs && Array.isArray(savedWorkerLogs[w.id])) ? savedWorkerLogs[w.id] : [];
          }
        }
      }
      if (damaged) historyDigests.delete(lead.id);
      else {
        historyDigests.set(lead.id, digest(raw));
        lastLeadWriteAt.set(lead.id, Date.now());
      }
    }
    return state;
  }

  function validateCandidate(parsed, validate) {
    if (typeof validate === 'function') return Boolean(validate(parsed));
    return Boolean(validateState(parsed));
  }

  function quarantineCorruptBytes(raw, baseName = `${stateFilename}.corrupt-${corruptTimestamp()}-${crypto.randomUUID().slice(0, 8)}`) {
    let backupName, backupPath;
    let fd;
    for (let attempt = 0; ; attempt++) {
      backupName = attempt ? `${baseName}-${attempt}` : baseName;
      backupPath = path.join(dir, backupName);
      try {
        fd = fs.openSync(accessPath(backupPath), 'wx', 0o600);
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        if (fs.readFileSync(accessPath(backupPath)).equals(raw)) return { backupName, backupPath };
        // Keep an incomplete archive from an interrupted write for inspection.
      }
    }
    try {
      try {
        fs.writeFileSync(fd, raw);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (process.platform !== 'win32') {
        const parent = fs.openSync(accessPath(dir), 'r');
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      }
    } catch (err) {
      try { fs.unlinkSync(accessPath(backupPath)); } catch {}
      throw err;
    }
    return { backupName, backupPath };
  }

  function tryLoadBackup(validate) {
    let bakRaw;
    try {
      bakRaw = fs.readFileSync(accessPath(backupFile));
    } catch (err) {
      if (err.code === 'ENOENT' && !fs.lstatSync(accessPath(backupFile), { throwIfNoEntry: false })) {
        return { present: false, ok: false, reason: 'No backup file', state: null };
      }
      throw err;
    }
    const parsedBak = parseStrictJson(bakRaw);
    if (parsedBak.ok && validateCandidate(parsedBak.parsed, validate)) {
      return { present: true, ok: true, reason: null, state: parsedBak.parsed };
    }
    // The next normal rotation replaces .bak. Preserve its exact bytes first.
    const digest = crypto.createHash('sha256').update(bakRaw).digest('hex');
    const { backupPath } = quarantineCorruptBytes(bakRaw, `${path.basename(backupFile)}.corrupt-${digest}`);
    const reason = parsedBak.ok ? 'Backup failed structural validation' : parsedBak.reason;
    return { present: true, ok: false, reason, state: null, quarantinePath: backupPath };
  }

  function writeBackupIfExistingValidSync() {
    if (preserveLegacyBackup) return false;
    const resolvedStatePath = accessPath(stateFile);
    const bakTmp = `${backupFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    const resolvedBakTmp = accessPath(bakTmp);
    const resolvedBak = accessPath(backupFile);

    let backupContents = null;
    if (statMatchesLastCommit(resolvedStatePath) && lastCommittedSerialized !== null) {
      if (process.platform !== 'win32' && lastCommittedStat.size >= HARDLINK_BACKUP_MIN_BYTES) {
        let linked = false;
        try {
          fs.linkSync(resolvedStatePath, resolvedBakTmp);
          linked = true;
          for (let attempt = 0; ; attempt++) {
            const wait = replaceOrWait(resolvedBakTmp, resolvedBak, attempt);
            if (!wait) break;
            Atomics.wait(syncWait, 0, 0, wait);
          }
          try { ensurePrivateModeSync(resolvedBak, 0o600); } catch {}
          health.backupCount += 1;
          return true;
        } catch (err) {
          if (linked) try { fs.unlinkSync(resolvedBakTmp); } catch {}
          if (!['EXDEV', 'EPERM', 'EMLINK', 'ENOSYS', 'EOPNOTSUPP'].includes(err?.code)) throw err;
        }
      }
      backupContents = lastCommittedSerialized;
    } else {
      let existingRaw;
      try {
        existingRaw = fs.readFileSync(resolvedStatePath);
      } catch (err) {
        if (err.code === 'ENOENT' && !fs.lstatSync(resolvedStatePath, { throwIfNoEntry: false })) return false;
        throw err;
      }
      const check = parseStrictJson(existingRaw);
      if (!check.ok || !validateState(check.parsed)) return false;
      backupContents = scrubWorkerRunTokens(existingRaw.toString('utf8'));
    }

    let bfd = null;
    try {
      bfd = fs.openSync(resolvedBakTmp, 'w', 0o600);
      fs.writeFileSync(bfd, backupContents, 'utf8');
      fs.closeSync(bfd);
      bfd = null;
      try { ensurePrivateModeSync(resolvedBakTmp, 0o600); } catch {}
      for (let attempt = 0; ; attempt++) {
        const wait = replaceOrWait(resolvedBakTmp, resolvedBak, attempt);
        if (!wait) break;
        Atomics.wait(syncWait, 0, 0, wait);
      }
      try { ensurePrivateModeSync(resolvedBak, 0o600); } catch {}
      health.backupCount += 1;
      return true;
    } catch (err) {
      if (bfd !== null) {
        try { fs.closeSync(bfd); } catch {}
      }
      try { fs.unlinkSync(resolvedBakTmp); } catch {}
      throw err;
    }
  }

  // A hub that is stopped in the middle of a save leaves its temp file behind, and nothing ever
  // picked those up: they stayed in the state folder for good, each a full copy of the state. At
  // start, the temp files of processes that no longer exist are moved into one side folder. They
  // are moved, never deleted, so a person can still inspect them.
  const ORPHAN_TEMP_MIN_AGE_MS = 10 * 60 * 1000;
  function setAsideOrphanedTempFiles() {
    const moved = [];
    let names;
    try { names = fs.readdirSync(accessPath(dir)); } catch { return moved; }
    const escaped = stateFilename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tempRe = new RegExp(`^${escaped}(?:\\.bak)?\\.tmp\\.(\\d+)\\.[0-9a-f]+$`);
    const sideDir = path.join(dir, 'orphaned-temp');
    for (const name of names) {
      const match = tempRe.exec(name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid === process.pid) continue;
      let alive = true;
      try { process.kill(pid, 0); } catch (err) { alive = err?.code === 'EPERM'; }
      if (alive) continue;
      const from = path.join(dir, name);
      try {
        // lstat: a link with a temp-file name is never followed or moved.
        const stat = fs.lstatSync(accessPath(from));
        if (!stat.isFile() || Date.now() - stat.mtimeMs < ORPHAN_TEMP_MIN_AGE_MS) continue;
        fs.mkdirSync(accessPath(sideDir), { recursive: true, mode: 0o700 });
        fs.renameSync(accessPath(from), accessPath(path.join(sideDir, name)));
        moved.push(name);
      } catch { /* Leave a file that cannot be moved exactly where it is. */ }
    }
    return moved;
  }

  function load(createFallback, validate) {
    try { setAsideOrphanedTempFiles(); } catch { /* Housekeeping must never block a start. */ }
    const resolveFallback = () => (typeof createFallback === 'function' ? createFallback() : null);
    const hydrate = (candidate) => {
      const hasInlineHistory = Array.isArray(candidate?.leads)
        && candidate.leads.some(lead => Array.isArray(lead?.messages));
      if (hasInlineHistory) legacyMigrationPending = true;
      const state = loadSplitHistories(candidate);
      if (state?.historyFormat === HISTORY_FORMAT && !hasInlineHistory) lastStateDigest = prepareState(state).stateDigest;
      return state;
    };

    let raw;
    try {
      raw = fs.readFileSync(accessPath(stateFile));
    } catch (err) {
      if (err.code === 'ENOENT' && !fs.lstatSync(accessPath(stateFile), { throwIfNoEntry: false })) {
        const bak = tryLoadBackup(validate);
        if (bak.ok) {
          const diagnostic = {
            code: 'recovered_from_backup_missing_primary',
            reason: 'Primary state file missing',
            backupReason: null,
            stateFile,
            backupFile,
            quarantinePath: null,
            restoredFrom: backupFile,
          };
          health.recoveredFromBackup = true;
          health.lastDiagnostic = diagnostic;
          health.lastError = `Recovered missing primary state from ${path.basename(backupFile)}`;
          return {
            state: hydrate(bak.state),
            recovered: true,
            recoveredFromBackup: true,
            backupPath: null,
            quarantinePath: null,
            restoredFrom: backupFile,
            diagnostic,
          };
        }
        const diagnostic = bak.present ? {
          code: 'corrupt_backup_missing_primary',
          reason: 'Primary state file missing',
          backupReason: bak.reason,
          stateFile,
          backupFile,
          quarantinePath: null,
          backupQuarantinePath: bak.quarantinePath,
          restoredFrom: null,
        } : null;
        if (diagnostic) {
          health.recoveredFromBackup = false;
          health.lastDiagnostic = diagnostic;
          health.lastError = `Primary state missing and backup unusable (${bak.reason})`;
        }
        return {
          state: resolveFallback(),
          recovered: false,
          recoveredFromBackup: false,
          backupPath: null,
          quarantinePath: null,
          restoredFrom: null,
          diagnostic,
        };
      }
      throw err;
    }

    const parsedPrimary = parseStrictJson(raw);
    const reason = parsedPrimary.ok ? 'State failed structural validation' : parsedPrimary.reason;
    if (parsedPrimary.ok && validateCandidate(parsedPrimary.parsed, validate)) {
      health.recoveredFromBackup = false;
      health.lastDiagnostic = null;
      return {
        state: hydrate(parsedPrimary.parsed),
        recovered: false,
        recoveredFromBackup: false,
        backupPath: null,
        quarantinePath: null,
        restoredFrom: null,
        diagnostic: null,
      };
    }

    // Preserve the exact unreadable bytes (including malformed UTF-8) in a private 0600
    // quarantine file before removing the corrupted primary file.
    const bak = tryLoadBackup(validate);
    const { backupName, backupPath } = quarantineCorruptBytes(raw);
    try {
      fs.unlinkSync(accessPath(stateFile));
      if (process.platform !== 'win32') {
        const parent = fs.openSync(accessPath(dir), 'r');
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      }
    } catch {
      // Quarantine file is already durably synced on disk.
    }

    if (bak.ok) {
      const diagnostic = {
        code: 'recovered_from_backup',
        reason,
        backupReason: null,
        stateFile,
        backupFile,
        quarantinePath: backupPath,
        restoredFrom: backupFile,
      };
      health.recoveredFromCorrupt = backupName;
      health.recoveredFromBackup = true;
      health.lastDiagnostic = diagnostic;
      health.lastError = `Quarantined corrupt state (${reason}) -> ${backupName}; recovered from ${path.basename(backupFile)}`;
      return {
        state: hydrate(bak.state),
        recovered: true,
        recoveredFromBackup: true,
        backupPath,
        quarantinePath: backupPath,
        restoredFrom: backupFile,
        diagnostic,
      };
    }

    const diagnostic = {
      code: bak.present ? 'corrupt_primary_and_backup' : 'corrupt_primary_fallback',
      reason,
      backupReason: bak.present ? bak.reason : null,
      stateFile,
      backupFile,
      quarantinePath: backupPath,
      backupQuarantinePath: bak.quarantinePath || null,
      restoredFrom: null,
    };
    health.recoveredFromCorrupt = backupName;
    health.recoveredFromBackup = false;
    health.lastDiagnostic = diagnostic;
    health.lastError = bak.present
      ? `Quarantined corrupt state (${reason}) -> ${backupName}; backup unusable (${bak.reason})`
      : `Recovered corrupt state (${reason}) -> ${backupName}`;
    return {
      state: resolveFallback(),
      recovered: true,
      recoveredFromBackup: false,
      backupPath,
      quarantinePath: backupPath,
      restoredFrom: null,
      diagnostic,
    };
  }

  async function writeHistoryAtomic({ leadId, serialized, digest: nextDigest }, generation, revision) {
    const superseded = () => generation !== syncGeneration || directHistoryRevisions.get(leadId) > revision;
    if (superseded()) return null;
    if (historyDigests.get(leadId) === nextDigest || serialized === null) return null;
    await fsp.mkdir(accessPath(historyDir), { recursive: true, mode: 0o700 });
    const destination = historyPath(leadId);
    const tmp = `${destination}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    let handle = null;
    try {
      handle = await fsp.open(accessPath(tmp), 'w', 0o600);
      await handle.writeFile(serialized, 'utf8');
      await handle.close();
      handle = null;
      try { await fsp.chmod(accessPath(tmp), 0o600); } catch {}
      // Like the primary, publish without yielding between the final check,
      // rename and digest update. A Windows retry must recheck ownership.
      for (let attempt = 0; ; attempt++) {
        if (superseded()) {
          await fsp.unlink(accessPath(tmp));
          return null;
        }
        if (attempt === 0) keepPreviousHistorySync(destination);
        const wait = replaceOrWait(accessPath(tmp), accessPath(destination), attempt);
        if (!wait) break;
        await delay(wait);
      }
      scheduleAsyncFileSync(destination, accessPath);
      historyDigests.set(leadId, nextDigest);
      lastLeadWriteAt.set(leadId, Date.now());
      deferredStreamingLeads.delete(leadId);
      return accessPath(destination);
    } catch (err) {
      if (handle) try { await handle.close(); } catch {}
      try { await fsp.unlink(accessPath(tmp)); } catch {}
      throw err;
    }
  }

  function writeHistoryAtomicSync({ leadId, serialized, digest: nextDigest }) {
    if (historyDigests.get(leadId) === nextDigest || serialized === null) return null;
    fs.mkdirSync(accessPath(historyDir), { recursive: true, mode: 0o700 });
    const destination = historyPath(leadId);
    const tmp = `${destination}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    let fd = null;
    try {
      fd = fs.openSync(accessPath(tmp), 'w', 0o600);
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.closeSync(fd);
      fd = null;
      try { ensurePrivateModeSync(accessPath(tmp), 0o600); } catch {}
      keepPreviousHistorySync(destination);
      for (let attempt = 0; ; attempt++) {
        const wait = replaceOrWait(accessPath(tmp), accessPath(destination), attempt);
        if (!wait) break;
        Atomics.wait(syncWait, 0, 0, wait);
      }
      scheduleAsyncFileSync(destination, accessPath);
      try { ensurePrivateModeSync(accessPath(destination), 0o600); } catch {}
      historyDigests.set(leadId, nextDigest);
      lastLeadWriteAt.set(leadId, Date.now());
      deferredStreamingLeads.delete(leadId);
      return accessPath(destination);
    } catch (err) {
      if (fd !== null) try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(accessPath(tmp)); } catch {}
      throw err;
    }
  }

  async function atomicWriteFsync({ serialized, stateDigest, histories, generation, revision }) {
    const writtenHistories = [];
    try {
      for (const history of histories) {
        const writtenPath = await writeHistoryAtomic(history, generation, revision);
        if (writtenPath) writtenHistories.push(writtenPath);
        if (generation !== syncGeneration) return;
      }
      if (stateFileMatches(stateDigest)) {
        if (writtenHistories.length) scheduleDurabilitySync(writtenHistories);
        health.healthy = true;
        health.lastError = null;
        return;
      }
    } catch (err) {
      if (generation !== syncGeneration) return;
      health.healthy = false;
      health.lastError = err?.message || 'history write failed';
      return;
    }
    const tmp = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    let bakTmp = null;
    let handle = null;
    let bakHandle = null;
    try {
      handle = await fsp.open(accessPath(tmp), 'w', 0o600);
      await handle.writeFile(serialized, 'utf8');
      await handle.close();
      handle = null;
      try { await fsp.chmod(accessPath(tmp), 0o600); } catch {}

      if (generation !== syncGeneration) {
        await fsp.unlink(accessPath(tmp));
        return;
      }

      // Prepare single previous-good backup only if existing stateFile is valid JSON.
      const resolvedStatePath = accessPath(stateFile);
      if (!preserveLegacyBackup) {
        if (statMatchesLastCommit(resolvedStatePath) && lastCommittedSerialized !== null) {
          bakTmp = `${backupFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
          let linked = false;
          if (process.platform !== 'win32' && lastCommittedStat.size >= HARDLINK_BACKUP_MIN_BYTES) {
            try {
              await fsp.link(resolvedStatePath, accessPath(bakTmp));
              linked = true;
            } catch (err) {
              if (!['EXDEV', 'EPERM', 'EMLINK', 'ENOSYS', 'EOPNOTSUPP'].includes(err?.code)) throw err;
            }
          }
          if (!linked) {
            bakHandle = await fsp.open(accessPath(bakTmp), 'w', 0o600);
            await bakHandle.writeFile(lastCommittedSerialized, 'utf8');
            await bakHandle.close();
            bakHandle = null;
            try { await fsp.chmod(accessPath(bakTmp), 0o600); } catch {}
          }
        } else {
          let existingRaw = null;
          try {
            // A synchronous Windows admission can run between readFile's open and
            // close callbacks. Close our own reader before yielding so it cannot
            // deny that admission's rename while the main thread waits for it.
            existingRaw = process.platform === 'win32' ? fs.readFileSync(resolvedStatePath) : await fsp.readFile(resolvedStatePath);
          } catch (err) {
            if (err.code !== 'ENOENT' || fs.lstatSync(resolvedStatePath, { throwIfNoEntry: false })) throw err;
          }
          if (existingRaw) {
            const check = parseStrictJson(existingRaw);
            if (check.ok && validateState(check.parsed)) {
              bakTmp = `${backupFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
              bakHandle = await fsp.open(accessPath(bakTmp), 'w', 0o600);
              await bakHandle.writeFile(scrubWorkerRunTokens(existingRaw.toString('utf8')), 'utf8');
              await bakHandle.close();
              bakHandle = null;
              try { await fsp.chmod(accessPath(bakTmp), 0o600); } catch {}
            }
          }
        }
      }

      if (bakTmp) {
        for (let attempt = 0; ; attempt++) {
          if (generation !== syncGeneration) {
            try { await fsp.unlink(accessPath(tmp)); } catch {}
            try { await fsp.unlink(accessPath(bakTmp)); } catch {}
            return;
          }
          const wait = replaceOrWait(accessPath(bakTmp), accessPath(backupFile), attempt);
          if (!wait) break;
          await delay(wait);
        }
        bakTmp = null;
        try { await fsp.chmod(accessPath(backupFile), 0o600); } catch {}
        health.backupCount += 1;
      }
      // No await between checking the generation and replacing the primary.
      for (let attempt = 0; ; attempt++) {
        if (generation !== syncGeneration) {
          try { await fsp.unlink(accessPath(tmp)); } catch {}
          return;
        }
        const wait = replaceOrWait(accessPath(tmp), accessPath(stateFile), attempt);
        if (!wait) break;
        await delay(wait);
      }
      if (generation !== syncGeneration) return;
      recordCommittedStat(serialized);
      scheduleDurabilitySync([accessPath(stateFile), ...writtenHistories]);
      health.healthy = true;
      health.writeCount += 1;
      health.lastSavedAt = new Date().toISOString();
      health.lastError = null;
      lastStateDigest = stateDigest;
      if (legacyMigrationPending) {
        legacyMigrationPending = false;
        preserveLegacyBackup = true;
      }
    } catch (err) {
      if (handle) {
        try { await handle.close(); } catch {}
      }
      if (bakHandle) {
        try { await bakHandle.close(); } catch {}
      }
      try { await fsp.unlink(accessPath(tmp)); } catch {}
      if (bakTmp) {
        try { await fsp.unlink(accessPath(bakTmp)); } catch {}
      }
      if (generation !== syncGeneration) return;
      health.healthy = false;
      health.lastError = err?.message || 'atomic write failed';
    }
  }

  async function drainWriteQueue() {
    while (pendingSave !== null) {
      const save = pendingSave;
      pendingSave = null;
      let payload;
      try {
        payload = save.snapshot ?? prepareState(save.liveState, { deferStreaming: !flushingNow });
      } catch (err) {
        health.healthy = false;
        health.lastError = err?.message || 'state serialization failed';
        continue;
      }
      await atomicWriteFsync({ ...payload, generation: save.generation, revision: save.revision });
    }
  }

  // Only the server's shared state can opt into reading the latest value at
  // drain time. Other callers keep their immutable enqueue-time snapshot.
  function enqueueSave(data, { deferSerialization = false } = {}) {
    try {
      if (deferSerialization) lastLiveStateRef = data;
      pendingSave = deferSerialization
        ? { liveState: data, generation: syncGeneration, revision: historyRevision }
        : { snapshot: prepareState(data), generation: syncGeneration, revision: historyRevision };
    } catch (err) {
      health.healthy = false;
      health.lastError = err?.message || 'state serialization failed';
      return Promise.resolve();
    }
    if (!drainPromise) scheduleDrain();
    return drainPromise;
  }

  function scheduleDrain() {
    drainPromise = new Promise(resolve => { drainResolve = resolve; });
    drainTimer = setTimeout(async () => {
      drainTimer = null;
      try { await drainWriteQueue(); } finally {
        const done = drainResolve;
        drainResolve = null;
        drainPromise = null;
        done?.();
        if (pendingSave !== null) scheduleDrain();
      }
    }, ENQUEUE_COALESCE_MS);
  }

  function saveSync(data, options = {}) {
    syncGeneration += 1;
    pendingSave = null;
    if (deferredFlushTimer) {
      clearTimeout(deferredFlushTimer);
      deferredFlushTimer = null;
    }
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
      drainResolve?.();
      drainResolve = null;
      drainPromise = null;
    }
    const tmp = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    let fd = null;
    let committed = false;
    try {
      const { serialized, stateDigest, histories } = prepareState(data, options);
      const writtenHistories = [];
      for (const history of histories) {
        const writtenPath = writeHistoryAtomicSync(history);
        if (writtenPath) writtenHistories.push(writtenPath);
      }
      if (stateFileMatches(stateDigest)) {
        if (writtenHistories.length) scheduleDurabilitySync(writtenHistories);
        health.healthy = true;
        health.lastError = null;
        return true;
      }
      fd = fs.openSync(accessPath(tmp), 'w', 0o600);
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.closeSync(fd);
      fd = null;
      try { ensurePrivateModeSync(accessPath(tmp), 0o600); } catch {}
      writeBackupIfExistingValidSync();
      for (let attempt = 0; ; attempt++) {
        const wait = replaceOrWait(accessPath(tmp), accessPath(stateFile), attempt);
        if (!wait) break;
        Atomics.wait(syncWait, 0, 0, wait);
      }
      committed = true;
      try { ensurePrivateModeSync(accessPath(stateFile), 0o600); } catch {}
      recordCommittedStat(serialized);
      scheduleDurabilitySync([accessPath(stateFile), ...writtenHistories]);
      health.healthy = true;
      health.writeCount += 1;
      health.lastSavedAt = new Date().toISOString();
      health.lastError = null;
      lastStateDigest = stateDigest;
      if (legacyMigrationPending) {
        legacyMigrationPending = false;
        preserveLegacyBackup = true;
      }
      return true;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      try { fs.unlinkSync(accessPath(tmp)); } catch {}
      health.healthy = false;
      health.lastError = err?.message || 'sync save failed';
      // Once the rename is visible, rolling back memory would resurrect an already
      // admitted item. Report a later directory-sync error through store health.
      return committed;
    }
  }

  function appendEvent(entry = {}) {
    const sanitized = {
      at: new Date().toISOString(),
      ...sanitizeForAudit(entry),
    };
    const line = `${scrubWorkerRunTokens(JSON.stringify(sanitized))}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');

    auditChain = auditChain.then(async () => {
      try {
        let curSize = 0;
        try {
          const st = await fsp.stat(accessPath(auditFile));
          curSize = st.size;
        } catch {
          curSize = 0;
        }
        if (curSize > 0 && (curSize + lineBytes) > auditMaxBytes) {
          try { await fsp.unlink(accessPath(auditRotatedFile)); } catch {}
          await fsp.rename(accessPath(auditFile), accessPath(auditRotatedFile));
          try { await fsp.chmod(accessPath(auditRotatedFile), 0o600); } catch {}
        }
        await fsp.appendFile(accessPath(auditFile), line, { encoding: 'utf8', mode: 0o600 });
        try { await fsp.chmod(accessPath(auditFile), 0o600); } catch {}
        health.auditCount += 1;
        return true;
      } catch (err) {
        health.lastError = err?.message || 'audit append failed';
        return false;
      }
    });
    return auditChain;
  }

  async function flush() {
    flushingNow = true;
    if (deferredFlushTimer) {
      clearTimeout(deferredFlushTimer);
      deferredFlushTimer = null;
    }
    try {
      if (deferredStreamingLeads.size > 0 && lastLiveStateRef && pendingSave === null) {
        pendingSave = { liveState: lastLiveStateRef, generation: syncGeneration, revision: historyRevision };
      }
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
        await drainWriteQueue();
        drainResolve?.();
        drainResolve = null;
        drainPromise = null;
      }
      let flushingAudit;
      do {
        if (!drainPromise && pendingSave !== null) {
          drainPromise = drainWriteQueue().finally(() => { drainPromise = null; });
        }
        flushingAudit = auditChain;
        await Promise.all([drainPromise, flushingAudit]);
      } while (drainPromise || pendingSave !== null || flushingAudit !== auditChain);
      await drainDurabilitySyncNow();
    } finally {
      flushingNow = false;
    }
  }

  function readRecentEvents(limit = 50, { includeRotated = false } = {}) {
    try {
      const files = includeRotated ? [auditRotatedFile, auditFile] : [auditFile];
      const lines = files.map(accessPath).filter((file) => fs.existsSync(file))
        .flatMap((file) => fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean));
      return lines.slice(-Math.max(1, limit)).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  function scanAudit(visit) {
    // Serialize the scan with appends so one file cannot rotate into the other mid-read.
    const scan = auditChain.then(async () => {
      const coverage = { rotated: false, oldestAt: null, malformedLines: 0 };
      let oldestMs = Infinity;
      for (const file of [auditRotatedFile, auditFile]) {
        let handle;
        try {
          handle = await fsp.open(accessPath(file), 'r');
        } catch (err) {
          if (err.code === 'ENOENT') continue;
          throw err;
        }
        if (file === auditRotatedFile) coverage.rotated = true;
        const stream = handle.createReadStream({ encoding: 'utf8' });
        const lines = createInterface({ input: stream, crlfDelay: Infinity });
        for await (const line of lines) {
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); } catch {}
          const atMs = typeof event?.at === 'string' ? Date.parse(event.at) : NaN;
          if (!Number.isFinite(atMs) || typeof event.type !== 'string') {
            coverage.malformedLines += 1;
            continue;
          }
          oldestMs = Math.min(oldestMs, atMs);
          visit(event, atMs);
        }
      }
      if (Number.isFinite(oldestMs)) coverage.oldestAt = new Date(oldestMs).toISOString();
      return coverage;
    });
    auditChain = scan.catch(() => {});
    return scan;
  }

  function saveLeadHistorySync(lead) {
    if (!lead || typeof lead.id !== 'string' || !lead.id.trim()) return false;
    try {
      const writtenPath = writeHistoryAtomicSync(serializeLeadHistory(lead));
      if (writtenPath) scheduleDurabilitySync([writtenPath]);
      directHistoryRevisions.set(lead.id, ++historyRevision);
      return true;
    } catch (err) {
      health.lastError = err?.message || 'lead history save failed';
      return false;
    }
  }

  function readLeadHistory(leadId) {
    if (typeof leadId !== 'string' || !leadId.trim()) return null;
    const file = historyPath(leadId);
    let raw;
    try {
      raw = fs.readFileSync(accessPath(file), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    const parsed = parseStrictJson(Buffer.from(raw));
    if (!parsed.ok || !isValidStateObject(parsed.parsed) || !Array.isArray(parsed.parsed.messages)) {
      return null;
    }
    const savedWorkerLogs = parsed.parsed.workerLogs && typeof parsed.parsed.workerLogs === 'object'
      ? parsed.parsed.workerLogs
      : {};
    return {
      leadId: typeof parsed.parsed.leadId === 'string' && parsed.parsed.leadId.trim() ? parsed.parsed.leadId.trim() : leadId,
      messages: parsed.parsed.messages,
      workerLogs: savedWorkerLogs,
    };
  }

  function listLeadHistoryIds() {
    let entries;
    try {
      entries = fs.readdirSync(accessPath(historyDir), { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.includes('.tmp.')) continue;
      const fileId = entry.name.slice(0, -'.json'.length);
      if (!fileId) continue;
      const fullPath = path.join(historyDir, entry.name);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(accessPath(fullPath)).mtimeMs; } catch {}
      out.push({ fileId, mtimeMs });
    }
    return out;
  }

  function getLeadHistoryRevision(leadId) {
    if (typeof leadId !== 'string' || !leadId.trim()) return '0:';
    return `${directHistoryRevisions.get(leadId) || 0}:${historyDigests.get(leadId) || ''}`;
  }

  function getHealth() {
    return { ...health };
  }

  return {
    stateFile,
    backupFile,
    auditFile,
    auditRotatedFile,
    load,
    enqueueSave,
    saveSync,
    saveLeadHistorySync,
    readLeadHistory,
    getLeadHistoryRevision,
    listLeadHistoryIds,
    appendEvent,
    flush,
    readRecentEvents,
    scanAudit,
    getHealth,
  };
}
