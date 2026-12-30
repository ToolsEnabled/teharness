'use strict';

// Durable, ordered lead alerts for one Fleet tree. The contract service is the
// only writer. Each reader passes its own cursor (`since`); nothing is consumed.
// Lines are one JSON object: {seq, dedupe, event}. `event` is the public record
// (no transcript, no secrets). The dedupe key stops a retried save from
// appending the same transition twice, including across a hub restart.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const LEAD_STATUSES = new Set(['completed', 'held', 'rework', 'paused', 'cancelled', 'closed']);
const MAX_WAIT_MS = 600000;
const DEFAULT_LIMIT = 100;
const DEFAULT_ASK_OPEN_MS = 60 * 60 * 1000;
const DEFAULT_IDLE_PROGRESS_MS = 60 * 60 * 1000;
const MAX_STALL_MS = 30 * 24 * 60 * 60 * 1000;

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function leadTransitions(previous, next) {
  const prevStatus = previous?.status ?? null;
  const nextStatus = next?.status ?? null;
  const prevOutcome = previous?.checkedOutcome?.status ?? null;
  const nextOutcome = next?.checkedOutcome?.status ?? null;
  const base = { previousStatus: prevStatus, newStatus: nextStatus, checkedOutcome: nextOutcome };
  const out = [];
  if (LEAD_STATUSES.has(nextStatus) && nextStatus !== prevStatus) out.push({ ...base, kind: nextStatus });
  else if (nextOutcome === 'verified' && prevOutcome !== 'verified') out.push({ ...base, kind: 'verified' });
  const seenAsks = new Set();
  const priorAsks = new Set();
  const priorAnswered = new Set();
  for (const ask of [...(previous?.asks || []), ...(previous?.blockingAsks || [])]) if (ask?.id) priorAsks.add(ask.id);
  for (const ask of [...(previous?.asks || []), ...(previous?.blockingAsks || [])]) if (ask?.id && ask.status === 'answered') priorAnswered.add(ask.id);
  for (const ask of [...(next?.asks || []), ...(next?.blockingAsks || [])]) {
    if (!ask?.id || (ask.status && ask.status !== 'open') || priorAsks.has(ask.id) || seenAsks.has(ask.id)) continue;
    seenAsks.add(ask.id);
    out.push({ ...base, kind: 'ask', askId: ask.id });
  }
  // A retained answer is a distinct transition: consumers must close the open
  // Ask even when its active worker could not receive a new turn immediately.
  // The confirmed answer operation is available before the next native read.
  const answered = new Set();
  const op = next?.operation, priorOp = previous?.operation;
  if (op?.kind === 'answer' && op.status === 'confirmed' && op.askId
    && !(priorOp?.kind === 'answer' && priorOp.status === 'confirmed'
      && priorOp.askId === op.askId && priorOp.answerDigest === op.answerDigest)) answered.add(op.askId);
  for (const ask of [...(next?.asks || []), ...(next?.blockingAsks || [])]) {
    if (ask?.id && ask.status === 'answered' && priorAsks.has(ask.id) && !priorAnswered.has(ask.id)) answered.add(ask.id);
  }
  for (const askId of answered) out.push({ ...base, kind: 'ask-answered', askId, onceKey: askId });
  const failedBefore = previous?.status === 'failed'
    || (previous?.recovery?.status === 'required' && previous?.execution?.status === 'failed');
  const failedNow = nextStatus === 'failed'
    || (next?.recovery?.status === 'required' && next?.execution?.status === 'failed');
  const stoppedBefore = previous?.recovery?.status === 'required' && previous?.execution?.status === 'stopped';
  const stoppedNow = next?.recovery?.status === 'required' && next?.execution?.status === 'stopped';
  if (failedNow && !failedBefore) out.push({ ...base, kind: 'worker-failed' });
  else if (stoppedNow && !stoppedBefore) out.push({ ...base, kind: 'worker-stopped' });
  return out;
}

function durationMs(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_STALL_MS ? value : fallback;
}

function ageMs(from, now) {
  const start = Date.parse(from);
  const end = Date.parse(now);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return end - start;
}

function routeIdentity(record) {
  const selection = record?.selection && typeof record.selection === 'object' ? record.selection : {};
  const configuration = selection.configuration && typeof selection.configuration === 'object' ? selection.configuration : {};
  const binding = record?.accountBinding && typeof record.accountBinding === 'object' ? record.accountBinding : {};
  return JSON.stringify({
    provider: configuration.provider || selection.provider || binding.provider || null,
    model: configuration.model || selection.model || binding.model || null,
    account: typeof binding.account === 'string' ? binding.account : (typeof configuration.account === 'string' ? configuration.account : null)
  });
}

