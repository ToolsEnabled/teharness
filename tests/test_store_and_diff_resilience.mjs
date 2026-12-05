#!/usr/bin/env node
// test_store_and_diff_resilience.mjs — Crash-safe atomic store (.bak + quarantine + graceful
// fallback) and incremental state-diff / applyPatch fidelity across every live state field.
import { localFetch } from './fixture-http.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSerializedStore } from '../server/lib/store.mjs';
import { diffState, applyPatch } from '../server/lib/state-diff.mjs';
import { applyStateDiff } from '../web/state-stream.js';
import { createHarnessServer } from '../server/teharness-server.mjs';

function makeTempDir(t, prefix = 'teharness-store-resilience-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function canon(v) {
  return JSON.stringify(v, (_k, x) => (
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]]))
      : x
  ));
}

test('a temporary read error on the only remaining backup preserves recovery history', t => {
  const store = createSerializedStore({ stateDir: makeTempDir(t) });
  const history = { leads: [{ id: 'saved' }] };
  const bak = Buffer.from(JSON.stringify(history));
  fs.writeFileSync(store.backupFile, bak);
  const read = fs.readFileSync;
  const denial = Object.assign(new Error('temporary backup read error'), { code: 'EACCES' });
  const failRead = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === store.backupFile) throw denial;
    return read(file, ...args);
  });
  for (const primary of [null, '{']) {
    if (primary !== null) fs.writeFileSync(store.stateFile, primary);
    assert.throws(() => store.load(() => ({ leads: [] })), { code: 'EACCES' });
    if (primary !== null) assert.equal(read(store.stateFile, 'utf8'), primary);
  }
  failRead.mock.restore();
  assert.deepEqual(fs.readFileSync(store.backupFile), bak);
  assert.deepEqual(store.load().state, history);
});

test('an incomplete workspace cannot replace its last usable backup during a save', async t => {
  const stateDir = makeTempDir(t);
  const store = createSerializedStore({ stateDir, validateState: value => Array.isArray(value?.leads) });
  const good = { leads: [{ id: 'one' }] };
  const backup = Buffer.from(JSON.stringify(good));
  fs.writeFileSync(store.backupFile, backup);
  for (const persist of [() => store.saveSync(good), () => store.enqueueSave(good)]) {
    fs.writeFileSync(store.stateFile, JSON.stringify({ unfinished: true }));
    await persist();
    assert.deepEqual(fs.readFileSync(store.backupFile), backup);
    assert.deepEqual(JSON.parse(fs.readFileSync(store.stateFile)), good);
  }
});

test('a durable action during async backup rotation keeps its newer primary snapshot', async t => {
  const store = createSerializedStore({ stateDir: makeTempDir(t) });
  assert.equal(store.saveSync({ revision: 1 }), true);
  let admitted = false;
  const chmod = fs.promises.chmod;
  t.mock.method(fs.promises, 'chmod', async (file, ...args) => {
    if (file === store.backupFile && !admitted) admitted = store.saveSync({ revision: 3 });
    return chmod(file, ...args);
  });
  await store.enqueueSave({ revision: 2 });
  assert.equal(admitted, true);
  assert.equal(JSON.parse(fs.readFileSync(store.stateFile)).revision, 3);
});

test('a Windows background backup reader cannot block a synchronous admission', { skip: process.platform !== 'win32' }, async t => {
  const store = createSerializedStore({ stateDir: makeTempDir(t) });
  assert.equal(store.saveSync({ revision: 1 }), true);
  let admitted;
  function onRead(file) {
    if (file === store.stateFile && admitted === undefined) {
      admitted = false;
      admitted = store.saveSync({ revision: 3 });
    }
  }
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const contents = read(file, ...args);
    onRead(file);
    return contents;
  });
  const readAsync = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (file !== store.stateFile) return readAsync(file, ...args);
    const handle = await fs.promises.open(file, 'r');
    try {
      onRead(file);
      return await handle.readFile(...args);
    } finally { await handle.close(); }
  });
  await store.enqueueSave({ revision: 2 });
  assert.equal(admitted, true);
  assert.equal(JSON.parse(read(store.stateFile)).revision, 3);
});

