/**
 * permissions.mjs — durable "remembered access" store for /screen-control.
 *
 * Ported in spirit from ToolsEnabled 1.0.50 screen-control-permissions.cjs,
 * rewritten dependency-free:
 *   - single 0600 regular file, never a symlink, nlink === 1
 *   - fail-closed: any read/write problem throws; a corrupt or oversized file
 *     loses permission, it can never revive an earlier allowed set
 *   - durable revocation: truncate+fsync BEFORE replacing content
 *
 * Records: { sessionId, agentId, label, grantedAt } — sessionId is the grant
 * key; agentId/label are for human review of the store.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SCREEN_ERROR_CODES, screenError } from './errors.mjs';

const MAX_BYTES = 64 * 1024;
const MAX_RECORDS = 32;
const FIELDS = ['sessionId', 'agentId', 'label', 'grantedAt'];

function storageProblem(cause) {
  return screenError(SCREEN_ERROR_CODES.SCREEN_PERMISSION_STORAGE_FAILED,
    'Remembered screen access is off: the saved choice could not be read or saved. Check it before granting again.',
    { cause: String(cause?.message || cause).slice(0, 200) });
}

function validRecords(records) {
  return Array.isArray(records) && records.length <= MAX_RECORDS
    && records.every((r) => r && typeof r === 'object'
      && Object.keys(r).length === FIELDS.length
      && FIELDS.every((k) => typeof r[k] === 'string' && r[k].length > 0 && r[k].length <= (k === 'label' ? 80 : 200)
        && !/[\u0000-\u001f\u007f]/.test(r[k])))
    && new Set(records.map((r) => r.sessionId)).size === records.length;
}

export function createScreenPermissions({ directory, io = fs } = {}) {
  if (!directory || typeof directory !== 'string') throw new Error('permissions: directory required');
  const file = path.join(directory, 'screen-permissions.json');

  function checkedOpen() {
    const before = io.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw storageProblem(new Error('unsafe file'));
    const fd = io.openSync(file, io.constants.O_RDWR | (io.constants.O_NOFOLLOW || 0));
    try {
      const current = io.fstatSync(fd);
      if (current.dev !== before.dev || current.ino !== before.ino || current.nlink !== 1
          || (process.platform !== 'win32' && typeof process.getuid === 'function'
            && (current.uid !== process.getuid() || (current.mode & 0o077)))) throw storageProblem(new Error('unsafe fd'));
      return fd;
    } catch (error) { io.closeSync(fd); throw error; }
  }

  function read() {
    let fd;
    try {
      fd = checkedOpen();
      const size = io.fstatSync(fd).size;
      if (size === 0) return [];
      if (size > MAX_BYTES) throw storageProblem(new Error('oversized'));
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let count = 0, readBytes;
      do {
        readBytes = io.readSync(fd, bytes, count, bytes.length - count, count);
        count += readBytes;
      } while (readBytes && count < bytes.length);
      if (count > MAX_BYTES) throw storageProblem(new Error('oversized'));
      const parsed = JSON.parse(bytes.subarray(0, count).toString('utf8'));
      if (parsed?.version !== 1 || !validRecords(parsed.agents)) throw storageProblem(new Error('invalid shape'));
      return parsed.agents;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      if (error instanceof Error && error.name === 'ScreenControlError') throw error;
      throw storageProblem(error);
    } finally {
      if (fd !== undefined) io.closeSync(fd);
    }
  }

  function write(records) {
    if (!validRecords(records)) throw storageProblem(new Error('invalid records'));
    const text = JSON.stringify({ version: 1, agents: records }) + '\n';
    if (Buffer.byteLength(text) > MAX_BYTES) throw storageProblem(new Error('oversized'));
    let fd;
    try {
      try {
        fd = checkedOpen();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        fd = io.openSync(file, 'wx', 0o600);
      }
      io.ftruncateSync(fd, 0);
      io.fsyncSync(fd);
      io.closeSync(fd); fd = undefined;
      fd = io.openSync(file, 'w', 0o600);
      io.fchmodSync(fd, 0o600); // umask can only remove bits; force 0600
      io.writeSync(fd, text);
      io.fsyncSync(fd);
    } catch (error) {
      if (fd !== undefined) { try { io.closeSync(fd); } catch {} }
      throw error instanceof Error && error.name === 'ScreenControlError' ? error : storageProblem(error);
    }
  }

  return Object.freeze({
    file,
    read,
    /** Replace the whole remembered set. An empty write is a durable revocation. */
    replace(records) { write(records); },
    add(record) {
      const next = [...read().filter((r) => r.sessionId !== record.sessionId), record];
      write(next);
    },
    remove(sessionId) {
      write(read().filter((r) => r.sessionId !== sessionId));
    },
    clear() { write([]); },
    has(sessionId) { return read().some((r) => r.sessionId === sessionId); },
  });
}

export { validRecords };
