import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function parseLocalJson(bytes) {
  return JSON.parse(utf8.decode(bytes));
}

/**
 * Read a file that holds credentials (for example provider API keys in telogins-local.json).
 * POSIX: never follows a symlink, and refuses (code NOT_PRIVATE) a file owned by another user or one that other
 * OS users can read or write. A loose file is not silently narrowed and used: its keys may already have been
 * copied, so the owner has to see it, fix the mode (`chmod 600`) and rotate the keys. `onLoose(mode)` hears
 * about the loose mode first so the caller can say so.
 */
export function readPrivateFile(file, accessPath = (f) => f, { onLoose = () => {} } = {}) {
  const fd = fs.openSync(accessPath(file), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error(`${file} is not a regular file`), { code: 'NOT_PRIVATE' });
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw Object.assign(new Error(`${file} is owned by another user`), { code: 'NOT_PRIVATE' });
      }
      if (st.mode & 0o077) {
        const mode = st.mode & 0o777;
        onLoose(mode);
        throw Object.assign(new Error(`${file} can be read by other OS users (mode ${mode.toString(8)}). `
          + `Run \`chmod 600 ${file}\` and rotate any API keys it holds; it is not used until then.`), { code: 'NOT_PRIVATE', mode });
      }
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const pendingAsyncSyncs = new Map();

export function scheduleAsyncFileSync(file, accessPath = (f) => f, { delayMs = 2000 } = {}) {
  const target = accessPath(file);
  const pending = pendingAsyncSyncs.get(target);
  if (pending) {
    // A flush already running may have opened the file that was just replaced: flush once more after it.
    if (pending.running) pending.again = true;
    return;
  }
  const entry = { timer: null, running: false, again: false };
  pendingAsyncSyncs.set(target, entry);
  const run = async () => {
    entry.timer = null;
    if (entry.running) {
      entry.again = true;
      return;
    }
    entry.running = true;
    try {
      let handle = null;
      try {
        handle = await fs.promises.open(target, 'r');
        await handle.sync();
      } catch {
        // Best-effort off-thread durability flush.
      } finally {
        if (handle) try { await handle.close(); } catch {}
      }
    } finally {
      entry.running = false;
      if (entry.again) {
        entry.again = false;
        entry.timer = setTimeout(run, delayMs);
        entry.timer.unref?.();
      } else {
        pendingAsyncSyncs.delete(target);
      }
    }
  };
  entry.timer = setTimeout(run, delayMs);
  entry.timer.unref?.();
}

export function replacePrivateFile(file, contents, accessPath) {
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  let fd;
  let created = false;
  try {
    fd = fs.openSync(accessPath(tmp), 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, contents, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(accessPath(tmp), accessPath(file));
    created = false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    if (created) try { fs.unlinkSync(accessPath(tmp)); } catch {}
  }
}

// Atomic 0600 page-cache commit (survives SIGKILL and catches storage errors synchronously)
// without stalling the Node.js event loop in synchronous fsync/jbd2_log_wait_commit.
// Power-loss fsync runs coalesced on a libuv worker thread off the main event loop.
export function replacePrivateFileFast(file, contents, accessPath = (f) => f) {
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  let fd;
  let created = false;
  try {
    fd = fs.openSync(accessPath(tmp), 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, contents, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(accessPath(tmp), accessPath(file));
    created = false;
    scheduleAsyncFileSync(file, accessPath);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    if (created) try { fs.unlinkSync(accessPath(tmp)); } catch {}
  }
}

// Keep the expensive flush off the request thread. The caller checks the
// current version in the same turn as the final atomic replacement.
export async function replacePrivateFileIfCurrent(file, contents, accessPath, isCurrent, onCommitted) {
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  let handle;
  let created = false;
  try {
    handle = await fs.promises.open(accessPath(tmp), 'wx', 0o600);
    created = true;
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    if (!isCurrent()) return false;
    fs.renameSync(accessPath(tmp), accessPath(file));
    created = false;
    onCommitted();
    return true;
  } finally {
    if (handle) try { await handle.close(); } catch {}
    if (created) try { await fs.promises.unlink(accessPath(tmp)); } catch {}
  }
}