test('a failed backup write preserves the current primary and can be retried', async t => {
  const store = createSerializedStore({ stateDir: makeTempDir(t) });
  const first = { revision: 1 };
  assert.equal(store.saveSync(first), true);
  const failBackup = file => {
    if (String(file).startsWith(store.backupFile + '.tmp.')) throw Object.assign(new Error('backup storage full'), { code: 'ENOSPC' });
  };
  const open = fs.openSync;
  const syncError = t.mock.method(fs, 'openSync', (file, ...args) => { failBackup(file); return open(file, ...args); });
  const openAsync = fs.promises.open;
  const asyncError = t.mock.method(fs.promises, 'open', async (file, ...args) => { failBackup(file); return openAsync(file, ...args); });
  assert.equal(store.saveSync({ revision: 2 }), false);
  await store.enqueueSave({ revision: 3 });
  assert.equal(store.getHealth().healthy, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.stateFile)), first);
  assert.deepEqual(fs.readdirSync(path.dirname(store.stateFile)), [path.basename(store.stateFile)]);
  syncError.mock.restore();
  asyncError.mock.restore();
  assert.equal(store.saveSync({ revision: 4 }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.backupFile)), first);
});

test('flush waits for a state save that starts while an audit append is finishing', async t => {
  const dir = makeTempDir(t);
  const store = createSerializedStore({ stateDir: dir });
  let allowWrite;
  const paused = new Promise(resolve => { allowWrite = resolve; });
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (String(file).startsWith(store.stateFile + '.tmp.')) await paused;
    return open(file, ...args);
  });

  const audit = store.appendEvent({ type: 'workspace_saved' });
  let finished = false;
  const flushed = store.flush().then(() => { finished = true; });
  const saved = store.enqueueSave({ revision: 1 });
  try {
    await audit;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false, 'flush returned with an outstanding state write');
  } finally {
    allowWrite();
    await Promise.all([saved, flushed]);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['events.jsonl', 'harness-state.json']);
  assert.deepEqual(store.load().state, { revision: 1 });
});

test('atomic writes maintain a single 0600 .bak of previous valid JSON without unbounded accumulation', async (t) => {
  const dir = makeTempDir(t);
  const store = createSerializedStore({ stateDir: dir, stateFilename: 'state.json' });

  // First write: creates state.json, no .bak yet (nothing previous to back up).
  assert.equal(store.saveSync({ version: 1, leads: [{ id: 'l1' }] }), true);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(store.stateFile).mode & 0o777, 0o600);
  }

  // Second write (sync): atomically backs up v1 to state.json.bak and writes v2 to state.json.
  assert.equal(store.saveSync({ version: 2, leads: [{ id: 'l1' }, { id: 'l2' }] }), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['state.json', 'state.json.bak']);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.stateFile, 'utf8')), { version: 2, leads: [{ id: 'l1' }, { id: 'l2' }] });
  assert.deepEqual(JSON.parse(fs.readFileSync(store.backupFile, 'utf8')), { version: 1, leads: [{ id: 'l1' }] });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(store.backupFile).mode & 0o777, 0o600);
  }

  // Subsequent async & sync writes: always keep exactly one .bak holding the prior valid state.
  for (let v = 3; v <= 8; v += 1) {
    if (v % 2 === 1) {
      await store.enqueueSave({ version: v, leads: [{ id: `l${v}` }] });
      await store.flush();
    } else {
      assert.equal(store.saveSync({ version: v, leads: [{ id: `l${v}` }] }), true);
    }
    const files = fs.readdirSync(dir).sort();
    assert.deepEqual(files, ['state.json', 'state.json.bak'], `no leftover tmp or extra backups at v${v}`);
    assert.equal(JSON.parse(fs.readFileSync(store.stateFile, 'utf8')).version, v);
    assert.equal(JSON.parse(fs.readFileSync(store.backupFile, 'utf8')).version, v - 1);
  }

  // If state.json is corrupted on disk before a save, never overwrite valid .bak with corrupt bytes.
  fs.writeFileSync(store.stateFile, '{"version": 999, "broken":');
  assert.equal(store.saveSync({ version: 9, leads: [{ id: 'l9' }] }), true);
  assert.equal(JSON.parse(fs.readFileSync(store.stateFile, 'utf8')).version, 9);
  assert.equal(JSON.parse(fs.readFileSync(store.backupFile, 'utf8')).version, 7, 'valid .bak must not be overwritten by corrupt primary');
});

