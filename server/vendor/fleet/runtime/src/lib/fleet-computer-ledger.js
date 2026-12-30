'use strict';
// Agents on the whole computer, and the admission that follows from it (EFFORT-SPEC 3.2, 3.6).
//
// Every hub on a computer keeps one small row in a shared per-user folder: how many agents it holds now and when
// it admitted each recent one. A hub adds the rows of the others to its own count, so the number the capacity
// formula sees is for the computer, not for one job tree or one TEHarness, and a burst of admissions does not all see
// the same free figures. A row is counted only while its hub is alive and has refreshed it within a minute; a hub
// that died or hung takes no room from the others.
//
// The decision is: admit a new agent while the computer has room (fewer agents than M), and, for a request on one
// of the three Auto choices, while the request has fewer agents than its own number. Otherwise the agent waits.
// Nothing is refused for lack of room, dropped or shrunk, and a running agent is never stopped by a measurement.
// Nothing here knows an account.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const width = require('./fleet-tree-width');
const effort = require('./fleet-product-effort');

const SCHEMA = 'ai.toolsenabled/fleet-computer-ledger/v1';
const DIR_ENV = 'TOOLSENABLED_COMPUTER_LEDGER_DIR';
const ROW_FRESH_MS = 60000;
const REFRESH_MS = 15000;
const whole = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function ledgerDir(env = process.env) {
  const named = String(env[DIR_ENV] || '').trim();
  if (named === 'none') return null;
  if (named) return path.isAbsolute(named) ? named : null;
  const runtime = String(env.XDG_RUNTIME_DIR || '').trim();
  const user = typeof process.getuid === 'function' ? String(process.getuid()) : String(env.USERNAME || env.USER || 'user');
  return path.join(runtime && path.isAbsolute(runtime) ? runtime : os.tmpdir(), `toolsenabled-agents-${user.replace(/[^A-Za-z0-9_-]/g, '_')}`);
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/**
 * This hub's row and its view of the others. `count` answers how many agents this hub holds now. With no folder
 * (dir null) the ledger still works for this hub alone.
 */
function createComputerLedger({ dir = ledgerDir(), id = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`, pid = process.pid,
  count = () => 0, nowMs = () => Date.now(), alive = pidAlive, recentMs = width.RECENT_ADMISSION_MS, refreshMs = REFRESH_MS } = {}) {
  let admissions = [];
  let timer = null;
  const file = dir ? path.join(dir, `${id}.json`) : null;
  const own = () => {
    try { return whole(count()); } catch { return 0; }
  };
  const prune = now => { admissions = admissions.filter(at => now - at < recentMs); };
  function write(uncounted = 0) {
    if (!file) return;
    const now = nowMs();
    prune(now);
    const body = JSON.stringify({ schema: SCHEMA, id, pid, running: own() + whole(uncounted), admissions, updatedAtMs: now }) + '\n';
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, body, { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch { /* a ledger that cannot be written leaves this hub counting itself only */ }
  }
  function others(now) {
    const rows = [];
    if (!dir) return rows;
    let names;
    try { names = fs.readdirSync(dir); } catch { return rows; }
    for (const name of names) {
      if (!name.endsWith('.json') || name === `${id}.json`) continue;
      try {
        const row = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (!row || row.schema !== SCHEMA || !Number.isFinite(row.updatedAtMs) || now - row.updatedAtMs > ROW_FRESH_MS || !alive(row.pid)) continue;
        rows.push({ running: whole(row.running),
          recent: Array.isArray(row.admissions) ? row.admissions.filter(at => Number.isFinite(at) && now - at < recentMs).length : 0 });
      } catch { /* a torn or foreign file is not a hub row */ }
    }
    return rows;
  }
  function snapshot() {
    const now = nowMs();
    prune(now);
    const rows = others(now);
    const mine = own();
    return { running: mine + rows.reduce((sum, row) => sum + row.running, 0),
      recent: admissions.length + rows.reduce((sum, row) => sum + row.recent, 0),
      own: mine, hubs: rows.length + 1 };
  }
  /**
   * Record one admission. `uncounted` is 1 when the admitted agent is not in `count()` yet (a resumed agent whose
   * state changes a moment later), so the row the other hubs read already holds it.
   */
  function admitted({ uncounted = 0 } = {}) {
    admissions.push(nowMs());
    write(uncounted);
  }
  function start() {
    write();
    if (file && !timer && refreshMs > 0) { timer = setInterval(() => write(), refreshMs); timer.unref?.(); }
  }
  function close() {
    if (timer) clearInterval(timer);
    timer = null;
    if (file) try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
  }
  return Object.freeze({ id, file, snapshot, admitted, refresh: () => write(), start, close });
}

/**
 * The pure admission decision for one new agent. `capacity` is M; `computerRunning` every agent on the computer,
 * counting the ones admitted moments ago; `choice` the request's choice (a fixed level or a job outside any
 * request has no request number); `requestRunning` the agents the request holds now across all of its jobs.
 */
function decideAdmission({ capacity, computerRunning = 0, choice = null, requestRunning = 0, fleetLevel = undefined, maxAgents = undefined } = {}) {
  const room = Math.max(1, Number.isFinite(capacity) ? Math.floor(capacity) : 1);
  let requestLimit;
  if (Number.isSafeInteger(maxAgents) && maxAgents >= 1) {
    // Explicit hub-wide cap (/fleet <N>f or Settings override) bounds the request up to live computer room.
    requestLimit = Math.min(room, maxAgents);
  } else {
    // Dynamic f(x) mode: widthMode ('auto' -> min(M,4), 'fast' -> min(M,max(8,ceil(0.65*M))), 'ultrafast' -> M).
    requestLimit = effort.requestAgents(choice, room);
  }
  if (whole(computerRunning) >= room)
    return Object.freeze({ admit: false, reason: 'computer-full', used: whole(computerRunning), limit: room, requestLimit });
  if (requestLimit !== null && whole(requestRunning) >= requestLimit)
    return Object.freeze({ admit: false, reason: 'request-full', used: whole(requestRunning), limit: requestLimit, requestLimit });
  return Object.freeze({ admit: true, reason: 'room', used: whole(computerRunning), limit: room, requestLimit });
}

/**
 * Measure the computer now and decide for one new agent. Returns the decision with the measurement behind it.
 */
function admitAgent({ ledger, env = process.env, folder, choice = null, requestRunning = 0, fleetLevel = undefined, maxAgents = undefined,
  ceiling = undefined, measure = width.measuredComputerCapacity, maxShip = false } = {}) {
  const seen = ledger ? ledger.snapshot() : { running: 0, recent: 0, own: 0, hubs: 1 };
  const computerRunning = seen.running;
  const effectiveCeiling = ceiling === undefined ? width.capacityCeilingFrom(env) : ceiling;
  // maxShip: the person's Max-Ship mode (fleet-request-facts.js isMaxShip); M is measured as fleet-tree-width.js
  // maxShipHeadroom describes. Every other mode measures exactly as before.
  const measured = measure({ env, folder, running: computerRunning, recent: seen.recent, ceiling: effectiveCeiling, ...(maxShip ? { maxShip: true } : {}) });
  const decision = decideAdmission({ capacity: measured.capacity, computerRunning, choice, requestRunning, fleetLevel, maxAgents });
  return Object.freeze({ ...decision, capacity: measured.capacity, limitedBy: measured.limitedBy, terms: measured.terms,
    computer: seen, widths: widthsFor(measured.capacity) });
}

/**
 * The numbers a screen reads: how many each Auto choice can run at once on this computer now and, when `room`
 * (fleet-tree-width.js computerRoom) is given, whether Auto - Fast and Auto - Ultrafast are offered here at all.
 */
function widthsFor(capacity, limitedBy = undefined, room = undefined) {
  return Object.freeze({ auto: effort.requestAgents('auto', capacity), fast: effort.requestAgents('auto-fast', capacity),
    ultrafast: effort.requestAgents('auto-ultrafast', capacity), ...(limitedBy ? { limitedBy: [...limitedBy] } : {}),
    ...(Number.isFinite(room) ? { room: Math.max(1, Math.floor(room)), offer: { ...effort.offeredChoices(room) } } : {}) });
}

module.exports = Object.freeze({ SCHEMA, DIR_ENV, ROW_FRESH_MS, ledgerDir, pidAlive, createComputerLedger, decideAdmission,
  admitAgent, widthsFor });