function workItems(record) {
  const items = record?.reportedOutcome?.items;
  return Array.isArray(items) ? items : [];
}

function progressFingerprint(record) {
  return JSON.stringify(workItems(record).map(item => ({
    n: item?.n ?? null, taskRevision: item?.taskRevision ?? null, status: item?.status ?? null
  })));
}

function questionDigest(ask) {
  return typeof ask?.question === 'string' && ask.question ? hash(ask.question) : '';
}

function amendmentMarker(record) {
  const rows = Array.isArray(record?.amendments) ? record.amendments : [];
  const operation = record?.operation?.kind === 'amend'
    ? `${record.operation.status || ''}:${record.operation.amendment?.marker || ''}` : '';
  return `${rows.map(row => `${row?.marker || ''}:${row?.revision ?? ''}:${row?.at || ''}`).join('\0')}\n${operation}`;
}

function answerMovedContract(previous, next) {
  if (!previous) return false;
  return routeIdentity(previous) !== routeIdentity(next) || amendmentMarker(previous) !== amendmentMarker(next);
}

function workerIdle(record) {
  if (record?.cleanup?.status === 'retained-idle') return true;
  const nodeId = record?.execution?.nodeId;
  const members = record?.workforceMembers?.members;
  if (!nodeId || !Array.isArray(members)) return false;
  return members.some(member => member?.nodeId === nodeId && member.state === 'running' && member.turn === 'idle');
}

// Time and parked-ask alerts. `previous` is the retained contract. `progress`
// is this log's fingerprint clock. The result carries private once-keys and
// the next clock write; neither is a public event field.
function stallTransitions(previous, next, { now, askOpenMs, idleProgressMs, progress } = {}) {
  const askOpen = durationMs(askOpenMs, DEFAULT_ASK_OPEN_MS);
  const idleMs = durationMs(idleProgressMs, DEFAULT_IDLE_PROGRESS_MS);
  const base = {
    previousStatus: previous?.status ?? next?.status ?? null,
    newStatus: next?.status ?? null,
    checkedOutcome: next?.checkedOutcome?.status ?? null
  };
  const events = [];
  let nextDelayMs = null;
  const consider = delay => {
    if (!Number.isFinite(delay) || delay <= 0) return;
    if (nextDelayMs === null || delay < nextDelayMs) nextDelayMs = delay;
  };
  const seen = new Set();
  for (const ask of [...(next?.asks || []), ...(next?.blockingAsks || [])]) {
    if (!ask?.id || seen.has(ask.id)) continue;
    seen.add(ask.id);
    const open = !ask.status || ask.status === 'open';
    if (!open || typeof ask.filedAt !== 'string') continue;
    const age = ageMs(ask.filedAt, now);
    if (age === null || age < 0) continue;
    if (age >= askOpen) events.push({ ...base, kind: 'ask-open-too-long', askId: ask.id, onceKey: ask.id, at: now });
    else consider(askOpen - age);
  }
  const moved = answerMovedContract(previous, next);
  const parked = new Set();
  for (const ask of [...(next?.asks || []), ...(next?.blockingAsks || [])]) {
    if (!ask?.id || ask.status !== 'answered' || typeof ask.answeredAt !== 'string' || parked.has(ask.id) || moved) continue;
    parked.add(ask.id);
    const item = workItems(next).find(row => (row?.taskRevision ?? null) === (ask.taskRevision || 1));
    const blocked = item?.status === 'held' || item?.status === 'blocked';
    const digest = questionDigest(ask);
    const revision = ask.taskRevision || 1;
    const repeated = Boolean(digest) && [...(next?.asks || []), ...(next?.blockingAsks || [])].some(other =>
      other && other.id !== ask.id && (other.taskRevision || 1) === revision && questionDigest(other) === digest);
    if (blocked || repeated) events.push({ ...base, kind: 'ask-parked', askId: ask.id, onceKey: ask.id, at: now });
  }
  const fingerprint = progressFingerprint(next);
  let progressOut = null;
  if (fingerprint !== '[]') {
    const seenAt = progress?.fingerprint === fingerprint ? progress.seenAt : null;
    if (!seenAt) {
      // The first sight of this fingerprint starts the idle clock. Arm it in
      // the same observation, or a lead who only waits never hears the stall.
      progressOut = { fingerprint, seenAt: now };
      if (workerIdle(next)) {
        if (idleMs <= 0) events.push({ ...base, kind: 'idle-no-progress', onceKey: fingerprint, at: now });
        else consider(idleMs);
      }
    } else {
      const age = ageMs(seenAt, now);
      if (workerIdle(next) && age !== null && age >= idleMs)
        events.push({ ...base, kind: 'idle-no-progress', onceKey: fingerprint, at: now });
      else if (workerIdle(next) && age !== null && age >= 0) consider(idleMs - age);
    }
  }
  return { events, progress: progressOut, nextDelayMs };
}

