import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { userStateDirectory } from '../../server/lib/state-migration.mjs';

const SAVE_TITLE = '\x1b[22;2t';
const RESTORE_TITLE = '\x1b[23;2t';

export function terminalNeedsTitle(count) {
  return `\x1b]2;${count ? `(${count}) TEHarness` : 'TEHarness'}\x1b\\`;
}

export function createNeedsTerminal(write) {
  let running = false;
  let keys = new Set();
  let count = 0;
  let bell = false;
  return {
    start(items, enabled = false) {
      if (running) return;
      running = true;
      bell = enabled;
      count = items.length;
      keys = new Set(items.map(item => item.key));
      write(SAVE_TITLE + terminalNeedsTitle(count));
    },
    update(items) {
      if (!running) return;
      const changed = items.length !== count;
      const ring = bell && items.some(item => !keys.has(item.key));
      count = items.length;
      keys = new Set(items.map(item => item.key));
      if (changed || ring) write((changed ? terminalNeedsTitle(count) : '') + (ring ? '\x07' : ''));
    },
    setBell(enabled) { bell = enabled; },
    restore() {
      if (!running) return '';
      running = false;
      return RESTORE_TITLE;
    },
  };
}

export function readNeedsBell() {
  try {
    return fs.readFileSync(path.join(userStateDirectory(), 'tui', 'needs-bell'), 'utf8').trim() === 'on';
  } catch {
    return false;
  }
}

export function saveNeedsBell(enabled) {
  const dir = path.join(userStateDirectory(), 'tui');
  const file = path.join(dir, 'needs-bell');
  const tmp = file + '.' + randomUUID();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, enabled ? 'on\n' : 'off\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}