test('corrupt state.json is quarantined to state.json.corrupt-<timestamp> and recovers automatically from valid state.json.bak', (t) => {
  const dir = makeTempDir(t);
  const store = createSerializedStore({ stateDir: dir, stateFilename: 'state.json' });
  const validate = (d) => Boolean(d && Array.isArray(d.leads) && d.leads.length > 0);

  const v1 = { version: 1, leads: [{ id: 'lead-1', name: 'Primary Lead' }] };
  const v2 = { version: 2, leads: [{ id: 'lead-1', name: 'Primary Lead' }, { id: 'lead-2', name: 'Side Lead' }] };
  assert.equal(store.saveSync(v1), true);
  assert.equal(store.saveSync(v2), true);

  // Simulate abrupt power loss truncating state.json mid-write.
  const truncated = '{"version": 2, "leads": [{"id": "lead-1"';
  fs.writeFileSync(store.stateFile, truncated, 'utf8');

  const res = store.load(() => assert.fail('fallback must not run when valid .bak exists'), validate);
  assert.equal(res.recovered, true);
  assert.equal(res.recoveredFromBackup, true);
  assert.deepEqual(res.state, v1);
  assert.equal(res.restoredFrom, store.backupFile);
  assert.ok(res.quarantinePath && res.quarantinePath === res.backupPath);
  assert.match(path.basename(res.quarantinePath), /^state\.json\.corrupt-\d{4}-\d{2}-\d{2}T/);
  assert.equal(fs.readFileSync(res.quarantinePath, 'utf8'), truncated, 'exact truncated bytes preserved in quarantine');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(res.quarantinePath).mode & 0o777, 0o600);
  }
  assert.equal(fs.existsSync(store.stateFile), false, 'corrupt primary file moved out of active stateFile path');
  assert.equal(res.diagnostic?.code, 'recovered_from_backup');
  assert.equal(res.diagnostic?.reason, 'Invalid JSON');
  assert.equal(store.getHealth().lastDiagnostic?.code, 'recovered_from_backup');

  // Re-loading before the next save recovers from .bak again without duplicating quarantine files.
  const beforeFiles = fs.readdirSync(dir).filter((f) => f.includes('.corrupt-'));
  const second = store.load(() => assert.fail('fallback must not run on missing primary with valid .bak'), validate);
  assert.equal(second.recovered, true);
  assert.equal(second.recoveredFromBackup, true);
  assert.deepEqual(second.state, v1);
  assert.equal(second.diagnostic?.code, 'recovered_from_backup_missing_primary');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.corrupt-')), beforeFiles);
});

