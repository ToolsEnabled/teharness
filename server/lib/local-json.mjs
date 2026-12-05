import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function parseLocalJson(bytes) {
  return JSON.parse(utf8.decode(bytes));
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
