// Messages on their way to the hub. Enter puts a message here and is done: it is saved on this computer first and then
// sent, in order for each chat, again and again until the hub has it. Every try carries the same request ID, and the hub
// answers a repeated one with its first receipt, so nothing arrives twice.
//
// Each message is a file of its own, for its owner only: TIME-NUMBER-ID.PROCESS.json. The process in the name sends it.
// When that window is gone, the next one for the same hub takes it over by renaming the file; only one can.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RETRY_MS = [1000, 2000, 4000, 8000, 15000];
const HUB_ERRORS = 5;   // a hub that answers with an error of its own this many times does not want this message
const NAME = /^(\d{15}-\d{6}-[A-Za-z0-9_-]{1,128})\.(\d+)\.json$/;

/** What a failed try means: 'again', 'error' (again, but not for ever), or 'refused'. */
export function sendFailure(err) {
  const status = Number(err?.status) || 0;
  if (!status || [401, 408, 425, 429, 502, 503, 504].includes(status)) return 'again';
  return status >= 500 ? 'error' : 'refused';
}

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

/**
 * folder       where to keep them; null keeps them in memory only
 * send(entry)  one try; resolves with the hub's receipt
 * delivered(entry, receipt), refused(entry, error), changed()
 */
export function createOutbox({ folder = null, send, delivered = () => {}, refused = () => {}, changed = () => {}, pid = process.pid, alive = isAlive,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, random = Math.random, startedAt = Date.now() - os.uptime() * 1000 }) {
  const entries = [];
  const lanes = new Map();   // one for each address: { busy, timer }
  let count = 0;

  const fileOf = (entry) => path.join(folder, `${entry.name}.${pid}.json`);
  function save(entry) {
    if (!folder) return false;
    const file = fileOf(entry), temp = `${file}.new`;
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      const fd = fs.openSync(temp, 'w', 0o600);
      try { fs.writeSync(fd, JSON.stringify(entry.saved)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, file);
      return true;
    } catch {   // a full or read-only disk: it is still sent while this window is open
      try { fs.unlinkSync(temp); } catch { /* there is none */ }
      return false;
    }
  }
  function remove(entry) {
    const at = entries.indexOf(entry);
    if (at >= 0) entries.splice(at, 1);
    if (entry.kept) try { fs.unlinkSync(fileOf(entry)); } catch { /* it is gone */ }
  }

  async function pump(address) {
    const lane = lanes.get(address) ?? lanes.set(address, { busy: false, timer: null }).get(address);
    if (lane.busy) return;
    clearTimer(lane.timer);
    lane.timer = null;
    const entry = entries.find((e) => e.saved.endpoint === address);
    if (!entry) { lanes.delete(address); return; }
    lane.busy = true;
    entry.tries += 1;
    let receipt = null, error = null;
    try { receipt = await send(entry); } catch (err) { error = err ?? new Error('The message was not sent'); }
    lane.busy = false;
    const kind = error && sendFailure(error);
    if (kind === 'error') entry.hubErrors += 1;
    if (!error || kind === 'refused' || entry.hubErrors >= HUB_ERRORS) {
      remove(entry);
      if (error) refused(entry, error); else delivered(entry, receipt);
      entry.settle();
      changed();
      void pump(address);
      return;
    }
    entry.error = error;
    const wait = Math.round(RETRY_MS[Math.min(entry.tries, RETRY_MS.length) - 1] * (0.75 + random() * 0.5));
    lane.timer = setTimer(() => { lane.timer = null; void pump(address); }, wait);
    lane.timer?.unref?.();
    entry.settle();
    changed();
  }

  function hold(saved, name, kept) {
    const entry = { saved, name, kept, tries: 0, hubErrors: 0, error: null };
    entry.tried = new Promise((resolve) => { entry.settle = resolve; });   // after the first try, whatever came of it
    const at = entries.findIndex((e) => e.name > name);
    if (at < 0) entries.push(entry); else entries.splice(at, 0, entry);
    return entry;
  }

  return {
    get entries() { return entries; },
    /** Takes a message: { leadId, endpoint, body: { requestId, … }, rawText }. It is saved when this returns, if the disk allows. */
    add(message) {
      const saved = { ...message, at: now() };
      const entry = hold(saved, `${String(saved.at).padStart(15, '0')}-${String(count++ % 1e6).padStart(6, '0')}-${saved.body.requestId}`, false);
      entry.kept = save(entry);
      void pump(saved.endpoint);
      return entry;
    },
    /** The connection is back: try now instead of after the wait. */
    retryNow() {
      for (const [address, lane] of lanes) if (lane.timer) void pump(address);
    },
    /** Transfers ownership of persisted in-flight messages to a live supervisor PID during a hot reload. */
    handover(targetPid) {
      const nextOwner = Number(targetPid);
      if (!folder || !Number.isInteger(nextOwner) || nextOwner <= 0 || nextOwner === pid) return 0;
      let moved = 0;
      for (const entry of entries) {
        if (!entry.kept) continue;
        const from = fileOf(entry), to = path.join(folder, `${entry.name}.${nextOwner}.json`);
        try {
          fs.renameSync(from, to);
          entry.kept = false;
          moved += 1;
        } catch { /* already delivered or removed */ }
      }
      return moved;
    },
    /** Takes over what a closed window (or this launcher across hot reload) left. Returns how many. */
    adopt({ ownPids = [] } = {}) {
      let names, taken = 0;
      const reclaim = new Set((Array.isArray(ownPids) ? ownPids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0));
      try { names = folder ? fs.readdirSync(folder).sort() : []; } catch { return 0; }
      for (const file of names) {
        const [, name, owner] = NAME.exec(file) ?? [];
        if (!name || entries.some((e) => e.name === name)) continue;
        const from = path.join(folder, file), mine = path.join(folder, `${name}.${pid}.json`);
        try {
          // A process number from before the computer started says nothing about now.
          if (Number(owner) !== pid && !reclaim.has(Number(owner)) && fs.statSync(from).mtimeMs > startedAt && alive(Number(owner))) continue;
          if (from !== mine) fs.renameSync(from, mine);
          const saved = JSON.parse(fs.readFileSync(mine, 'utf8'));
          if (typeof saved?.endpoint !== 'string' || !saved.endpoint.startsWith('/api/') || typeof saved.body?.requestId !== 'string') throw new SyntaxError('not a message');
          hold(saved, name, true);
          taken += 1;
        } catch (err) {
          if (err instanceof SyntaxError) try { fs.renameSync(mine, `${mine}.unreadable`); } catch { /* another window has it */ }
        }
      }
      if (taken) { for (const address of new Set(entries.map((e) => e.saved.endpoint))) void pump(address); changed(); }
      return taken;
    },
  };
}
