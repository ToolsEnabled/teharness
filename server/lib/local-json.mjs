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
