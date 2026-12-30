import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 32);
const machine = digest(os.hostname());
let ownStart;

// A recycled PID must not keep a crashed workspace locked. When the OS cannot
// identify a live process, keep its claim until it exits.
function processStart(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z' || fields[0] === 'X') return 'exited';
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
      return digest(boot + fields[19]);
    }
    const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], { encoding: 'utf8', timeout: 2500,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
    const row = result.stdout?.trim();
    if (result.status !== 0 || !row) return 'unknown';
    // A zombie keeps its PID and start time until its parent waits for it.
    // macOS ps puts Z first and can append flags such as '+' to the state.
    if (row.startsWith('Z')) return 'exited';
    const started = row.match(/^\S+\s+(.+)$/)?.[1];
    return started ? digest(started) : 'unknown';
  } catch {
    return 'unknown';
  }
}

function removeClaim(file) {
  try { fs.unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}

function alive(pid, start) {
  try { process.kill(pid, 0); } catch (err) { return err.code !== 'ESRCH'; }
  if (process.platform === 'win32') {
    if (!start.startsWith('pipe-')) return true;
    try {
      fs.closeSync(fs.openSync(windowsPipe(start), 'r+'));
      return true;
    } catch (err) {
      return err.code !== 'ENOENT';
    }
  }
  const current = pid === process.pid ? ownStart : processStart(pid);
  if (current === 'exited') return false;
  return !current || current === 'unknown' || start === 'unknown' || current === start;
}

const windowsPipe = token => '\\\\.\\pipe\\teharness-state-' + token;

export function claimStateDirectory(stateDir, purpose = 'hub') {
  let rootFd, markerFd, lifetime, anchor, file, name;
  let registered = false;
  let released = false;
  const physical = fs.statSync(stateDir, { bigint: true });
  const directoryId = digest(`${physical.dev}:${physical.ino}`);
  const metadata = 'A' + directoryId;
  function sameDirectory(dir) {
    const st = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
    return st && st.dev === physical.dev && st.ino === physical.ino;
  }
  function accessPath(filePath) {
    if (released) throw Object.assign(new Error('This state directory has been released.'), { code: 'HUB_CLOSED' });
    if (anchor) return path.join(anchor, path.relative(stateDir, filePath));
    if (!sameDirectory(stateDir)) {
      throw Object.assign(new Error('The live state directory moved or was replaced.'), { code: 'STATE_DIRECTORY_MOVED' });
    }
    return filePath;
  }
  const writers = path.join(stateDir, '.teharness-writers');

  function findOther() {
    const dir = accessPath(writers);
    for (const peer of fs.readdirSync(dir)) {
      if (peer === name) continue;
      const match = /^([a-f0-9]{32})\.(\d+)\.((?:pipe-)?[a-f0-9]{32}|unknown)\.(run|hub)\.([a-f0-9-]{36})$/.exec(peer);
      if (!match) continue;
      const [, host, pid, start, kind] = match;
      const peerFile = path.join(dir, peer);
      let record;
      try {
        const descriptor = fs.openSync(peerFile, 'r');
        try {
          const bytes = Buffer.alloc(metadata.length + 1);
          const length = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
          if (length === metadata.length) record = bytes.toString('ascii', 0, length);
        } finally { fs.closeSync(descriptor); }
      }
      catch (err) { if (err.code === 'ENOENT') continue; }
      // Older and partially registered claims have no physical ID. A foreign
      // filesystem may report different device numbers for the same shared folder.
      if (host === machine && physical.ino !== 0n && /^A[0-9a-f]{32}$/.test(record) && record !== metadata) continue;
      if (/^R[0-9a-f]{32}$/.test(record)) {
        removeClaim(peerFile);
        continue;
      }
      if (host !== machine || alive(Number(pid), start)) return kind;
      // Each process uses a fresh filename. An old cleanup cannot remove its successor.
      removeClaim(peerFile);
    }
    return null;
  }
  function busy(kind) {
    const err = new Error(`Another TEHarness ${kind === 'run' ? 'command' : 'hub'} is using the state directory ${stateDir}. Connect with --url or choose a separate TEHARNESS_STATE_DIR.`);
    err.code = 'STATE_DIRECTORY_IN_USE';
    err.ownerKind = kind;
    return err;
  }

  function release() {
    released = true;
    let markError;
    try {
      if (markerFd !== undefined) {
        // The open descriptor still addresses the original marker when a directory
        // was renamed or its permissions temporarily prevent unlinking its entries.
        try { fs.writeSync(markerFd, 'R', 0, 'utf8'); } catch (err) { markError = err; }
        fs.closeSync(markerFd);
        markerFd = undefined;
      }
      if (registered) {
        if (anchor || sameDirectory(stateDir)) removeClaim(anchor ? path.join(anchor, '.teharness-writers', name) : file);
        else if (markError) throw markError;
        registered = false;
      }
    } finally {
      lifetime?.close();
      lifetime = undefined;
      if (rootFd !== undefined) fs.closeSync(rootFd);
      rootFd = undefined;
      anchor = undefined;
    }
  }

  try {
    let token;
    if (process.platform === 'win32') {
      token = 'pipe-' + randomUUID().replaceAll('-', '');
      lifetime = net.createServer(socket => socket.destroy());
      lifetime.on('error', () => {});
      lifetime.listen(windowsPipe(token));
      if (!lifetime.listening) throw new Error('Could not register the Windows state writer');
      lifetime.unref();
    } else {
      ownStart ??= processStart(process.pid);
      token = ownStart;
      rootFd = fs.openSync(stateDir, 'r');
      // Linux resolves every descendant relative to the open directory even after
      // its pathname moves. Elsewhere each path operation verifies physical identity.
      if (process.platform === 'linux' && sameDirectory(`/proc/self/fd/${rootFd}`)) anchor = `/proc/self/fd/${rootFd}`;
    }
    fs.mkdirSync(accessPath(writers), { recursive: true, mode: 0o700 });
    name = [machine, process.pid, token, purpose, randomUUID()].join('.');
    file = path.join(writers, name);
    for (;;) {
      const existing = findOther();
      if (existing) throw busy(existing);
      // Keeping a regular file open also pins its containing directory on Windows.
      markerFd = fs.openSync(accessPath(file), 'wx+', 0o600);
      registered = true;
      fs.writeFileSync(markerFd, metadata);
      // Register before looking again. A later scan always sees the earlier
      // winner's registration. If both yielded, let one try the election again.
      if (!findOther()) return { accessPath, release };
      fs.closeSync(markerFd);
      markerFd = undefined;
      removeClaim(accessPath(file));
      registered = false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.random() * 20);
    }
  } catch (err) {
    release();
    throw err;
  }
}
