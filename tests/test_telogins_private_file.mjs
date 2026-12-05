// telogins-local.json can hold provider API keys. It is read only as a private file of this user.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readPrivateFile } from '../server/lib/local-json.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';

const skip = process.platform === 'win32' ? 'POSIX permissions' : false;

test('a group/world-readable settings file is narrowed to 600 before it is read', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-telogins-perm-'));
  try {
    const file = path.join(dir, 'telogins-local.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: [] }));
    fs.chmodSync(file, 0o644);
    const loose = [];
    const bytes = readPrivateFile(file, undefined, { onLoose: (mode) => loose.push(mode) });
    assert.equal(JSON.parse(bytes.toString('utf8')).version, 1);
    assert.deepEqual(loose, [0o644]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // Report-only mode (diagnostic stores) leaves the file as it is.
    fs.chmodSync(file, 0o640);
    readPrivateFile(file, undefined, { repair: false });
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);

    // A symlink is not followed.
    const link = path.join(dir, 'link.json');
    fs.symlinkSync(file, link);
    assert.throws(() => readPrivateFile(link), (err) => err.code === 'ELOOP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the account store repairs a loose settings file before using it', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-telogins-store-'));
  try {
    const file = path.join(dir, 'telogins-local.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: [], customProviders: [] }));
    fs.chmodSync(file, 0o666);
    const warnings = [];
    const original = console.warn;
    console.warn = (line) => warnings.push(String(line));
    try {
      const store = createLocalTeloginsStore({ stateDir: dir, deferCliDiscovery: true });
      store.close?.();
    } finally {
      console.warn = original;
    }
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(warnings.some((line) => /readable by other users \(mode 666\)/.test(line)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