function publicEvent(event) {
  const value = {
    seq: event.seq, contractId: event.contractId, idempotencyKey: event.idempotencyKey,
    previousStatus: event.previousStatus ?? null, newStatus: event.newStatus ?? null,
    checkedOutcome: typeof event.checkedOutcome === 'string' ? event.checkedOutcome : null,
    kind: event.kind, at: event.at
  };
  if (typeof event.askId === 'string' && event.askId) value.askId = event.askId;
  return value;
}

function openContractEventLog({ file, now = () => new Date().toISOString() } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError('Contract event log needs an absolute file path.');
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const entries = [];
  const keys = new Set();
  let head = 0;
  const contracts = new Map();
  const progress = new Map();
  const indexFile = `${file}.index.json`;
  const progressFile = `${file}.progress.json`;
  function loadIndex() {
    let raw;
    try { raw = fs.readFileSync(indexFile, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [contractId, idempotencyKey] of Object.entries(parsed)) {
      if (typeof contractId === 'string' && typeof idempotencyKey === 'string') contracts.set(contractId, idempotencyKey);
    }
  }
  function loadLog() {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const text = raw.endsWith('\n') || raw.length === 0 ? raw : raw.slice(0, raw.lastIndexOf('\n') + 1);
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || !Number.isSafeInteger(row.seq) || typeof row.dedupe !== 'string' || !row.event) continue;
      entries.push(row);
      keys.add(row.dedupe);
      if (row.seq > head) head = row.seq;
    }
  }
  function loadProgress() {
    let raw;
    try { raw = fs.readFileSync(progressFile, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [contractId, entry] of Object.entries(parsed)) {
      if (typeof contractId === 'string' && entry && typeof entry.fingerprint === 'string' && typeof entry.seenAt === 'string')
        progress.set(contractId, { fingerprint: entry.fingerprint, seenAt: entry.seenAt });
    }
  }
  loadIndex();
  loadProgress();
  loadLog();
  function writePrivate(target, text) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const fd = fs.openSync(temporary, 'w', 0o600);
    try { fs.writeSync(fd, text); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, target);
    if (process.platform !== 'win32') fs.chmodSync(target, 0o600);
  }
  function appendLine(line) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(file, 'a', 0o600);
    try { fs.writeSync(fd, line); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* the line is already durable */ } }
  }
  function remember(contractId, idempotencyKey) {
    if (typeof contractId !== 'string' || typeof idempotencyKey !== 'string') return;
    if (contracts.get(contractId) === idempotencyKey) return;
    contracts.set(contractId, idempotencyKey);
    writePrivate(indexFile, `${JSON.stringify(Object.fromEntries(contracts))}\n`);
  }
  function progressOf(contractId) {
    const entry = progress.get(contractId);
    return entry ? { fingerprint: entry.fingerprint, seenAt: entry.seenAt } : null;
  }
  function noteProgress(contractId, entry) {
    if (typeof contractId !== 'string' || typeof entry?.fingerprint !== 'string' || typeof entry?.seenAt !== 'string') return;
    const current = progress.get(contractId);
    if (current && current.fingerprint === entry.fingerprint && current.seenAt === entry.seenAt) return;
    progress.set(contractId, { fingerprint: entry.fingerprint, seenAt: entry.seenAt });
    writePrivate(progressFile, `${JSON.stringify(Object.fromEntries(progress))}\n`);
  }
  function append(input) {
    const revision = input?.revision;
    if (!Number.isSafeInteger(revision) || typeof input.contractId !== 'string' || typeof input.idempotencyKey !== 'string' || typeof input.kind !== 'string')
      throw new TypeError('A contract event needs a revision, contract, idempotency key and kind.');
    const identity = input.onceKey
      ? ['once', input.contractId, input.kind, input.askId || '', String(input.onceKey)]
      : [input.contractId, String(revision), input.kind, input.askId || ''];
    const dedupe = hash(identity.join('\0'));
    if (keys.has(dedupe)) return null;
    const event = publicEvent({
      seq: head + 1, contractId: input.contractId, idempotencyKey: input.idempotencyKey,
      previousStatus: input.previousStatus ?? null, newStatus: input.newStatus ?? null,
      checkedOutcome: input.checkedOutcome ?? null, kind: input.kind, askId: input.askId || null,
      at: typeof input.at === 'string' ? input.at : now()
    });
    const row = { seq: event.seq, dedupe, event };
    appendLine(`${JSON.stringify(row)}\n`);
    entries.push(row);
    keys.add(dedupe);
    head = event.seq;
    emitter.emit('append', event);
    if (active === log) notify(event);
    return event;
  }
  function page({ since = 0, limit = DEFAULT_LIMIT } = {}) {
    const events = [];
    let truncated = false;
    for (const row of entries) {
      if (row.seq <= since) continue;
      // Look at the next in-range row before treating the page as complete.
      // A follower that continues from `head` must not skip that row.
      if (events.length >= limit) {
        truncated = true;
        break;
      }
      events.push(row.event);
    }
    const delivered = truncated && events.length ? events[events.length - 1].seq : head;
    return { head: delivered, events };
  }
  function wait({ since = 0, waitMs = 0, limit = DEFAULT_LIMIT, signal } = {}) {
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS)
      return Promise.reject(Object.assign(new Error('since must be a nonnegative integer and waitMs an integer from 0 through 600000.'), { code: 'FLEET_V6_CONTRACT_EVENTS_INVALID' }));
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_LIMIT)
      return Promise.reject(Object.assign(new Error('Choose a limit from 1 through 100.'), { code: 'FLEET_V6_CONTRACT_EVENTS_INVALID' }));
    const current = () => page({ since, limit });
    if (waitMs === 0) {
      const value = current();
      return Promise.resolve({ ...value, timedOut: value.events.length === 0 });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(true), waitMs);
      const cleanup = () => { clearTimeout(timer); emitter.off('append', onAppend); signal?.removeEventListener('abort', aborted); };
      const finish = timedOut => { const value = current(); cleanup(); resolve({ ...value, timedOut: timedOut && value.events.length === 0 }); };
      const onAppend = () => { if (current().events.length) finish(false); };
      const aborted = () => { cleanup(); reject(signal?.reason || new Error('Contract event wait cancelled.')); };
      emitter.on('append', onAppend);
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
      else onAppend();
    });
  }
  const log = Object.freeze({
    append, remember, progressOf, noteProgress, page, wait, head: () => head, contracts: () => [...contracts.keys()],
    idempotencyKeyOf: contractId => contracts.get(contractId),
    emitter, close: () => { emitter.removeAllListeners(); if (active === log) active = null; }
  });
  return log;
}

