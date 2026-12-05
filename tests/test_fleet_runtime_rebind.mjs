import test from 'node:test';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFleetHubBridge } from '../server/lib/fleet-hub-bridge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED_RUNTIME = path.join(ROOT, 'server', 'vendor', 'fleet', 'runtime');

function tempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(dir, 0o700);
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

// Each TEHarness release carries its own Fleet runtime, so an upgrade moves the runtime path.
function releaseRuntime(base, name) {
  const dest = path.join(base, name, 'runtime');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(BUNDLED_RUNTIME, dest, { recursive: true });
  return path.join(dest, 'bin', 'fleetV6.js');
}

function hubStatus(fleetCli, stateDir) {
  return spawnSync(process.execPath, [fleetCli, 'hub', 'status', '--state-root', path.join(stateDir, 'fleet'),
    '--actor', 'codex', '--tree-key', 'teaa'], { encoding: 'utf8', timeout: 15000 }).status;
}

function recordedRuntime(stateDir) {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'fleet', 'host-mode.json'), 'utf8')).installRoot;
}

function bridge(t, stateDir, fleetCli) {
  const b = createFleetHubBridge({ stateDir, enabled: true, fleetCli, connectConfig: {} });
  afterLifo(t, () => b.stop().catch(() => {}));
  return b;
}

test('Fleet hub starts after an upgrade moves the bundled runtime (rebinds quiescent state)', { timeout: 120000 }, async (t) => {
  const stateDir = tempDir(t, 'th-rebind-state-');
  const releases = tempDir(t, 'th-rebind-rel-');
  const oldCli = releaseRuntime(releases, 'r1');
  const newCli = releaseRuntime(releases, 'r2');

  const first = bridge(t, stateDir, oldCli);
  assert.equal(await first.ensureStarted(), true);
  assert.equal(hubStatus(oldCli, stateDir), 0, 'first release hub serves');
  await first.stop();
  assert.notEqual(hubStatus(oldCli, stateDir), 0, 'first release hub stopped');
  assert.equal(recordedRuntime(stateDir), path.dirname(path.dirname(oldCli)));

  const upgraded = bridge(t, stateDir, newCli);
  assert.equal(await upgraded.ensureStarted(), true);
  assert.equal(hubStatus(newCli, stateDir), 0, 'upgraded hub actually serves');
  assert.equal(upgraded.getQuickSummary().running, true);
  assert.equal(recordedRuntime(stateDir), path.dirname(path.dirname(newCli)));
  assert.ok(fs.readFileSync(path.join(stateDir, 'fleet', 'runtime-rebinds.jsonl'), 'utf8').trim(), 'rebind recorded by Fleet');
});

test('Fleet state is never rebound while another hub serves it', { timeout: 120000 }, async (t) => {
  const stateDir = tempDir(t, 'th-rebind-live-');
  const releases = tempDir(t, 'th-rebind-rel2-');
  const oldCli = releaseRuntime(releases, 'r1');
  const newCli = releaseRuntime(releases, 'r2');

  const serving = bridge(t, stateDir, oldCli);
  assert.equal(await serving.ensureStarted(), true);
  assert.equal(hubStatus(oldCli, stateDir), 0);

  const other = bridge(t, stateDir, newCli);
  await assert.rejects(other.ensureStarted(), /served by a hub from another runtime/);
  assert.equal(recordedRuntime(stateDir), path.dirname(path.dirname(oldCli)), 'live hub record unchanged');
  assert.equal(hubStatus(oldCli, stateDir), 0, 'original hub still serves');
});

test('A hub that exits before it is ready is reported, not claimed as started', { timeout: 120000 }, async (t) => {
  const stateDir = tempDir(t, 'th-rebind-fail-');
  const releases = tempDir(t, 'th-rebind-rel3-');
  const cli = releaseRuntime(releases, 'r1');
  const first = bridge(t, stateDir, cli);
  assert.equal(await first.ensureStarted(), true);
  await first.stop();

  // A runtime whose hub command exits immediately stands in for any startup failure.
  const broken = path.join(releases, 'broken', 'runtime', 'bin', 'fleetV6.js');
  fs.mkdirSync(path.dirname(broken), { recursive: true });
  fs.writeFileSync(broken, `const a = process.argv.slice(2);
if (a[0] === 'hub' && a[1] === 'run') { console.error('HOST_CONFIG_INVALID: planted'); process.exit(9); }
if (a[0] === 'rebind') { console.log('{}'); process.exit(0); }
process.exit(a[0] === 'hub' && a[1] === 'status' ? 1 : 0);
`);
  const b = bridge(t, stateDir, broken);
  await assert.rejects(b.ensureStarted(), /Fleet hub exited \(9\).*HOST_CONFIG_INVALID: planted/);
});

test('macOS owner context survives reopen and preserves private file permissions', { skip: process.platform !== 'darwin' }, async t => {
  const { default: custody } = await import('../server/vendor/fleet/runtime/src/lib/fleet-v6-owner-context.js');
  const { randomBytes, randomUUID } = await import('node:crypto');
  const folder = tempDir(t, 'owner-file-');
  const file = path.join(folder, 'owner.json');
  const record = { schema: custody.SCHEMA, binding: { generation: 6, stateRoot: folder, actor: 'test', treeKey: 'test' },
    ownerId: 'owner_' + randomUUID(), capability: 'Bearer ' + randomBytes(32).toString('base64url'), issuedAt: new Date().toISOString() };
  custody.writeContext(file, record);
  assert.equal(custody.readContext(file).ownerId, record.ownerId);
  assert.throws(() => custody.writeContext(file, record), { code: 'FLEET_V6_OWNER_FILE_EXISTS' });
  fs.chmodSync(file, 0o644);
  assert.throws(() => custody.readContext(file), { code: 'FLEET_V6_OWNER_FILE_UNSAFE' });
  fs.chmodSync(file, 0o600);
  const acl = spawnSync('/bin/chmod', ['+a', 'everyone allow read', file], { encoding: 'utf8' });
  assert.equal(acl.status, 0, acl.stderr);
  assert.throws(() => custody.readContext(file), { code: 'FLEET_V6_OWNER_FILE_UNSAFE' });
});