test('corrupt primary and corrupt .bak quarantines primary, returns null with diagnostic, and boots server cleanly', async (t) => {
  // Part A: Direct store.load() without fallback returns null cleanly with structured diagnostic.
  const dir = makeTempDir(t);
  const store = createSerializedStore({ stateDir: dir, stateFilename: 'state.json' });
  const corruptPrimary = Buffer.concat([Buffer.from('{"leads":['), Buffer.from([0xff, 0xfe])]);
  const corruptBackup = '{"leads": truncated-bak';
  fs.writeFileSync(store.stateFile, corruptPrimary);
  fs.writeFileSync(store.backupFile, corruptBackup, 'utf8');

  const loaded = store.load();
  assert.equal(loaded.state, null);
  assert.equal(loaded.recovered, true);
  assert.equal(loaded.recoveredFromBackup, false);
  assert.equal(loaded.restoredFrom, null);
  assert.ok(loaded.quarantinePath && loaded.quarantinePath === loaded.backupPath);
  assert.match(path.basename(loaded.quarantinePath), /^state\.json\.corrupt-/);
  assert.deepEqual(fs.readFileSync(loaded.quarantinePath), corruptPrimary);
  assert.equal(fs.readFileSync(store.backupFile, 'utf8'), corruptBackup, 'corrupt .bak is not silently destroyed');
  assert.equal(loaded.diagnostic?.code, 'corrupt_primary_and_backup');
  assert.equal(loaded.diagnostic?.reason, 'Invalid UTF-8');
  assert.equal(loaded.diagnostic?.backupReason, 'Invalid JSON');
  const backupArchive = loaded.diagnostic.backupQuarantinePath;
  const retry = store.load();
  assert.equal(retry.diagnostic.code, 'corrupt_backup_missing_primary');
  assert.equal(retry.diagnostic.backupQuarantinePath, backupArchive);
  assert.equal(store.saveSync({ leads: ['first'] }), true);
  await store.enqueueSave({ leads: ['second'] });
  await store.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(store.backupFile)), { leads: ['first'] });
  assert.equal(fs.readFileSync(backupArchive, 'utf8'), corruptBackup);
  assert.deepEqual(fs.readFileSync(loaded.quarantinePath), corruptPrimary);
  assert.equal(fs.readdirSync(dir).filter(file => file.includes('.corrupt-')).length, 2);

  // Part B1: Real harness server recovers previous-good workspace automatically from .bak on corrupt primary.
  const srvDir1 = makeTempDir(t, 'teharness-recover-bak-');
  const commonOpts = {
    port: 0,
    execMode: 'preview',
    probeVersionsOnStart: false,
    localLlmUrl: 'http://127.0.0.1:9',
    teciApiUrl: 'http://127.0.0.1:9',
  };
  const s1 = createHarnessServer({ ...commonOpts, stateDir: srvDir1 });
  const { url: url1 } = await s1.listen();
  let customLeadId = null;
  try {
    const created = await (await localFetch(`${url1}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Recovered Backup Lead', provider: 'claude' }),
    })).json();
    customLeadId = created.lead.id;
    // Two durable saves ensure harness-state.json.bak holds the state containing customLeadId.
    await localFetch(`${url1}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ turnTimeoutSec: 320 }),
    });
    await localFetch(`${url1}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ turnTimeoutSec: 340 }),
    });
    await s1.store.flush();
  } finally {
    await s1.close();
  }
  const statePath1 = path.join(srvDir1, 'harness-state.json');
  assert.ok(fs.existsSync(`${statePath1}.bak`), 'harness-state.json.bak must exist after durable saves');
  fs.writeFileSync(statePath1, '{"leads":[{"id":"corrupt-mid-write', 'utf8');

  const s2 = createHarnessServer({ ...commonOpts, stateDir: srvDir1 });
  const { url: url2 } = await s2.listen();
  try {
    const st = await (await localFetch(`${url2}/api/state`)).json();
    assert.ok(st.leads.some((l) => l.id === customLeadId && l.name === 'Recovered Backup Lead'), 'server recovered lead from .bak');
    assert.equal(st.turnTimeoutSec, 320, 'server restored previous-good snapshot from .bak');
    assert.ok(fs.readdirSync(srvDir1).some((f) => f.startsWith('harness-state.json.corrupt-')), 'corrupt primary was quarantined');
  } finally {
    await s2.close();
  }
  fs.unlinkSync(statePath1);
  const restored = createHarnessServer({ ...commonOpts, stateDir: srvDir1 });
  await restored.listen();
  await restored.close();
  const recoveryEvents = fs.readFileSync(path.join(srvDir1, 'events.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(event => event.type.startsWith('state_recovered'));
  assert.equal(recoveryEvents.at(-1).type, 'state_recovered_from_backup');
  assert.equal(recoveryEvents.at(-1).detail, 'Restored workspace from harness-state.json.bak.');

  // Part B2: Real harness server boots cleanly when BOTH primary and .bak are corrupt.
  const srvDir2 = makeTempDir(t, 'teharness-corrupt-both-');
  fs.writeFileSync(path.join(srvDir2, 'harness-state.json'), '{not-valid-json', 'utf8');
  fs.writeFileSync(path.join(srvDir2, 'harness-state.json.bak'), '[also-invalid', 'utf8');

  const s3 = createHarnessServer({ ...commonOpts, stateDir: srvDir2 });
  const { url: url3 } = await s3.listen();
  try {
    const healthRes = await localFetch(`${url3}/health`);
    assert.equal(healthRes.status, 200);
    const st = await (await localFetch(`${url3}/api/state`)).json();
    assert.ok(Array.isArray(st.leads) && st.leads.length > 0, 'server booted with fresh valid leads');
    assert.ok(fs.readdirSync(srvDir2).some((f) => f.startsWith('harness-state.json.corrupt-')));
  } finally {
    await s3.close();
  }
  const recoveryEvent = fs.readFileSync(path.join(srvDir2, 'events.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).find(event => event.code === 'corrupt_primary_and_backup');
  const [primaryArchive, damagedBackup] = ['harness-state.json.corrupt-', 'harness-state.json.bak.corrupt-']
    .map(prefix => fs.readdirSync(srvDir2).find(file => file.startsWith(prefix)));
  assert.ok(recoveryEvent.detail.includes(primaryArchive));
  assert.ok(recoveryEvent.detail.includes(damagedBackup));
});

test('a failed backup archive write preserves both damaged originals and permits recovery on retry', t => {
  const store = createSerializedStore({ stateDir: makeTempDir(t) });
  fs.writeFileSync(store.stateFile, 'primary fragment');
  fs.writeFileSync(store.backupFile, 'backup fragment');
  const fullDisk = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  const failSync = t.mock.method(fs, 'fsyncSync', () => { throw fullDisk; });
  assert.throws(() => store.load(), { code: 'ENOSPC' });
  failSync.mock.restore();
  assert.equal(fs.readFileSync(store.stateFile, 'utf8'), 'primary fragment');
  assert.equal(fs.readFileSync(store.backupFile, 'utf8'), 'backup fragment');
  const loaded = store.load();
  assert.equal(fs.readFileSync(loaded.diagnostic.backupQuarantinePath, 'utf8'), 'backup fragment');
});

test('diffState + applyPatch and web applyStateDiff preserve every live field across realistic streaming transitions', () => {
  let state = {
    activeLeadId: 'lead-1',
    sideLeadIds: [],
    offloadPolicy: {
      mode: 'hybrid',
      metrics: {
        measured: true,
        dayKey: '2026-12-02',
        totalContracts: 0,
        offloadedContracts: 0,
        frontierContracts: 0,
        teciTokensIn: 0,
        teciTokensOut: 0,
        frontierTokensTotal: 0,
        frontierTokensSavedK: 0,
        frontierTokensSavedM: 0,
        dollarsSavedToday: 0,
        offloadPct: 0,
        quotaMultiplierX: 1,
        liveTeciCalls: 0,
        liveTeciHits: 0,
        fallbackCalls: 0,
        byTaskClass: {},
        lastMeasuredAt: null,
      },
    },
    savings: {
      measured: true,
      dollarsSavedToday: 0,
      frontierTokensSavedK: 0,
      offloadPct: 0,
      quotaMultiplierX: 1,
    },
    leads: [
      {
        id: 'lead-1',
        name: 'Lead Architect',
        provider: 'claude',
        totalTurns: 0,
        offloadedTurns: 0,
        tokensSavedK: 0,
        offloadPct: 0,
        messages: [
          { id: 'm1', role: 'user', text: 'Inspect store and state diff' },
          {
            id: 'm2',
            role: 'assistant',
            text: '',
            thinking: '',
            thinkingDurationMs: null,
            streaming: true,
            statusLine: 'Thinking…',
            toolEvents: [],
          },
        ],
      },
      {
        id: 'lead-2',
        name: 'Side Verifier',
        provider: 'codex',
        totalTurns: 0,
        offloadedTurns: 0,
        tokensSavedK: 0,
        offloadPct: 0,
        messages: [],
      },
    ],
    board: [
      { id: 'b1', at: '2026-12-02T11:00:00.000Z', author: 'operator', tag: 'NOTE', text: 'Initial pinned note' },
    ],
    doctor: null,
  };

  function assertTransition(label, mutator, { expectSmallerThanFull = false } = {}) {
    const prevSnapshot = structuredClone(state);
    const next = structuredClone(state);
    mutator(next);

    const patch = diffState(state, next);
    assert.notEqual(patch, undefined, `${label}: expected non-empty patch`);
    assert.equal(diffState(next, next), undefined, `${label}: equal state must produce undefined diff`);

    // Apply via server-side applyPatch (direct and JSON-transported) and web/state-stream applyStateDiff.
    const wirePatch = JSON.parse(JSON.stringify(patch));
    const rebuiltDirect = applyPatch(state, patch);
    const rebuiltWire = applyPatch(JSON.parse(JSON.stringify(state)), wirePatch);
    const rebuiltWeb = applyStateDiff(JSON.parse(JSON.stringify(state)), wirePatch);

    assert.equal(canon(state), canon(prevSnapshot), `${label}: base state must not be mutated`);
    assert.equal(canon(rebuiltDirect), canon(next), `${label}: applyPatch direct mismatch`);
    assert.equal(canon(rebuiltWire), canon(next), `${label}: applyPatch wire mismatch`);
    assert.equal(canon(rebuiltWeb), canon(next), `${label}: web applyStateDiff mismatch`);

    if (expectSmallerThanFull) {
      const patchBytes = JSON.stringify(wirePatch).length;
      const fullBytes = JSON.stringify(next).length;
      assert.ok(patchBytes < fullBytes, `${label}: patch (${patchBytes} B) should be smaller than full (${fullBytes} B)`);
    }

    state = next;
  }

  // 1. Real measured savings tick (offloadPolicy.metrics + savings + lead counters)
  assertTransition('real savings tick 1', (s) => {
    const m = s.offloadPolicy.metrics;
    m.totalContracts = 1;
    m.offloadedContracts = 1;
    m.teciTokensIn = 4200;
    m.teciTokensOut = 850;
    m.frontierTokensSavedK = 5.05;
    m.frontierTokensSavedM = 0.005;
    m.dollarsSavedToday = 0.0245;
    m.offloadPct = 100;
    m.quotaMultiplierX = 3.2;
    m.liveTeciCalls = 1;
    m.liveTeciHits = 1;
    m.byTaskClass.research = { count: 1, avgLatencyMs: 215 };
    m.lastMeasuredAt = '2026-12-02T11:30:01.000Z';
    s.savings = { measured: true, dollarsSavedToday: 0.0245, frontierTokensSavedK: 5.05, offloadPct: 100, quotaMultiplierX: 3.2 };
    s.leads[0].totalTurns = 1;
    s.leads[0].offloadedTurns = 1;
    s.leads[0].tokensSavedK = 5.05;
    s.leads[0].offloadPct = 100;
  }, { expectSmallerThanFull: true });

  // 2. UTC dayKey rollover resetting dollarsSavedToday to 0 (falsy numeric transition)
  assertTransition('savings UTC dayKey rollover to zero', (s) => {
    s.offloadPolicy.metrics.dayKey = '2026-12-03';
    s.offloadPolicy.metrics.dollarsSavedToday = 0;
    s.savings.dollarsSavedToday = 0;
  }, { expectSmallerThanFull: true });

  // 3. Thinking streaming appends + toolEvents[] add, output streaming, completion, and duplicate callId fallback
  assertTransition('thinking chunk 1 + toolEvent start', (s) => {
    const msg = s.leads[0].messages[1];
    msg.thinking = 'Checking server/lib/store.mjs...\n';
    msg.statusLine = 'Running Read server/lib/store.mjs';
    msg.toolEvents.push({
      id: 'tc_1',
      kind: 'tool',
      name: 'Read',
      input: 'server/lib/store.mjs',
      output: '',
      status: 'running',
      startedAt: 1764675001000,
      durationMs: null,
    });
  }, { expectSmallerThanFull: true });

  assertTransition('thinking chunk 2 + toolEvent output update + second edit tool', (s) => {
    const msg = s.leads[0].messages[1];
    msg.thinking += 'Verified fsync quarantine path. Now auditing state-diff.mjs.\n';
    msg.toolEvents[0].output = '312 lines read';
    msg.toolEvents[0].status = 'done';
    msg.toolEvents[0].durationMs = 44;
    msg.toolEvents.push({
      id: 'tc_2',
      kind: 'edit',
      name: 'Edit',
      input: 'server/lib/store.mjs',
      output: '',
      status: 'running',
      startedAt: 1764675002000,
      durationMs: null,
    });
  }, { expectSmallerThanFull: true });

  assertTransition('thinking finalize + toolEvent duplicate callId fallback + text output', (s) => {
    const msg = s.leads[0].messages[1];
    msg.thinking += 'All checks green.';
    msg.thinkingDurationMs = 1840;
    msg.streaming = false;
    msg.statusLine = '';
    msg.text = 'Hardened store.mjs and verified state-diff.mjs.';
    msg.toolEvents[1].status = 'done';
    msg.toolEvents[1].output = 'Updated atomically';
    msg.toolEvents[1].durationMs = 68;
    // Duplicate id forces $i index-diff fallback; must still reconstruct identically.
    msg.toolEvents.push({
      id: 'tc_2',
      kind: 'tool',
      name: 'Bash',
      input: 'node --check',
      output: 'OK',
      status: 'done',
      startedAt: 1764675003000,
      durationMs: 19,
    });
  });

  // 4. board[] prepend (standard keyed $a/$c path) and legacy id-less entry fallback ($i path)
  assertTransition('board[] prepend keyed activity', (s) => {
    s.board.unshift({
      id: 'b2',
      at: '2026-12-02T11:31:00.000Z',
      author: 'lead-1',
      tag: 'RESULT',
      text: 'Atomic backup verified',
      generatedBy: 'harness',
    });
  }, { expectSmallerThanFull: true });

  assertTransition('board[] append entry without id falls back cleanly to index diff', (s) => {
    s.board.push({ at: '2026-12-02T11:31:10.000Z', author: 'legacy', tag: 'NOTE', text: 'Id-less entry' });
  });

  // 5. sideLeadIds pin, swap, and clear
  assertTransition('sideLeadIds pin lead-2', (s) => {
    s.sideLeadIds = ['lead-2'];
  }, { expectSmallerThanFull: true });

  // 6. Lead fork (new lead with cloned history + forkedFrom) + pin forked lead to side
  assertTransition('lead fork + sideLeadIds swap', (s) => {
    s.leads.push({
      id: 'lead-3',
      name: 'Lead Architect (Fork)',
      provider: 'claude',
      forkedFrom: 'lead-1',
      totalTurns: 1,
      offloadedTurns: 1,
      tokensSavedK: 5.05,
      offloadPct: 100,
      messages: structuredClone(s.leads[0].messages),
    });
    s.sideLeadIds = ['lead-3'];
  });

  // 7. Lead delete + sideLeadIds clear
  assertTransition('lead delete + sideLeadIds clear', (s) => {
    s.leads = s.leads.filter((l) => l.id !== 'lead-2');
    s.sideLeadIds = [];
  }, { expectSmallerThanFull: true });

  // 8. Doctor status transition: null -> populated -> alert + cooldown add -> cooldown clear + journal unshift
  assertTransition('doctor null -> active snapshot', (s) => {
    s.doctor = {
      status: 'watching',
      enabled: true,
      autoHeal: true,
      activeRoute: { provider: 'claude', model: 'claude-opus-4-6', effort: 'high' },
      failoverChain: [
        { provider: 'claude', tier: 'frontier', available: true, cooldownUntil: null },
        { provider: 'codex', tier: 'frontier', available: true, cooldownUntil: null },
      ],
      cooldowns: {},
      activeAlerts: [],
      suppressedAlerts: [],
      recentJournal: [
        { id: 'doc_1', at: '2026-12-02T11:32:00.000Z', kind: 'check', summary: 'All healthy', remediated: false },
      ],
      stats: { totalChecks: 1, heals: 0 },
    };
  });

  assertTransition('doctor alert + cooldown set + journal unshift', (s) => {
    s.doctor.status = 'degraded';
    s.doctor.failoverChain[0].available = false;
    s.doctor.failoverChain[0].cooldownUntil = 1764675600000;
    s.doctor.cooldowns.claude = 1764675600000;
    s.doctor.activeAlerts.push({ id: 'al_1', leadId: 'lead-1', severity: 'warn', text: 'Provider rate limit' });
    s.doctor.recentJournal.unshift({
      id: 'doc_2',
      at: '2026-12-02T11:33:00.000Z',
      kind: 'heal',
      summary: 'Recorded cooldown for claude',
      remediated: true,
    });
    s.doctor.stats.totalChecks = 2;
    s.doctor.stats.heals = 1;
  }, { expectSmallerThanFull: true });

  assertTransition('doctor cooldown cleared ($x key removal) + alert resolved', (s) => {
    s.doctor.status = 'watching';
    s.doctor.failoverChain[0].available = true;
    s.doctor.failoverChain[0].cooldownUntil = null;
    delete s.doctor.cooldowns.claude;
    s.doctor.activeAlerts = [];
    s.doctor.stats.totalChecks = 3;
  }, { expectSmallerThanFull: true });

  // 9. In-memory undefined property semantics match JSON serialization (delete key / null array slot).
  const objPatch = diffState({ keep: 1, dropMe: 'stale' }, { keep: 1, dropMe: undefined });
  assert.deepEqual(objPatch, { $o: {}, $x: ['dropMe'] });
  assert.deepEqual(applyPatch({ keep: 1, dropMe: 'stale' }, objPatch), { keep: 1 });
  assert.equal(diffState({ keep: 1 }, { keep: 1, ignored: undefined }), undefined);

  const arrPatch = diffState([1], [1, undefined]);
  assert.deepEqual(arrPatch, { $i: { 1: { $v: null } }, $n: 2 });
  assert.deepEqual(applyPatch([1], arrPatch), [1, null]);
});
