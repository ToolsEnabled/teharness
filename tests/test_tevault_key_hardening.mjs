// Vendored TEVault: the GCM tag must be the full 16 bytes, and the key file is read only as a private file.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readPrivateKeyFile, seal, unseal } from '../server/vendor/connectors/tevault/src/store.js';

test('unseal refuses a truncated authentication tag', () => {
  const key = crypto.randomBytes(32);
  const text = seal({ hello: 'world' }, key, {}, 1);
  assert.deepEqual(unseal(text, key), { hello: 'world' });
  const box = JSON.parse(text);
  box.tag = Buffer.from(box.tag, 'base64').subarray(0, 4).toString('base64');
  assert.throws(() => unseal(JSON.stringify(box), key), (err) => err.code === 'VAULT_KEY_MISMATCH');
});

test('the vault key is read only as a private file of this user', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-tevault-key-'));
  try {
    const file = path.join(dir, 'vault.key');
    const value = crypto.randomBytes(32).toString('base64');
    fs.writeFileSync(file, `${value}\n`, { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    assert.ok(readPrivateKeyFile(file).trim() === value);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'narrowed before use');
    const link = path.join(dir, 'link.key');
    fs.symlinkSync(file, link);
    assert.throws(() => readPrivateKeyFile(link), (err) => err.code === 'ELOOP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