let active = null;
const bound = new EventEmitter();
function bindActiveLog(log) {
  active = log || null;
  if (active) bound.emit('bound', active);
}
function activeLog() { return active; }
function notify(event) {
  for (const socket of subscribers) {
    if (socket.destroyed) continue;
    try { socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/fleet/contract-event', params: event })}\n`); }
    catch { /* best effort: a lead never depends on push */ }
  }
}
const subscribers = new Set();
function subscribeLead(socket) {
  if (!socket || subscribers.has(socket)) return;
  subscribers.add(socket);
  const drop = () => subscribers.delete(socket);
  socket.once('close', drop);
  socket.once('error', drop);
}

// Another process (the lead CLI) reads the same file. It does not append.
function readPublished(file) {
  const log = openContractEventLog({ file });
  try { return log.page({ since: 0, limit: DEFAULT_LIMIT }); }
  finally { log.close(); }
}

async function waitOnFile({ file, since, waitMs, limit = DEFAULT_LIMIT, signal }) {
  if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS)
    throw Object.assign(new Error('since must be a nonnegative integer and waitMs an integer from 0 through 600000.'), { code: 'FLEET_V6_CONTRACT_EVENTS_INVALID' });
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_LIMIT)
    throw Object.assign(new Error('Choose a limit from 1 through 100.'), { code: 'FLEET_V6_CONTRACT_EVENTS_INVALID' });
  const deadline = Date.now() + waitMs;
  const CHUNK_BYTES = 64 * 1024;
  let lastDev = null;
  let lastIno = null;
  let offset = 0n;
  let carry = null;
  let head = 0;

  function scanIncremental() {
    let st;
    try { st = fs.statSync(file, { bigint: true }); }
    catch (error) {
      if (error.code === 'ENOENT') {
        lastDev = null; lastIno = null; offset = 0n; carry = null; head = 0;
        return { head: 0, events: [], truncated: false };
      }
      throw error;
    }
    if (lastDev !== st.dev || lastIno !== st.ino || st.size < offset) {
      lastDev = st.dev;
      lastIno = st.ino;
      offset = 0n;
      carry = null;
      head = 0;
    }
    if (st.size === offset) {
      return { head, events: [], truncated: false };
    }
    const events = [];
    let truncated = false;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      let pos = offset;
      let consumed = offset;
      while (pos < st.size) {
        const remaining = st.size - pos;
        const want = Number(remaining < BigInt(CHUNK_BYTES) ? remaining : BigInt(CHUNK_BYTES));
        const n = fs.readSync(fd, buf, 0, want, pos);
        if (n <= 0) break;
        pos += BigInt(n);
        let start = 0;
        while (start < n) {
          const nl = buf.indexOf(10, start);
          if (nl === -1) {
            const tail = buf.subarray(start, n);
            carry = carry ? Buffer.concat([carry, tail]) : Buffer.from(tail);
            break;
          }
          const piece = buf.subarray(start, nl);
          const lineBuf = carry ? Buffer.concat([carry, piece]) : piece;
          const lineBytes = lineBuf.length + 1;
          carry = null;
          start = nl + 1;
          consumed += BigInt(lineBytes);
          const line = lineBuf.toString('utf8');
          if (!line) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (!row || !Number.isSafeInteger(row.seq) || typeof row.dedupe !== 'string' || !row.event) continue;
          if (row.seq > head) head = row.seq;
          if (row.seq > since) {
            if (events.length >= limit) {
              truncated = true;
              break;
            }
            events.push(row.event);
          }
        }
        if (truncated) break;
      }
      offset = consumed;
    } finally {
      fs.closeSync(fd);
    }
    const delivered = truncated && events.length ? events[events.length - 1].seq : head;
    return { head: delivered, events, truncated };
  }

  const first = scanIncremental();
  if (first.events.length) return { head: first.head, events: first.events, timedOut: false };
  if (Date.now() >= deadline || signal?.aborted) return { head: first.head, events: [], timedOut: true };

  // Watch the directory (handles file creation, rename, and append without busy-polling)
  // with a coarse fallback timer so idle CPU is ~0%.
  const dir = path.dirname(file);
  const base = path.basename(file);
  const FALLBACK_POLL_MS = 500;
  return new Promise((resolve, reject) => {
    let settled = false;
    let watcher = null;
    let pollTimer = null;
    let deadlineTimer = null;

    const cleanup = () => {
      if (watcher) { try { watcher.close(); } catch {} watcher = null; }
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const check = () => {
      if (settled) return;
      try {
        const res = scanIncremental();
        if (res.events.length) return finish({ head: res.head, events: res.events, timedOut: false });
        if (Date.now() >= deadline || signal?.aborted) return finish({ head: res.head, events: [], timedOut: true });
      } catch (error) {
        return fail(error);
      }
      schedulePoll();
    };

    const schedulePoll = () => {
      if (settled) return;
      if (pollTimer) clearTimeout(pollTimer);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        pollTimer = setTimeout(check, 0);
        return;
      }
      pollTimer = setTimeout(check, Math.min(FALLBACK_POLL_MS, remaining));
    };

    const onAbort = () => {
      if (settled) return;
      try {
        const res = scanIncremental();
        if (res.events.length) return finish({ head: res.head, events: res.events, timedOut: false });
        return finish({ head: res.head, events: [], timedOut: true });
      } catch (error) {
        return fail(error);
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
        if (filename && String(filename) !== base) return;
        check();
      });
      watcher.on('error', () => {
        if (watcher) { try { watcher.close(); } catch {} watcher = null; }
      });
    } catch {
      watcher = null;
    }

    const totalRemaining = Math.max(0, deadline - Date.now());
    deadlineTimer = setTimeout(check, totalRemaining);
    schedulePoll();
  });
}

module.exports = Object.freeze({
  LEAD_STATUSES, MAX_WAIT_MS, DEFAULT_ASK_OPEN_MS, DEFAULT_IDLE_PROGRESS_MS, durationMs, leadTransitions, stallTransitions,
  openContractEventLog, readPublished, waitOnFile,
  bindActiveLog, activeLog, subscribeLead
});
