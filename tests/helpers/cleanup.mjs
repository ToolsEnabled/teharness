import fs from 'node:fs';

const RETRY_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EMFILE', 'ENFILE', 'EACCES']);
const cleanupStacks = new WeakMap();

/**
 * Removes a temporary directory tree resiliently across APFS / Windows / late-exiting children.
 * Unlike Node's single-pass `fs.rmSync(..., { maxRetries })`, each attempt re-walks the directory
 * so files created right before `rmdir` (e.g. flushing reports or FSEvents) are deleted cleanly.
 */
export function rmDirResilient(dir, { attempts = 15, delayMs = 40 } = {}) {
  if (!dir) return;
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      lastErr = err;
      if (!RETRY_CODES.has(err?.code) || i + 1 >= attempts) break;
      const waitUntil = Date.now() + delayMs * Math.min(i + 1, 5);
      while (Date.now() < waitUntil) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, Math.max(1, waitUntil - Date.now())));
        } catch {
          break;
        }
      }
    }
  }
  if (lastErr && lastErr.code !== 'ENOENT') throw lastErr;
}

/**
 * Returns a LIFO cleanup registrar bound to a `node:test` context `t` (shared across helpers via WeakMap).
 * Node executes multiple `t.after()` hooks in FIFO order; running teardown LIFO guarantees
 * servers, hubs, and child processes always close before temporary state folders are removed.
 */
export function lifoCleanup(t) {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      let firstErr = null;
      for (const fn of stack.reverse()) {
        try {
          await fn();
        } catch (err) {
          if (!firstErr) firstErr = err;
        }
      }
      if (firstErr) throw firstErr;
    });
  }
  return (fn) => {
    if (typeof fn === 'function') stack.push(fn);
  };
}

/**
 * Convenience drop-in replacement for `t.after(fn)` that runs registered cleanups in LIFO order.
 */
export function afterLifo(t, fn) {
  lifoCleanup(t)(fn);
}
