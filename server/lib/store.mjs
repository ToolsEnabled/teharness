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
import { parseLocalJson } from './local-json.mjs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';

import { scrubSecrets, scrubWorkerRunTokens } from './safety-guard.mjs';

export const DEFAULT_AUDIT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const HISTORY_FORMAT = 'split-v1';
const ENQUEUE_COALESCE_MS = 1500;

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

  let pendingSerialized = null;
  let syncGeneration = 0;
  let drainPromise = null;
  let drainTimer = null;
  let drainResolve = null;
  let lastStateDigest = null;
  let legacyMigrationPending = false;
  let preserveLegacyBackup = false;
  const historyDigests = new Map();
  let auditChain = Promise.resolve();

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
    try {
      return digest(fs.readFileSync(accessPath(stateFile))) === nextDigest;
    } catch {
      return false;
    }
  }

  function serializeLeadHistory(lead) {
    const list = Array.isArray(lead?.messages) ? lead.messages : [];
    const workerLogs = {};
    if (Array.isArray(lead?.workers)) {
      for (const w of lead.workers) {
        if (w && typeof w === 'object' && w.id && Array.isArray(w.logs) && w.logs.length > 0) {
          workerLogs[w.id] = w.logs;
        }
      }
    }
    const historyObj = Object.keys(workerLogs).length
      ? { historyFormat: HISTORY_FORMAT, leadId: lead.id, messages: list, workerLogs }
      : { historyFormat: HISTORY_FORMAT, leadId: lead.id, messages: list };
    const serialized = scrubWorkerRunTokens(JSON.stringify(historyObj, null, 2));
    return { leadId: lead.id, serialized, digest: digest(serialized) };
  }

  function prepareState(data) {
    const split = Array.isArray(data?.leads)
      && data.leads.some((lead) => lead && typeof lead.id === 'string' && Array.isArray(lead.messages));
    if (!split && data?.historyFormat !== HISTORY_FORMAT) {
      const serialized = scrubWorkerRunTokens(JSON.stringify(data, null, 2));
      return { serialized, stateDigest: digest(serialized), histories: [] };
    }
    const histories = [];
    const compact = { ...data, historyFormat: HISTORY_FORMAT,
      leads: (data.leads || []).map((lead) => {
        if (!lead || typeof lead !== 'object') return lead;
        histories.push(serializeLeadHistory(lead));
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
    const serialized = scrubWorkerRunTokens(JSON.stringify(compact, null, 2));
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
      const parsed = parseStrictJson(Buffer.from(raw));
      if (!parsed.ok || !isValidStateObject(parsed.parsed) || !Array.isArray(parsed.parsed.messages)) {
        throw new Error(`Invalid split lead history for ${lead.id}`);
      }
      lead.messages = parsed.parsed.messages;
      const savedWorkerLogs = parsed.parsed.workerLogs && typeof parsed.parsed.workerLogs === 'object' ? parsed.parsed.workerLogs : null;
      if (Array.isArray(lead.workers)) {
        for (const w of lead.workers) {
          if (w && typeof w === 'object' && !Array.isArray(w.logs)) {
            w.logs = (savedWorkerLogs && Array.isArray(savedWorkerLogs[w.id])) ? savedWorkerLogs[w.id] : [];
          }
        }
      }
      historyDigests.set(lead.id, digest(raw));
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
    let existingRaw;
    try {
      existingRaw = fs.readFileSync(resolvedStatePath);
    } catch (err) {
      if (err.code === 'ENOENT' && !fs.lstatSync(resolvedStatePath, { throwIfNoEntry: false })) return false;
      throw err;
    }
    const check = parseStrictJson(existingRaw);
    if (!check.ok || !validateState(check.parsed)) return false;

    const bakTmp = `${backupFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    let bfd = null;
    try {
      bfd = fs.openSync(accessPath(bakTmp), 'w', 0o600);
      fs.writeFileSync(bfd, scrubWorkerRunTokens(existingRaw.toString('utf8')), 'utf8');
      fs.fsyncSync(bfd);
      fs.closeSync(bfd);
      bfd = null;
      try { fs.chmodSync(accessPath(bakTmp), 0o600); } catch {}
      for (let attempt = 0; ; attempt++) {
        const wait = replaceOrWait(accessPath(bakTmp), accessPath(backupFile), attempt);
        if (!wait) break;
        Atomics.wait(syncWait, 0, 0, wait);
      }
      try { fs.chmodSync(accessPath(backupFile), 0o600); } catch {}
      health.backupCount += 1;
      return true;
    } catch (err) {
      if (bfd !== null) {
        try { fs.closeSync(bfd); } catch {}
      }
      try { fs.unlinkSync(accessPath(bakTmp)); } catch {}
      throw err;
    }
  }

  function load(createFallback, validate) {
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

  async function writeHistoryAtomic({ leadId, serialized, digest: nextDigest }, generation) {
    if (historyDigests.get(leadId) === nextDigest) return;
    await fsp.mkdir(accessPath(historyDir), { recursive: true, mode: 0o700 });
    const destination = historyPath(leadId);
    const tmp = `${destination}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    let handle = null;
    try {
      handle = await fsp.open(accessPath(tmp), 'w', 0o600);
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      if (generation !== syncGeneration) {
        await fsp.unlink(accessPath(tmp));
        return;
      }
      try { await fsp.chmod(accessPath(tmp), 0o600); } catch {}
      await fsp.rename(accessPath(tmp), accessPath(destination));
      try { await fsp.chmod(accessPath(destination), 0o600); } catch {}
      historyDigests.set(leadId, nextDigest);
    } catch (err) {
      if (handle) try { await handle.close(); } catch {}
      try { await fsp.unlink(accessPath(tmp)); } catch {}
      throw err;
    }
  }

  function writeHistoryAtomicSync({ leadId, serialized, digest: nextDigest }) {
    if (historyDigests.get(leadId) === nextDigest) return;
    fs.mkdirSync(accessPath(historyDir), { recursive: true, mode: 0o700 });
    const destination = historyPath(leadId);
    const tmp = `${destination}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    let fd = null;
    try {
      fd = fs.openSync(accessPath(tmp), 'w', 0o600);
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      try { fs.chmodSync(accessPath(tmp), 0o600); } catch {}
      for (let attempt = 0; ; attempt++) {
        const wait = replaceOrWait(accessPath(tmp), accessPath(destination), attempt);
        if (!wait) break;
        Atomics.wait(syncWait, 0, 0, wait);
      }
      try { fs.chmodSync(accessPath(destination), 0o600); } catch {}
      historyDigests.set(leadId, nextDigest);
    } catch (err) {
      if (fd !== null) try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(accessPath(tmp)); } catch {}
      throw err;
    }
  }

  async function atomicWriteFsync({ serialized, stateDigest, histories, generation }) {
    try {
      for (const history of histories) {
        await writeHistoryAtomic(history, generation);
        if (generation !== syncGeneration) return;
      }
      if (stateFileMatches(stateDigest)) {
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
      await handle.sync();
      await handle.close();
      handle = null;
      try { await fsp.chmod(accessPath(tmp), 0o600); } catch {}

      if (generation !== syncGeneration) {
        await fsp.unlink(accessPath(tmp));
        return;
      }

      // Prepare single previous-good backup only if existing stateFile is valid JSON.
      let existingRaw = null;
      const resolvedStatePath = accessPath(stateFile);
      try {
        // A synchronous Windows admission can run between readFile's open and
        // close callbacks. Close our own reader before yielding so it cannot
        // deny that admission's rename while the main thread waits for it.
        existingRaw = process.platform === 'win32' ? fs.readFileSync(resolvedStatePath) : await fsp.readFile(resolvedStatePath);
      } catch (err) {
        if (err.code !== 'ENOENT' || fs.lstatSync(resolvedStatePath, { throwIfNoEntry: false })) throw err;
      }
      if (existingRaw && !preserveLegacyBackup) {
        const check = parseStrictJson(existingRaw);
        if (check.ok && validateState(check.parsed)) {
          bakTmp = `${backupFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
          bakHandle = await fsp.open(accessPath(bakTmp), 'w', 0o600);
          await bakHandle.writeFile(scrubWorkerRunTokens(existingRaw.toString('utf8')), 'utf8');
          await bakHandle.sync();
          await bakHandle.close();
          bakHandle = null;
          try { await fsp.chmod(accessPath(bakTmp), 0o600); } catch {}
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
      if (process.platform !== 'win32') {
        const parent = await fsp.open(accessPath(dir), 'r');
        try { await parent.sync(); } finally { await parent.close(); }
      }
      if (generation !== syncGeneration) return;
      try { await fsp.chmod(accessPath(stateFile), 0o600); } catch {}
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
    while (pendingSerialized !== null) {
      const payload = pendingSerialized;
      pendingSerialized = null;
      await atomicWriteFsync(payload);
    }
  }

  function enqueueSave(data) {
    try {
      pendingSerialized = { ...prepareState(data), generation: syncGeneration };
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
        if (pendingSerialized !== null) scheduleDrain();
      }
    }, ENQUEUE_COALESCE_MS);
  }

  function saveSync(data) {
    syncGeneration += 1;
    pendingSerialized = null;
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
      const { serialized, stateDigest, histories } = prepareState(data);
      for (const history of histories) writeHistoryAtomicSync(history);
      if (stateFileMatches(stateDigest)) {
        health.healthy = true;
        health.lastError = null;
        return true;
      }
      fd = fs.openSync(accessPath(tmp), 'w', 0o600);
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      try { fs.chmodSync(accessPath(tmp), 0o600); } catch {}
      writeBackupIfExistingValidSync();
      for (let attempt = 0; ; attempt++) {
        const wait = replaceOrWait(accessPath(tmp), accessPath(stateFile), attempt);
        if (!wait) break;
        Atomics.wait(syncWait, 0, 0, wait);
      }
      committed = true;
      if (process.platform !== 'win32') {
        const parent = fs.openSync(accessPath(dir), 'r');
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      }
      try { fs.chmodSync(accessPath(stateFile), 0o600); } catch {}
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
      if (!drainPromise && pendingSerialized !== null) {
        drainPromise = drainWriteQueue().finally(() => { drainPromise = null; });
      }
      flushingAudit = auditChain;
      await Promise.all([drainPromise, flushingAudit]);
    } while (drainPromise || pendingSerialized !== null || flushingAudit !== auditChain);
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
      writeHistoryAtomicSync(serializeLeadHistory(lead));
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
    listLeadHistoryIds,
    appendEvent,
    flush,
    readRecentEvents,
    scanAudit,
    getHealth,
  };
}
