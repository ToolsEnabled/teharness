'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// A worker or a ToolsEngine stdio session can each open this guest-local store.
// The capacity calculation and the reservation must observe one transaction.
function openQueueStore(journal, migrate) {
  const filename = journal + '.sqlite3';
  fs.mkdirSync(path.dirname(filename), { recursive:true, mode:0o700 });
  const descriptor = fs.openSync(filename, fs.constants.O_CREAT | fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0), 0o600);
  fs.closeSync(descriptor);
  const db = new DatabaseSync(filename);
  let inTransaction = false;
  function transaction(work) {
    if (inTransaction) return work();
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally { inTransaction = false; }
  }
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
    transaction(() => {
      db.exec('CREATE TABLE IF NOT EXISTS requests (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL); CREATE INDEX IF NOT EXISTS requests_by_state ON requests(state,seq)');
    });
    const byId = db.prepare('SELECT body FROM requests WHERE id=?');
    const write = db.prepare('INSERT INTO requests(id,state,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, body=excluded.body');
    const byState = db.prepare('SELECT body FROM requests WHERE state=? ORDER BY seq');
    const all = db.prepare('SELECT body FROM requests ORDER BY seq');
    const counts = db.prepare('SELECT state, count(*) AS n FROM requests GROUP BY state');
    const rows = {
      get(id) { const row = byId.get(id); return row ? JSON.parse(row.body) : null; },
      set(id,row) { write.run(id,row.state,JSON.stringify(row)); },
      *inState(state) { for (const row of byState.iterate(state)) yield JSON.parse(row.body); },
      values() { return all.all().map(row => JSON.parse(row.body)); },
      counts() { return Object.fromEntries(counts.all().map(row => [row.state,row.n])); }
    };
    transaction(() => {
      const {user_version:version} = db.prepare('PRAGMA user_version').get();
      if (version === 1) return;
      if (version !== 0) throw Object.assign(new Error('Unsupported resource queue version.'), {code:'RESOURCE_QUEUE_VERSION'});
      migrate(rows);
      db.exec('PRAGMA user_version=1');
    });
    return {rows, transaction, close:() => db.close()};
  } catch (error) { db.close(); throw error; }
}

function linuxStart(pid) {
  const stat = fs.readFileSync('/proc/' + pid + '/stat','utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return {start:fields[19], zombie:['Z','X'].includes(fields[0])};
}
function reservationOwner() {
  const owner = {pid:process.pid};
  if (process.platform === 'linux') {
    try {
      owner.boot = fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
      owner.start = linuxStart(process.pid).start;
    } catch { /* A weak process identity cannot prove PID reuse. */ }
  }
  return owner;
}
function ownerGone(owner, current) {
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return null;
  if (owner.boot && current.boot && owner.boot !== current.boot) return true;
  if (owner.pid === current.pid && owner.start === current.start) return false;
  try {
    if (process.platform === 'linux' && owner.start) {
      const live = linuxStart(owner.pid);
      return live.zombie || live.start !== owner.start;
    }
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH' || error.code === 'ENOENT' ? true : null;
  }
}
module.exports = {openQueueStore, reservationOwner, ownerGone};
