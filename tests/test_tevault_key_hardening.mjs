// Vendored TEVault: the GCM tag must be the full 16 bytes, and the key file is read only as a private file
// (refused, not narrowed, when other users can read it).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readPrivateKeyFile, seal, Store, unseal } from '../server/vendor/connectors/tevault/src/store.js';
import { inventoryProof } from '../server/vendor/connectors/tevault/src/inventory-proof.js';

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
    // A key other users could read is refused, not narrowed and used: it may already have been copied.
    assert.throws(() => readPrivateKeyFile(file), (err) => err.code === 'VAULT_KEY_NOT_PRIVATE');
    assert.equal(fs.statSync(file).mode & 0o777, 0o644, 'the mode is not changed behind the owner');
    // The vault reports it instead of opening, and the inventory proof gives nothing.
    const s = new Store(dir, { HOME: os.homedir(), TEVAULT_KEY_STORE: 'file' });
    assert.equal(s.read().code, 'VAULT_KEY_NOT_PRIVATE');
    assert.equal(inventoryProof(file, 'ws1', 'req-1'), null);
    fs.chmodSync(file, 0o600);
    assert.ok(readPrivateKeyFile(file).trim() === value);
    assert.match(inventoryProof(file, 'ws1', 'req-1'), /^[a-f0-9]{64}$/);
    // The proof is unchanged: HMAC keyed by the file's exact bytes, as before.
    assert.equal(inventoryProof(file, 'ws1', 'req-1'),
      crypto.createHmac('sha256', fs.readFileSync(file)).update('tevault-inventory-binding-v1\0').update('ws1').update('\0').update('req-1').digest('hex'));
    const link = path.join(dir, 'link.key');
    fs.symlinkSync(file, link);
    assert.throws(() => readPrivateKeyFile(link), (err) => err.code === 'ELOOP');
    assert.equal(inventoryProof(link, 'ws1', 'req-1'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
