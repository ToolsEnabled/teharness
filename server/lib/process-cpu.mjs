import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// macOS ps prints accumulated CPU as minutes:seconds.hundredths. POSIX ps
// can also print [days-]hours:minutes:seconds. Neither includes elapsed idle time.
function processTable(stdout) {
  const processes = new Map(), children = new Map();
  for (const line of stdout.split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!row) continue;
    const [, pid, ppid, state, time, identity] = row;
    if (/^[XZ]/.test(state)) continue;
    const match = /^(?:(\d+)-)?((?:\d+:)?\d+:\d{2}(?:\.\d{2})?)$/.exec(time);
    let cpuTicks = null;
    if (match) {
      const seconds = match[2].split(':').reduce((sum, value) => sum * 60 + Number(value), 0);
      cpuTicks = Math.round((Number(match[1] || 0) * 86400 + seconds) * 100);
    }
    processes.set(Number(pid), { cpuTicks, identity });
    if (!children.has(Number(ppid))) children.set(Number(ppid), []);
    children.get(Number(ppid)).push(Number(pid));
  }
  return { processes, children };
}

async function readProcessTimes() {
  const { stdout } = await execFileAsync('/bin/ps', ['-x', '-o', 'pid=,ppid=,stat=,time=,lstart='], {
    encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  return stdout;
}

export const MAX_SAMPLED_TREE_PIDS = 256;

export function createPsActivitySampler(readTimes = readProcessTimes) {
  let snapshot, expiresAt;
  return async function sample(rootPid) {
    if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;
    // Leads sampled close together share the same asynchronous ps invocation.
    if (!snapshot || performance.now() >= expiresAt) {
      expiresAt = Infinity;
      snapshot = Promise.resolve().then(readTimes).then(processTable).catch(() => null)
        .finally(() => { expiresAt = performance.now() + 1000; });
    }
    const table = await snapshot;
    const root = table?.processes.get(rootPid);
    if (!root || root.identity === '-' || root.identity === '?') return null;
    const pids = new Set([rootPid]);
    let total = 0;
    for (const pid of pids) {
      const ticks = table.processes.get(pid).cpuTicks;
      if (!Number.isFinite(ticks)) return null;
      total += ticks;
      for (const child of table.children.get(pid) || []) {
        if (pids.size >= MAX_SAMPLED_TREE_PIDS) break;
        pids.add(child);
      }
    }
    return { cpuTicks: total, identity: root.identity, hasLiveChildren: pids.size > 1 };
  };
}

export function createPsCpuSampler(readTimes) {
  const sample = createPsActivitySampler(readTimes);
  return async pid => (await sample(pid))?.cpuTicks ?? null;
}
