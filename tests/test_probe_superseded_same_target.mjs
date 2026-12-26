// A probe overlapped by a newer probe of the same unchanged computer returns its own fresh answer, unsaved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createComputersStore } from '../server/lib/computers.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';

const done = (home, extra = []) => ({ outcome: RUN_OUTCOME.SUCCESS, stdout: [PROBE_SENTINEL, 'home=' + home, ...extra, 'end=' + PROBE_SENTINEL].join('\n') });

test('overlapping probes of an unchanged computer both answer; the older saves first, the newest is kept; a changed target reports superseded', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-same-target-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const pending = [];
  const store = createComputersStore({ stateDir, runImpl: () => new Promise((resolve) => pending.push(resolve)) });
  assert.equal(store.upsert({ name: 'Box', sshTarget: 'box' }).ok, true);
  const first = store.probe('box', { folder: '/repo' });
  const second = store.probe('box');
  await new Promise((r) => setImmediate(r));
  pending[0](done('/older', ['folder=yes']));
  pending[1](done('/newer'));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(b.ok, true);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.probe.folder, '/repo');
  assert.equal(createComputersStore({ stateDir }).get('box').probe.home, '/newer');
  const third = store.probe('box');
  await new Promise((r) => setImmediate(r));
  assert.equal(store.upsert({ id: 'box', name: 'Box', sshTarget: 'other' }).ok, true);
  pending[2](done('/stale'));
  assert.equal((await third).error, 'computer_probe_superseded');
});

test('an older failed probe returns the reachable status a newer probe saved after it started', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-stale-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const pending = [];
  const store = createComputersStore({ stateDir, runImpl: () => new Promise((resolve) => pending.push(resolve)) });
  assert.equal(store.upsert({ name: 'Box', sshTarget: 'box' }).ok, true);
  const slow = store.probe('box');
  const sweep = store.probe('box');
  await new Promise((r) => setImmediate(r));
  pending[1](done('/up'));
  assert.equal((await sweep).probe.reachable, true);
  pending[0]({ outcome: 'failed', exitCode: 255, stderr: 'ssh: connect to host box port 22: Connection timed out' });
  const out = await slow;
  assert.equal(out.ok, true);
  assert.equal(out.probe.reachable, true, JSON.stringify(out));
  assert.equal(createComputersStore({ stateDir }).get('box').probe.home, '/up');
});

test('a check started before an address change never saves, even after the address is changed back', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-epoch-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const pending = [];
  const store = createComputersStore({ stateDir, runImpl: () => new Promise((resolve) => pending.push(resolve)) });
  assert.equal(store.upsert({ name: 'Box', sshTarget: 'box' }).ok, true);
  const old = store.probe('box');
  await new Promise((r) => setImmediate(r));
  assert.equal(store.upsert({ id: 'box', name: 'Box', sshTarget: 'other' }).ok, true);
  assert.equal(store.upsert({ id: 'box', name: 'Box', sshTarget: 'box' }).ok, true);
  pending[0]({ outcome: 'failed', exitCode: 255, stderr: 'ssh: connect to host box port 22: Connection timed out' });
  assert.equal((await old).error, 'computer_probe_superseded');
  assert.equal(createComputersStore({ stateDir }).get('box').probe, null);
});

test('a folder check overlapped by a reachable check without that folder checks the folder once more', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-recheck-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const pending = [];
  const store = createComputersStore({ stateDir, runImpl: () => new Promise((resolve) => pending.push(resolve)) });
  assert.equal(store.upsert({ name: 'Box', sshTarget: 'box' }).ok, true);
  const worker = store.probe('box', { folder: '/repo' });
  const sweep = store.probe('box');
  await new Promise((r) => setImmediate(r));
  pending[1](done('/up'));
  assert.equal((await sweep).probe.reachable, true);
  pending[0]({ outcome: 'failed', exitCode: 255, stderr: 'ssh: connect to host box port 22: Connection timed out' });
  for (let i = 0; i < 50 && pending.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(pending.length, 3, 'the folder is checked again');
  pending[2](done('/up', ['folder=yes']));
  const out = await worker;
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.probe.reachable, true);
  assert.equal(out.probe.folder, '/repo');
});

