// telogins-local.json can hold provider API keys. It is read only as a private file of this user: a file other
// OS users can read is refused (not silently narrowed and used), and never overwritten while it is refused.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readPrivateFile } from '../server/lib/local-json.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';

const skip = process.platform === 'win32' ? 'POSIX permissions' : false;

test('a group/world-readable settings file is refused, reported and left unchanged', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-telogins-perm-'));
  try {
    const file = path.join(dir, 'telogins-local.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: [] }));
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      fs.chmodSync(file, mode);
      const loose = [];
      assert.throws(() => readPrivateFile(file, undefined, { onLoose: (m) => loose.push(m) }),
        (err) => err.code === 'NOT_PRIVATE' && err.mode === mode && /chmod 600/.test(err.message));
      assert.deepEqual(loose, [mode]);
      assert.equal(fs.statSync(file).mode & 0o777, mode, 'the file mode is not changed behind the owner');
    }

    // A private file reads normally.
    fs.chmodSync(file, 0o600);
    assert.equal(JSON.parse(readPrivateFile(file).toString('utf8')).version, 1);

    // A symlink is not followed.
    const link = path.join(dir, 'link.json');
    fs.symlinkSync(file, link);
    assert.throws(() => readPrivateFile(link), (err) => err.code === 'ELOOP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the account store refuses a loose settings file, never overwrites it, and uses it once it is private', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-telogins-store-'));
  try {
    const file = path.join(dir, 'telogins-local.json');
    const original = JSON.stringify({ version: 1, accounts: [], customProviders: [], rotation: 'strict' });
    fs.writeFileSync(file, original);
    fs.chmodSync(file, 0o666);
    const warnings = [];
    const warn = console.warn;
    console.warn = (line) => warnings.push(String(line));
    let store;
    try {
      store = createLocalTeloginsStore({ stateDir: dir, deferCliDiscovery: true });
    } finally {
      console.warn = warn;
    }
    try {
      assert.ok(warnings.some((line) => /readable by other users \(mode 666\).*not used until/.test(line)), warnings.join('\n'));
      // A change is refused rather than written over the file the store could not use.
      const refused = store.applyMutation({ action: 'set_rotation', rotation: 'weighted' });
      assert.equal(refused.ok, false);
      assert.equal(refused.error, 'account_settings_not_private');
      assert.match(refused.message, /chmod 600/);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
      assert.equal(fs.statSync(file).mode & 0o777, 0o666);

      // After the owner fixes the mode, the same store reads the existing file and saves the change.
      fs.chmodSync(file, 0o600);
      const saved = store.applyMutation({ action: 'set_rotation', rotation: 'weighted' });
      assert.equal(saved.ok, true, JSON.stringify(saved));
      const after = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(after.rotation, 'weighted');
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } finally {
      store?.close?.();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const action of ['clear_sign_in', 'set_rotation']) {
  test(action + ' commits once and fails cleanly if the commit cannot be synced', (t) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-settings-'));
    const store = createLocalTeloginsStore({ stateDir, deferCliDiscovery: true });
    try {
      const baseline = { action: 'set_rotation', rotation: 'strict' };
      assert.equal(store.applyMutation(baseline).ok, true);
      const file = path.join(stateDir, 'telogins-local.json');
      const id = JSON.parse(fs.readFileSync(file, 'utf8')).accounts.find(a => a.authKind === 'local-cli').id;
      assert.equal(store.markAccountNeedsSignIn(id), true);
      const first = fs.readFileSync(file, 'utf8');
      const body = action === 'clear_sign_in' ? { action, id } : { action, rotation: 'weighted' };
      const sync = t.mock.method(fs, 'fsyncSync');
      sync.mock.mockImplementationOnce(() => { throw new Error('fsync failed'); });
      assert.equal(store.applyMutation(body).error, 'account_settings_not_saved');
      assert.equal(fs.readFileSync(file, 'utf8'), first);
      const snapshot = store.getPublicSnapshot();
      assert.equal(snapshot.rotation, 'strict');
      assert.equal(snapshot.accounts.find(a => a.id === id).needsSignIn, true);
      sync.mock.resetCalls();
      assert.equal(store.applyMutation(body).ok, true);
      assert.equal(sync.mock.callCount(), 1);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (action === 'clear_sign_in') assert.equal(saved.accounts.find(a => a.id === id).needsSignIn, false);
      else assert.equal(saved.rotation, 'weighted');
    } finally { store.close?.(); }
  });
}

test('diagnostic sign-in observations never write settings', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-diagnostic-'));
  const normal = createLocalTeloginsStore({ stateDir, deferCliDiscovery: true });
  assert.equal(normal.applyMutation({ action: 'set_rotation', rotation: 'strict' }).ok, true);
  normal.close?.();
  const file = path.join(stateDir, 'telogins-local.json');
  const original = fs.readFileSync(file, 'utf8');
  const id = JSON.parse(original).accounts.find(a => a.authKind === 'local-cli').id;
  const diagnostic = createLocalTeloginsStore({ stateDir, deferCliDiscovery: true, readOnly: true });
  try {
    assert.equal(diagnostic.markAccountNeedsSignIn(id), false);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  } finally { diagnostic.close?.(); }
});
