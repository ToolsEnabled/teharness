import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export function readProcessIdentity(pid) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const proc = `/proc/${pid}`;
    const stat = fs.readFileSync(`${proc}/stat`, 'utf8');
    // comm is parenthesized and may contain spaces or right parentheses.
    const end = stat.lastIndexOf(')');
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    if (end < 0 || fields[0] === 'Z' || !/^\d+$/.test(fields[19] || '')) return null;
    return {
      pid,
      startTime: fields[19], // Field 22, in ticks since boot. Keep it exact.
      parent: Number(fields[1]),
      group: Number(fields[2]),
      session: Number(fields[3]),
      command: fs.readlinkSync(`${proc}/exe`),
    };
  } catch {
    return null;
  }
}

function matches(saved, current) {
  return Boolean(current && saved?.pid === current.pid && saved.startTime === current.startTime
    && saved.command === current.command && saved.group === current.group && saved.session === current.session);
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function ownerClaimsSameStateDir(ownerPid, currentStateDir, recordedStateDir) {
  let realCurrent = currentStateDir;
  try { realCurrent = fs.realpathSync(currentStateDir); } catch {}
  if (typeof recordedStateDir === 'string' && recordedStateDir) {
    try { return fs.realpathSync(recordedStateDir) === realCurrent; } catch { return recordedStateDir === realCurrent; }
  }
  if (process.platform === 'linux' && Number.isSafeInteger(ownerPid) && ownerPid > 1) {
    try {
      const envEntries = fs.readFileSync(`/proc/${ownerPid}/environ`, 'utf8').split('\0');
      const kv = envEntries.find((e) => e.startsWith('TEHARNESS_STATE_DIR='));
      if (kv) {
        const ownerDir = kv.slice('TEHARNESS_STATE_DIR='.length);
        if (ownerDir) {
          try { return fs.realpathSync(ownerDir) === realCurrent; } catch { return ownerDir === realCurrent; }
        }
      }
    } catch {}
  }
  return true;
}

export function createCliProcessJournal(stateDir) {
  const dir = path.join(stateDir, 'running-clis');
  let bootId = null;
  if (process.platform === 'linux') {
    try { bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch {}
  }
  const owner = readProcessIdentity(process.pid);

  function remove(file) {
    try { fs.unlinkSync(file); } catch {}
  }

  function track(child, runId) {
    const identity = readProcessIdentity(child?.pid);
    if (!bootId || !owner || !identity || identity.parent !== process.pid) return;
    const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const tmp = path.join(dir, `${id}.tmp`);
    const file = path.join(dir, `${id}.json`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ ...identity, bootId, owner, runId, stateDir }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    syncDirectory(dir);
    if (created) syncDirectory(stateDir);
    child.once('exit', () => remove(file));
  }

  async function reap() {
    if (!bootId || !fs.existsSync(dir)) return [];
    const outcomes = [];
    const signalled = [];
    for (const name of fs.readdirSync(dir)) {
      if (!/^[\da-f-]{36}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      let record;
      try {
        if (!fs.lstatSync(file).isFile()) continue;
        record = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      if (!record || record.bootId !== bootId) {
        remove(file);
        continue;
      }
      if (!record.owner || record.parent !== record.owner.pid || record.pid === process.pid) continue;
      if (matches(record.owner, readProcessIdentity(record.owner.pid))) {
        if (!ownerClaimsSameStateDir(record.owner.pid, stateDir, record.stateDir)) {
          // State directory was copied from another live hub; unlink our copied marker without touching the live process!
          remove(file);
          continue;
        }
        outcomes.push({ runId: record.runId, pid: record.pid, result: 'owner-still-running' });
        continue;
      }
      const current = readProcessIdentity(record.pid);
      if (!matches(record, current)) {
        if (current?.startTime === record.startTime) {
          outcomes.push({ runId: record.runId, pid: record.pid, result: 'identity-changed' });
        } else {
          remove(file);
        }
        continue;
      }
      // A detached session is its own group. Signal it once while its verified
      // leader still exists, so descendants in that group receive the same signal.
      const target = current.group === current.pid && current.session === current.pid ? -current.pid : current.pid;
      try {
        process.kill(target, 'SIGKILL');
        signalled.push({ file, record });
      } catch (err) {
        if (err.code === 'ESRCH') remove(file);
        else outcomes.push({ runId: record.runId, pid: record.pid, result: 'could-not-stop' });
      }
    }
    await Promise.all(signalled.map(async ({ file, record }) => {
      const deadline = performance.now() + 500;
      let current = readProcessIdentity(record.pid);
      while (current?.startTime === record.startTime && performance.now() < deadline) {
        await sleep(20);
        current = readProcessIdentity(record.pid);
      }
      const stopped = current?.startTime !== record.startTime;
      if (stopped) remove(file);
      outcomes.push({ runId: record.runId, pid: record.pid, result: stopped ? 'stopped' : 'could-not-stop' });
    }));
    return outcomes;
  }

  return { track, reap };
}
