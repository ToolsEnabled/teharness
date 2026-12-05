import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { claimStateDirectory } from '../server/lib/state-directory-owner.mjs';
import { migrateStateDirectory } from '../server/lib/state-migration.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'old workspace 界');
  const destination = path.join(root, 'durable', 'workspace é');
  fs.mkdirSync(source);
  return { root, source, destination };
}

test('migrate a complete private workspace and keep subsequent destination changes on retry', t => {
  const { source, destination } = fixture(t);
  fs.writeFileSync(path.join(source, 'harness-state.json'), 'chat and board');
  fs.mkdirSync(path.join(source, 'saved'));
  const data = Buffer.alloc(450000, 74);
  fs.writeFileSync(path.join(source, 'saved', 'audit'), data);
  assert.equal(migrateStateDirectory(source, destination).action, 'migrated');
  assert.deepEqual(fs.readFileSync(path.join(destination, 'saved', 'audit')), data);
  assert.equal(fs.readFileSync(path.join(destination, 'harness-state.json'), 'utf8'), 'chat and board');
  assert.equal(fs.existsSync(path.join(destination, '.teharness-writers')), false);
  assert.equal(fs.existsSync(path.join(source, '.teharness-state-migration.json')), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(destination).mode & 0o077, 0);
    assert.equal(fs.statSync(path.join(destination, 'saved', 'audit')).mode & 0o077, 0);
  }
  fs.writeFileSync(path.join(destination, 'harness-state.json'), 'new destination work');
  assert.equal(migrateStateDirectory(source, destination).action, 'already-migrated');
  fs.writeFileSync(path.join(source, 'harness-state.json'), 'late old work');
  assert.throws(() => migrateStateDirectory(source, destination), /destination already exists/);
  assert.equal(fs.readFileSync(path.join(destination, 'harness-state.json'), 'utf8'), 'new destination work');
  assert.equal(fs.readFileSync(path.join(source, 'harness-state.json'), 'utf8'), 'late old work');
});

test('migration excludes live writers and preserves an independent destination', t => {
  const { source, destination } = fixture(t);
  fs.writeFileSync(path.join(source, 'harness-state.json'), 'old');
  const running = claimStateDirectory(source);
  try {
    assert.throws(() => migrateStateDirectory(source, destination), { code: 'STATE_DIRECTORY_IN_USE' });
    assert.equal(fs.existsSync(destination), false);
  } finally { running.release(); }
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, 'harness-state.json'), 'independent');
  const other = claimStateDirectory(destination);
  try {
    assert.throws(() => migrateStateDirectory(source, destination), /destination already exists/);
    assert.equal(fs.readFileSync(path.join(destination, 'harness-state.json'), 'utf8'), 'independent');
  } finally { other.release(); }
  assert.throws(() => migrateStateDirectory(source, path.join(source, 'new')), /outside one another/);
  assert.equal(migrateStateDirectory(source, source).action, 'same-directory');
});

test('failed migration publishes no partial copy and leaves every source file accessible', { skip: process.platform === 'win32' }, t => {
  const { root, source, destination } = fixture(t);
  const sentinel = path.join(root, 'sentinel');
  fs.writeFileSync(sentinel, 'independent');
  fs.writeFileSync(path.join(source, 'a-record'), 'old');
  fs.symlinkSync(sentinel, path.join(source, 'z-link'));
  assert.throws(() => migrateStateDirectory(source, destination), /z-link/);
  assert.equal(fs.existsSync(destination), false);
  assert.deepEqual(fs.readdirSync(path.dirname(destination)), []);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'independent');
  fs.symlinkSync(source, path.join(root, 'alias'));
  assert.throws(() => migrateStateDirectory(source, path.join(root, 'alias', 'new')), /outside one another/);
  assert.equal(fs.readFileSync(path.join(source, 'a-record'), 'utf8'), 'old');
});
