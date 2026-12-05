import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function parseLocalJson(bytes) {
  return JSON.parse(utf8.decode(bytes));
}

/**
 * Read a file that holds credentials (for example provider API keys in telogins-local.json).
 * POSIX: never follows a symlink, refuses a file owned by another user, and narrows a group/world-accessible
 * file to 0600 before reading it (`repair: false` only reports). `onLoose(mode)` hears about a loose mode so the
 * caller can tell the owner the keys may have been readable by others.
 */
export function readPrivateFile(file, accessPath = (f) => f, { repair = true, onLoose = () => {} } = {}) {
  const fd = fs.openSync(accessPath(file), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error(`${file} is not a regular file`), { code: 'NOT_PRIVATE' });
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw Object.assign(new Error(`${file} is owned by another user`), { code: 'NOT_PRIVATE' });
      }
      if (st.mode & 0o077) {
        onLoose(st.mode & 0o777);
        if (repair) fs.fchmodSync(fd, 0o600);
      }
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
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
