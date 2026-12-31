import { localFetch as fetch } from './fixture-http.mjs';
import './test_lead_names.mjs';
import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import { createComputersStore } from '../server/lib/computers.mjs';

async function request(url, route, body, status, method = 'POST', stateDir = undefined) {
  const res = await fetch(url + route, {method, headers: {'content-type': 'application/json', ...(stateDir ? workspaceAdminHeaders(stateDir) : {})}, body: JSON.stringify(body)});
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
}

async function attachBuildBox(url, stateDir) {
  const {defaultWorkspaceId} = await (await fetch(url + '/api/workspaces')).json();
  await request(url, '/api/workspaces/' + defaultWorkspaceId, {
    computers: ['local', 'build-box'].map(computerId => ({computerId, allowWorkers: true})),
  }, 200, 'PATCH', stateDir);
}

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeProc() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    proc.exitCode = 0;
  };
  return proc;
}

async function pollUntil(fn, timeoutMs = 4000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

test('Computers API: local exists with zero config; upsert, probe, remove & in-use guard work', async () => {
  const stateDir = mkTempDir('teharness-comp-');
  const probeCalls = [];
  const runImpl = async (cmd, args) => {
    probeCalls.push({ cmd, args });
    return {
      outcome: RUN_OUTCOME.SUCCESS,
      exitCode: 0,
      stdout: [PROBE_SENTINEL, 'home=/srv/dev', 'cli=claude', 'cli=codex', 'folder=yes', `end=${PROBE_SENTINEL}`].join('\n'),
      stderr: '',
    };
  };

  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, runImpl });
  const { url } = await harness.listen();
  try {
    const list0 = await (await fetch(`${url}/api/computers`)).json();
    assert.equal(list0.ok, true);
    assert.equal(list0.computers.length, 1);
    assert.equal(list0.computers[0].id, 'local');
    assert.equal(list0.computers[0].name, 'This computer');
    assert.equal(list0.computers[0].reachable, true);
    const snapshot = await (await fetch(`${url}/api/state`)).json();
    const local = snapshot.computers.find(computer => computer.id === 'local');
    assert.ok(Number.isFinite(Date.parse(snapshot.telemetry.probedAt)));
    assert.equal(local.probe.at, snapshot.telemetry.probedAt);


    // Invalid SSH target rejected
    const badRes = await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upsert', name: 'Bad', sshTarget: '-oProxyCommand=id' }),
    });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).error, 'ssh_target_invalid');

    // Upsert + probe remote computer
    const upRes = await (await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upsert', name: 'Build Box', sshTarget: 'buildbox', probe: true, folder: '~/repo' }),
    })).json();
    assert.equal(upRes.ok, true);
    assert.equal(upRes.computer.id, 'build-box');
    assert.equal(upRes.probe.reachable, true);
    assert.equal(upRes.probe.folderExists, true);
    assert.deepEqual(upRes.probe.clis, { claude: true, codex: true, grok: false, agy: false });
    assert.equal(probeCalls.length, 1);

    // Local cannot be removed
    const rmLocal = await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceAdminHeaders(stateDir) },
      body: JSON.stringify({ action: 'remove', id: 'local' }),
    });
    assert.equal(rmLocal.status, 400);
    assert.equal((await rmLocal.json()).error, 'local_protected');

    await attachBuildBox(url, stateDir);
    // Spawn a remote lead -> computer cannot be removed while in use
    const spawned = await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 'build-box', provider: 'claude', folder: '~/repo', name: 'Remote Lead' }),
    })).json();
    assert.equal(spawned.ok, true);
    assert.equal(spawned.lead.computerId, 'build-box');
    assert.equal(spawned.lead.computerName, 'Build Box');
    assert.equal(spawned.lead.workspace, '~/repo');
    assert.equal(spawned.lead.accountLabel, 'default sign-in on Build Box');
    assert.ok(spawned.lead.remoteDiskNotice);

    // Remote lead refuses git PR & worktree honestly
    const prRes = await fetch(`${url}/api/leads/${spawned.lead.id}/pr`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(prRes.status, 400);
    assert.equal((await prRes.json()).error, 'remote_not_available');
    const wtRes = await fetch(`${url}/api/leads/${spawned.lead.id}/worktree`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(wtRes.status, 400);
    assert.equal((await wtRes.json()).error, 'remote_not_available');

    // Remove while lead exists -> 409 computer_in_use
    const rmBusy = await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceAdminHeaders(stateDir) },
      body: JSON.stringify({ action: 'remove', id: 'build-box' }),
    });
    assert.equal(rmBusy.status, 409);
    assert.equal((await rmBusy.json()).error, 'computer_in_use');

    // Delete lead, then remove computer succeeds
    await fetch(`${url}/api/leads/${spawned.lead.id}`, { method: 'DELETE' });
    const rmOk = await (await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceAdminHeaders(stateDir) },
      body: JSON.stringify({ action: 'remove', id: 'build-box' }),
    })).json();
    assert.equal(rmOk.ok, true);
    assert.equal(rmOk.removedId, 'build-box');
  } finally {
    await harness.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('computer edits preserve unreadable and invalid inventories until a successful retry', async t => {
  const stateDir = mkTempDir('teharness-inventory-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const file = path.join(stateDir, 'computers.json');
  const first = { id: 'first', name: 'Büro', sshTarget: 'first' };
  const next = { name: 'Second', sshTarget: 'second' };
  const saved = '\ufeff' + JSON.stringify({ version: 1, computers: [first] });
  fs.writeFileSync(file, saved);
  const read = fs.readFileSync;
  const denied = Object.assign(new Error('temporarily unreadable'), { code: 'EACCES' });
  const failRead = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw denied;
    return read(target, ...args);
  });
  const store = createComputersStore({ stateDir });
  assert.match(store.getLoadError(), /EACCES/);
  assert.equal(store.upsert(next).status, 503);
  assert.equal(store.remove('first').status, 503);
  assert.equal((await store.probe('first')).status, 503);
  failRead.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  assert.equal(store.list()[0].name, first.name);
  assert.equal(store.getLoadError(), null);
  const replace = fs.renameSync;
  const failSave = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw denied;
    return replace(from, to);
  });
  for (const edit of [() => store.upsert(next), () => store.upsert({ ...first, name: 'Changed' }), () => store.remove('first')]) {
    assert.throws(edit, { code: 'EACCES', status: 503 });
    assert.deepEqual(store.list().map(c => c.name), [first.name]);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    assert.deepEqual(fs.readdirSync(stateDir), ['computers.json']);
  }
  failSave.mock.restore();
  for (const incomplete of [{}, { computers: [first, null] }, { computers: [first, first] }, { version: 2, computers: [first] }]) {
    const original = JSON.stringify(incomplete);
    fs.writeFileSync(file, original);
    store.reload();
    assert.equal(store.upsert(next).status, 409);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  fs.writeFileSync(file, saved);
  assert.equal(store.upsert(next).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).computers.map(c => c.name), [first.name, next.name]);
});

test('a saved computer reports a superseded optional probe and keeps the newer target result', async t => {
  const stateDir = mkTempDir('teharness-probe-order-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let finishFirst;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  function result(home) {
    return { outcome: RUN_OUTCOME.SUCCESS, stdout: [PROBE_SENTINEL, 'home=' + home, 'cli=codex', 'end=' + PROBE_SENTINEL].join('\n') };
  }
  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir,
    localLlmUrl: 'http://127.0.0.1:0', teciApiUrl: 'http://127.0.0.1:0',
    runImpl: async (_cmd, args) => {
      if (!args.includes('first-target')) return result('/new-target');
      started();
      return new Promise(resolve => { finishFirst = () => resolve(result('/old-target')); });
    } });
  const { url } = await harness.listen();
  const send = data => fetch(url + '/api/computers', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'upsert', name: 'Ordered', probe: true, ...data }) });
  try {
    const original = send({ sshTarget: 'first-target' });
    await waiting;
    const revised = await (await send({ id: 'ordered', sshTarget: 'second-target' })).json();
    assert.equal(revised.probe.home, '/new-target');
    finishFirst();
    const response = await original;
    const saved = await response.json();
    assert.equal(response.status, 200);
    assert.equal(saved.ok, true);
    assert.equal(saved.probe, null);
    assert.equal(saved.probeError.error, 'computer_probe_superseded');
    assert.equal(saved.probeError.status, 409);
    const reopened = createComputersStore({ stateDir }).get('ordered');
    assert.equal(reopened.sshTarget, 'second-target');
    assert.equal(reopened.probe.home, '/new-target');
  } finally {
    finishFirst?.();
    await harness.close();
  }
});

test('an active hub preserves external computer edits and rechecks the file when a probe finishes', async t => {
  const stateDir = mkTempDir('teharness-inventory-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let finish;
  const store = createComputersStore({ stateDir, runImpl: () => new Promise(resolve => {
    finish = () => resolve({ outcome: RUN_OUTCOME.SUCCESS,
      stdout: [PROBE_SENTINEL, 'home=/sample', 'end=' + PROBE_SENTINEL].join('\n') });
  }) });
  assert.equal(store.upsert({ name: 'First', sshTarget: 'first' }).ok, true);
  const file = store.filePath;
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  const other = { id: 'elsewhere', name: 'Independent edit', sshTarget: 'elsewhere' };
  disk.computers.push(other);
  const edited = JSON.stringify(disk);
  fs.writeFileSync(file, edited);
  const read = fs.readFileSync;
  const failRead = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('read denied'), { code: 'EACCES' });
    return read(target, ...args);
  });
  assert.equal(store.upsert({ name: 'Second', sshTarget: 'second' }).status, 503);
  assert.equal(store.remove('first').status, 503);
  failRead.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
  assert.equal(store.upsert({ name: 'Second', sshTarget: 'second' }).ok, true);
  const firstCheck = store.probe('first');
  const during = JSON.parse(fs.readFileSync(file, 'utf8'));
  during.computers.find(c => c.id === 'elsewhere').name = 'Edited while checking';
  fs.writeFileSync(file, JSON.stringify(during));
  finish();
  assert.equal((await firstCheck).ok, true);
  assert.equal(store.get('elsewhere').name, 'Edited while checking');
  assert.deepEqual(store.list().map(c => c.id), ['first', 'elsewhere', 'second']);
  const stale = store.probe('first');
  const latest = JSON.parse(fs.readFileSync(file, 'utf8'));
  latest.computers[0].sshTarget = 'changed-target';
  const replaced = JSON.stringify(latest);
  fs.writeFileSync(file, replaced);
  finish();
  assert.equal((await stale).error, 'computer_probe_superseded');
  assert.equal(fs.readFileSync(file, 'utf8'), replaced);
});

test('Model catalog, models.json reload, honest effort validation, and per-computer accountId', async () => {
  const stateDir = mkTempDir('teharness-models-');
  const profA = mkTempDir('teharness-prof-a-');
  const runImpl = async () => ({
    outcome: RUN_OUTCOME.SUCCESS,
    exitCode: 0,
    stdout: [PROBE_SENTINEL, 'home=/srv/dev', 'cli=claude', 'cli=codex', 'cli=grok', 'cli=agy', `end=${PROBE_SENTINEL}`].join('\n'),
    stderr: '',
  });

  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, runImpl });
  const { url } = await harness.listen();
  try {
    // 1. Built-in catalog & reload with valid/invalid models.json
    const m0 = await (await fetch(`${url}/api/models`)).json();
    assert.equal(m0.ok, true);
    assert.equal(m0.modelCatalog.source, 'built-in');
    assert.ok(m0.providers.claude.models.some((m) => m.id === 'claude-opus-5-5' && m.efforts.includes('max')));
    assert.ok(m0.providers.codex.models.some((m) => m.id === 'gpt-6.1-sol' && m.efforts.includes('ultra')));

    fs.writeFileSync(path.join(stateDir, 'models.json'), '{ invalid json', 'utf8');
    const badReload = await fetch(`${url}/api/models/reload`, { method: 'POST' });
    assert.equal(badReload.status, 400);
    assert.equal((await badReload.json()).error, 'models_json_invalid');

    fs.writeFileSync(path.join(stateDir, 'models.json'), '\ufeff' + JSON.stringify({
      claude: [{ id: 'claude-custom-9', label: 'Claude Custom 9', short: 'Custom 9', efforts: ['low', 'max'], defaultEffort: 'max' }],
    }), 'utf8');
    const okReload = await (await fetch(`${url}/api/models/reload`, { method: 'POST' })).json();
    assert.equal(okReload.ok, true);
    assert.equal(okReload.modelCatalog.source, 'models.json');
    assert.deepEqual(okReload.modelCatalog.replacedVendors, ['claude']);
    assert.equal(okReload.providers.claude.models[0].id, 'claude-custom-9');
    assert.ok(okReload.providers.codex.models.some((m) => m.id === 'gpt-6.2-sol'));

    // 2. Honest effort refusal (never clamped silently)
    const badEffSpawn = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', model: 'claude-custom-9', effort: 'medium' }),
    });
    assert.equal(badEffSpawn.status, 400);
    assert.equal((await badEffSpawn.json()).error, 'invalid_effort');

    // Model with efforts: [] refuses explicit effort with 400
    const badFlashEff = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'antigravity', model: 'gemini-pro-orchestrator-neon', effort: 'high' }),
    });
    assert.equal(badFlashEff.status, 400);
    assert.equal((await badFlashEff.json()).error, 'invalid_effort');

    // Model with efforts: [] succeeds when effort omitted / null / auto
    const okFlash = await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'antigravity', model: 'gemini-pro-orchestrator-neon' }),
    })).json();
    assert.equal(okFlash.ok, true);
    assert.equal(okFlash.lead.effort, null);

    // Refuses invalid effort on PATCH, message, broadcast, and dispatch-worker
    const badPatch = await fetch(`${url}/api/leads/${okFlash.lead.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ effort: 'xhigh' }),
    });
    assert.equal(badPatch.status, 400);
    assert.equal((await badPatch.json()).error, 'invalid_effort');

    const badMsg = await fetch(`${url}/api/leads/${okFlash.lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello', effort: 'high' }),
    });
    assert.equal(badMsg.status, 400);
    assert.equal((await badMsg.json()).error, 'invalid_effort');

    const badWorkerEff = await fetch(`${url}/api/leads/${okFlash.lead.id}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objective: 'check', effort: 'high' }),
    });
    assert.equal(badWorkerEff.status, 400);
    assert.equal((await badWorkerEff.json()).error, 'invalid_effort');

    // 3. Per-computer subscriptions (accountId)
    await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upsert', name: 'Build Box', sshTarget: 'buildbox', probe: true }),
    });
    const addLocalAcc = await (await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add', id: 'acc-claude-alt', provider: 'claude', label: 'Claude Team', profileDir: profA }),
    })).json();
    assert.equal(addLocalAcc.ok, true);

    const addRemoteAcc = await (await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add', id: 'acc-claude-remote', provider: 'claude', label: 'Claude BuildBox', computerId: 'build-box', profileDir: '~/.claude-work' }),
    })).json();
    assert.equal(addRemoteAcc.ok, true);

    // Local lead accepts local Claude account, refuses remote account and wrong-vendor account
    const okPinned = await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', accountId: 'acc-claude-alt', effort: 'max' }),
    })).json();
    assert.equal(okPinned.ok, true);
    assert.equal(okPinned.lead.accountId, 'acc-claude-alt');
    assert.equal(okPinned.lead.accountLabel, 'Claude Team');
    assert.equal(okPinned.lead.effort, 'max');

    const crossComp = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', computerId: 'local', accountId: 'acc-claude-remote' }),
    });
    assert.equal(crossComp.status, 400);
    assert.equal((await crossComp.json()).error, 'account_computer_mismatch');

    const crossVendor = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'codex', accountId: 'acc-claude-alt' }),
    });
    assert.equal(crossVendor.status, 400);
    assert.equal((await crossVendor.json()).error, 'account_vendor_mismatch');

    // Driver launch specs pass native effort flags with zero clamping
    const clSpec = buildDriverLaunchSpec('claude', { model: 'claude-opus-5-5', effort: 'max' });
    assert.equal(clSpec.args[clSpec.args.indexOf('--effort') + 1], 'max');
    const grSpec = buildDriverLaunchSpec('grok', { model: 'grok-4.7', effort: 'xhigh' });
    assert.equal(grSpec.args[grSpec.args.indexOf('--reasoning-effort') + 1], 'xhigh');
    const cdSpec = buildDriverLaunchSpec('codex', { model: 'gpt-6.1-sol', effort: 'ultra' });
    assert.equal(cdSpec.effort, 'ultra');
    const agSpec = buildDriverLaunchSpec('antigravity', { model: 'gemini-4-neon-xhigh' });
    assert.equal(agSpec.args.includes('--effort'), false);
  } finally {
    await harness.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(profA, { recursive: true, force: true });
  }
});

test('Workers: preview mode never says Verified; live mode fails closed, runs remote worker, and stops cleanly', async () => {
  const stateDir = mkTempDir('teharness-workers-');
  const probeState = { reachable: true, folderExists: true, clis: { claude: true, codex: true, grok: false, agy: false } };
  const stopCommands = [];
  const spawnedCalls = [];
  let releaseCleanup;
  const cleanupGate = new Promise(resolve => { releaseCleanup = resolve; });

  const runImpl = async (cmd, args) => {
    const remoteCmd = args[args.length - 1] || '';
    if (remoteCmd.includes('teharness-stop=')) {
      stopCommands.push({ cmd, args, remoteCmd });
      if (remoteCmd.includes("teharness-stop '54002' '848'")) await cleanupGate;
      return { outcome: RUN_OUTCOME.SUCCESS, exitCode: 0, stdout: 'teharness-stop=clean\n', stderr: '' };
    }
    if (!probeState.reachable) {
      return { outcome: RUN_OUTCOME.NON_ZERO_EXIT, exitCode: 255, stdout: '', stderr: 'ssh: connect failed' };
    }
    const lines = [PROBE_SENTINEL, 'home=/srv/dev', 'memAvailableKiB=8000000', 'memTotalKiB=16000000', 'load1m=0.12', 'cores=8'];
    for (const [bin, installed] of Object.entries(probeState.clis)) {
      if (installed) lines.push(`cli=${bin}`);
    }
    if (remoteCmd.includes('folder=yes')) {
      lines.push(probeState.folderExists ? 'folder=yes' : 'folder=no');
    }
    lines.push(`end=${PROBE_SENTINEL}`);
    return { outcome: RUN_OUTCOME.SUCCESS, exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
  };

  let nextWorkerBehavior = 'complete';
  const spawnImpl = (cmd, args, opts) => {
    const proc = makeFakeProc();
    spawnedCalls.push({ cmd, args, opts, proc });
    const token = /teharness-lease '([a-f0-9]{32})'/.exec(args.at(-1))?.[1];
    proc.stdin.on('data', (data) => {
      if (String(data).trim() === 'TEHARNESS_HEARTBEAT') return;
      if (token) proc.stderr.write(`TEHARNESS_REMOTE_ID=${token}\t${54000 + spawnedCalls.length}\t848\t11111111-1111-4111-8111-111111111111\t/usr/bin/bash\n`);
      if (nextWorkerBehavior === 'complete') {
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'w-sess-1', model: 'claude-sonnet-5-5' })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'buildbox-host-ok' }] } })}\n`);
        proc.stdout.write(`${JSON.stringify({ type: 'result', is_error: false, result: 'buildbox-host-ok', usage: { input_tokens: 120, output_tokens: 15, cache_read_input_tokens: 40 } })}\n`);
      } else if (nextWorkerBehavior === 'hang') {
        proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'w-sess-hang' })}\n`);
      }
    });
    return proc;
  };

  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'preview',
    runImpl,
    spawnImpl,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', location: bin === 'claude' ? '/usr/local/bin/claude' : null }),
  });
  const { url } = await harness.listen();
  try {
    const st0 = await (await fetch(`${url}/api/state`)).json();
    const leadId = st0.activeLeadId;

    // 1. Preview mode worker MUST say preview and NEVER show "Verified" or check mark
    const prevRes = await (await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objective: 'Check repo' }),
    })).json();
    assert.equal(prevRes.ok, true);
    assert.equal(prevRes.worker.preview, true);
    const prevDone = await pollUntil(async () => {
      const s = await (await fetch(`${url}/api/state`)).json();
      const w = s.leads.find((l) => l.id === leadId)?.workers.find((x) => x.id === prevRes.worker.id);
      return w && w.status !== 'running' ? w : null;
    });
    assert.ok(prevDone);
    assert.equal(prevDone.preview, true);
    assert.equal(prevDone.placement, 'preview');
    assert.ok(prevDone.checks.includes('preview-only'));
    const serializedPreview = JSON.stringify(prevDone);
    assert.equal(/verified/i.test(serializedPreview), false, `Preview worker must never say Verified: ${serializedPreview}`);
    assert.equal(spawnedCalls.length, 0);

    // 2. Switch to live-cli and add remote computer
    await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ execMode: 'live-cli' }),
    });
    await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upsert', name: 'Build Box', sshTarget: 'buildbox', probe: true }),
    });

    await attachBuildBox(url, stateDir);
    // Fail closed: remote folder missing
    probeState.folderExists = false;
    const missFolder = await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 'build-box', folder: '~/does-not-exist', provider: 'claude', objective: 'print hostname' }),
    });
    assert.equal(missFolder.status, 400);
    assert.equal((await missFolder.json()).error, 'folder_not_found');
    assert.equal(spawnedCalls.length, 0);

    // Fail closed: remote CLI not installed
    probeState.folderExists = true;
    const missCli = await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 'build-box', folder: '~/repo', provider: 'grok', objective: 'print hostname' }),
    });
    assert.equal(missCli.status, 400);
    assert.equal((await missCli.json()).error, 'cli_not_installed');
    assert.equal(spawnedCalls.length, 0);

    // Fail closed: remote unreachable
    probeState.reachable = false;
    const unreach = await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 'build-box', folder: '~/repo', provider: 'claude', objective: 'print hostname' }),
    });
    assert.equal(unreach.status, 400);
    assert.equal((await unreach.json()).error, 'computer_unreachable');
    assert.equal(spawnedCalls.length, 0);

    // Fail closed: local missing folder
    const badLocalDir = await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 'local', folder: path.join(stateDir, 'nope-folder'), provider: 'claude', objective: 'hi' }),
    });
    assert.equal(badLocalDir.status, 400);
    assert.equal((await badLocalDir.json()).error, 'folder_not_found');

    // 3. Real remote worker dispatch succeeds & records computerId, computerName, folder, output, usage
    probeState.reachable = true;
    probeState.folderExists = true;
    nextWorkerBehavior = 'complete';
    const liveRes = await (await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        computerId: 'build-box',
        folder: '~/repo',
        provider: 'claude',
        model: 'claude-sonnet-5-5',
        effort: 'max',
        mode: 'READ',
        objective: 'Print the hostname and stop',
      }),
    })).json();
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.worker.computerId, 'build-box');
    assert.equal(liveRes.worker.computerName, 'Build Box');
    assert.equal(liveRes.worker.folder, '~/repo');
    assert.equal(liveRes.worker.effort, 'max');

    const doneWorker = await pollUntil(async () => {
      const s = await (await fetch(`${url}/api/state`)).json();
      const w = s.leads.find((l) => l.id === leadId)?.workers.find((x) => x.id === liveRes.worker.id);
      return w && w.status !== 'running' ? w : null;
    });
    assert.ok(doneWorker);
    assert.equal(doneWorker.status, 'done');
    assert.equal(doneWorker.output, 'buildbox-host-ok');
    assert.deepEqual(doneWorker.usage, { inputTokens: 120, outputTokens: 15, cachedTokens: 40 });
    assert.equal(spawnedCalls[0].cmd, 'ssh');
    assert.ok(spawnedCalls[0].args.includes('buildbox'));
    assert.ok(spawnedCalls[0].args[spawnedCalls[0].args.length - 1].includes("'--effort' 'max'"));

    // 4. Stopping a running remote worker runs buildRemoteStopCommand and records remoteStop=clean
    nextWorkerBehavior = 'hang';
    const hangRes = await (await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        computerId: 'build-box',
        folder: '~/repo',
        provider: 'claude',
        mode: 'READ',
        objective: 'Long running check',
      }),
    })).json();
    assert.equal(hangRes.ok, true);
    await new Promise((r) => setTimeout(r, 80));

    const stop = (workerId, reason) => fetch(`${url}/api/leads/${leadId}/workers/${workerId}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    const onDisk = workerId => JSON.parse(fs.readFileSync(harness.stateFile, 'utf8')).leads
      .find(lead => lead.id === leadId).workers.find(worker => worker.id === workerId);
    await harness.store.flush();
    assert.equal(onDisk(hangRes.worker.id).status, 'running');
    const stopping = stop(hangRes.worker.id, 'Operator stopped test worker');
    let duplicate;
    try {
      assert.ok(await pollUntil(() => stopCommands.some(command => command.remoteCmd.includes("teharness-stop '54002' '848'"))));
      const saved = onDisk(hangRes.worker.id);
      assert.equal(saved.status, 'stopped', 'stop intent must reach disk before remote cleanup');
      assert.equal(saved.receipt.stopped, true);
      assert.equal(saved.receipt.remoteStop, null);
      const duplicateReceived = new Promise(resolve => harness.server.once('request', req => {
        req.once('end', () => setImmediate(resolve));
      }));
      duplicate = stop(hangRes.worker.id, 'Second client Stop');
      await duplicateReceived;
      assert.equal(stopCommands.filter(command => command.remoteCmd.includes("teharness-stop '54002' '848'")).length, 1);
    } finally { releaseCleanup(); }
    const stopRes = await (await stopping).json();
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.worker.status, 'stopped');
    assert.equal(stopRes.remoteStop.result, 'clean');
    assert.equal(stopRes.remoteStop.pid, 54002);
    assert.equal((await duplicate).status, 200);
    assert.equal(stopCommands.filter(command => command.remoteCmd.includes("teharness-stop '54002' '848'")).length, 1);
    assert.equal(onDisk(hangRes.worker.id).receipt.remoteStop.result, 'clean');

    const another = await (await fetch(`${url}/api/leads/${leadId}/dispatch-worker`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 'local', folder: stateDir, provider: 'claude', mode: 'READ', objective: 'Storage failure test' }),
    })).json();
    assert.equal(another.ok, true);
    await harness.store.flush();
    const write = harness.store.saveSync;
    harness.store.saveSync = () => false;
    try {
      const response = await stop(another.worker.id, 'Stop despite save failure');
      assert.equal(response.status, 503);
      const failure = await response.json();
      assert.equal(failure.error, 'worker_stop_not_saved');
      assert.equal(failure.stopped, true);
      assert.equal(failure.worker.status, 'stopped');
      assert.equal(spawnedCalls.at(-1).proc.killed, true);
    } finally { harness.store.saveSync = write; }
    const retried = await stop(another.worker.id, 'Retry saving Stop');
    assert.equal(retried.status, 200);
    assert.equal((await retried.json()).remoteStop, null);
    assert.equal(onDisk(another.worker.id).error, 'Stop despite save failure');
  } finally {
    releaseCleanup();
    await harness.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Connect inventory reads only the attached workspace and keeps grants out of SSH targets', async (t) => {
  const http = await import('node:http');
  const stateDir = mkTempDir('teharness-connect-');
  const tokenFile = path.join(stateDir, 'service.token');
  fs.writeFileSync(tokenFile, 'fixture-service-token', {mode: 0o600});
  const rows = [
    {pairId: 'pair-work', name: 'Workstation', state: 'connected', folder: '/private/folder', allowWorkers: true, workAllowed: true},
    {pairId: 'pair-read', name: 'Personal', state: 'connected', folder: '/private/folder', allowWorkers: false, workAllowed: true},
    {pairId: 'pair-paused', name: 'Paused', state: 'paused', folder: '/private/folder', allowWorkers: true, workAllowed: true},
    {pairId: 'pair-off', name: 'Off', state: 'offline', folder: '/private/folder', allowWorkers: true, workAllowed: true},
    {pairId: 'pair-nofolder', name: 'No folder', state: 'connected', folder: null, allowWorkers: true, workAllowed: true},
    {pairId: 'pair-deny', name: 'Declined', state: 'connected', folder: '/private/folder', allowWorkers: true, workAllowed: false},
  ];
  let authorized = true, calls = 0;
  const bodies = [];
  const broker = http.createServer(async (req, res) => {
    calls++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reqBody = JSON.parse(Buffer.concat(chunks));
    bodies.push([req.method, req.url, req.headers.authorization, reqBody]);
    const valid = authorized && req.method === 'POST' && req.url === '/v1/device/call' &&
      req.headers.authorization === 'Bearer fixture-service-token' && reqBody.spaceId === 'test-workspace' && reqBody.op === 'status';
    res.writeHead(valid ? 200 : 403, {'content-type':'application/json'});
    res.end(JSON.stringify(valid ? {ok:true,value:{computers:rows}} : {error:'private-upstream-body'}));
  });
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => broker.close(resolve)));
  const config = {brokerUrl: 'http://127.0.0.1:' + broker.address().port, tokenFile, workspaceId:'test-workspace',localName:'This machine'};
  const app = createHarnessServer({host:'127.0.0.1',port:0,stateDir,connectConfig:config});
  const {url} = await app.listen();
  t.after(() => app.close());
  const read = () => fetch(url + '/api/connected-computers');
  let response = await read();
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.enrollmentUrl, 'https://toolsenabled.ai/connect/');
  assert.deepEqual(data.devices.map(r => r.workAllowed), [true,true,false,false,false,false,false]);
  assert.deepEqual(data.devices[1], {id:'pair-work', name:'Workstation', status:'connected', transport:'ToolsEnabled Connect', workAllowed:true});
  assert.doesNotMatch(JSON.stringify(data), /private\/folder|service-token/);
  assert.deepEqual(bodies[0], ['POST','/v1/device/call','Bearer fixture-service-token',{op:'status',spaceId:'test-workspace'}]);
  const ssh = await (await fetch(url + '/api/computers')).json();
  assert.deepEqual(ssh.computers.map(r => r.id), ['local']);
  for (const [suffix, init, expected] of [
    ['?spaceId=another',{},400],['?hostname=test',{},400],['',{method:'POST'},405],
    ['',{headers:{origin:'https://elsewhere.example'}},403],['',{headers:{'sec-fetch-site':'cross-site'}},403],
  ]) {
    assert.equal((await fetch(url + '/api/connected-computers' + suffix,init)).status, expected);
  }
  assert.equal(calls, 1);
  const {workspace} = await request(url, '/api/workspaces', {name:'Second workspace'}, 200, 'POST', stateDir);
  assert.notEqual(workspace.id, config.workspaceId);
  const devices = await fetch(url + '/api/connected-computers?workspaceId=' + workspace.id);
  assert.equal(devices.status, 200);
  assert.ok((await devices.json()).devices.some(device => device.id === 'pair-read'));
  const attached = await request(url, '/api/workspaces/' + workspace.id, {
    computers: [{computerId: 'local'}, {computerId: 'pair-work'}, {computerId: 'pair-read'}],
  }, 200, 'PATCH', stateDir);
  assert.deepEqual(attached.workspace.allowedWorkerComputers, ['local', 'pair-work']);
  assert.deepEqual(attached.workspace.computers.at(-1), {computerId:'pair-read', allowWorkers:false});
  assert.ok(bodies.every(([, , , body]) => body.spaceId === config.workspaceId));
  rows.shift();
  assert.equal((await (await read()).json()).devices.some(r => r.id === 'pair-work'), false);
  authorized = false;
  response = await read();
  assert.equal(response.status, 503);
  const revoked = await response.json();
  assert.deepEqual(revoked.devices.map(r => r.id), ['local']);
  assert.doesNotMatch(JSON.stringify(revoked), /private-upstream-body|fixture-service-token/);
});

test('named workspace pair grants use operator broker scopes and survive an unavailable inventory', async t => {
  const http = await import('node:http');
  const stateDir = mkTempDir('teharness-workspace-connect-');
  const tokenFile = path.join(stateDir, 'service.token');
  fs.writeFileSync(tokenFile, 'workspace-fixture-token', {mode: 0o600});
  const device = pairId => ({
    pairId, name: pairId, state: 'connected', folder: '/broker-only',
    allowWorkers: true, workAllowed: true,
  });
  const scopes = [];
  let outage = false;
  const broker = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    scopes.push(body.spaceId);
    const rows = body.spaceId === 'owner-scope' ? [device('pair-owner')]
      : body.spaceId === 'team-scope' ? [device('pair-team'), { ...device('pair-read'), workAllowed: false }] : null;
    const ok = rows && !outage && req.headers.authorization === 'Bearer workspace-fixture-token'
      && req.url === '/v1/device/call' && body.op === 'status';
    res.writeHead(ok ? 200 : 503, {'content-type':'application/json'});
    res.end(JSON.stringify(ok ? {ok:true,value:{computers:rows}} : {error:'unavailable'}));
  });
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  const config = {host:'127.0.0.1', port:0, stateDir, execMode:'preview', connectConfig:{
    brokerUrl:'http://127.0.0.1:' + broker.address().port, tokenFile,
    workspaceId:'owner-scope', workspaceIds:['team-scope'],
  }};
  let hub;
  t.after(async () => {
    await hub?.close();
    await new Promise(resolve => broker.close(resolve));
    fs.rmSync(stateDir, {recursive:true, force:true});
  });
  hub = createHarnessServer(config);
  let {url} = await hub.listen();
  const workspacePath = id => '/api/workspaces/' + id;
  const pair = (computerId, allowWorkers = true) => ({computerId, allowWorkers});
  const {workspace: notes} = await request(url, '/api/workspaces', {
    name:'Notes', computers:[pair('local'), pair('pair-owner')],
  }, 200, 'POST', stateDir);
  assert.deepEqual(notes.allowedWorkerComputers, ['local','pair-owner']);
  const {workspace: team} = await request(url, '/api/workspaces', {
    id:'team-scope', name:'Team', computers:[pair('local'), pair('pair-team'), pair('pair-read')],
  }, 200, 'POST', stateDir);
  assert.deepEqual(team.allowedWorkerComputers, ['local','pair-team']);
  assert.deepEqual(team.computers.at(-1), pair('pair-read', false));
  const wrongPair = await request(url, workspacePath(team.id), {
    computers:[...team.computers, pair('pair-owner')],
  }, 404, 'PATCH', stateDir);
  assert.equal(wrongPair.error, 'computer_not_found');
  const beforeUnknown = scopes.length;
  assert.equal((await fetch(url + '/api/connected-computers?workspaceId=other-scope')).status, 404);
  assert.equal(scopes.length, beforeUnknown);
  const inventory = await fetch(url + '/api/connected-computers?workspaceId=' + team.id).then(r => r.json());
  assert.deepEqual(inventory.devices.map(row => row.id), ['local','pair-team','pair-read']);
  assert.doesNotMatch(JSON.stringify(inventory), /broker-only|workspace-fixture-token/);

  outage = true;
  const beforeRename = scopes.length;
  const {workspace: renamed} = await request(url, workspacePath(team.id), {name:'Team review'}, 200, 'PATCH', stateDir);
  assert.deepEqual(renamed.computers, team.computers);
  assert.equal(scopes.length, beforeRename);
  assert.equal((await request(url, workspacePath(team.id), {
    computers:[...renamed.computers, pair('pair-new')],
  }, 503, 'PATCH', stateDir)).error, 'computer_not_found');
  const {workspace: revoked} = await request(url, workspacePath(team.id), {
    computers:renamed.computers.map(row => row.computerId === 'pair-team' ? pair(row.computerId, false) : row),
  }, 200, 'PATCH', stateDir);
  assert.deepEqual(revoked.allowedWorkerComputers, ['local']);
  const {workspace: attemptedRegrant} = await request(url, workspacePath(team.id), {computers:team.computers}, 200, 'PATCH', stateDir);
  assert.deepEqual(attemptedRegrant.computers, revoked.computers);
  await hub.close();
  hub = createHarnessServer(config);
  ({url} = await hub.listen());
  const {workspaces} = await fetch(url + '/api/workspaces').then(r => r.json());
  assert.deepEqual(workspaces.find(row => row.id === team.id), revoked);
  assert.deepEqual(workspaces.find(row => row.id === notes.id), notes);
  // Background resource probes must also forward the configured workspaceId as spaceId (never undefined).
  const { probeConnectedComputerResources } = await import('../server/lib/connected-computers.mjs');
  await probeConnectedComputerResources(config.connectConfig);
  assert.deepEqual(new Set(scopes), new Set(['owner-scope','team-scope']));
  const ssh = await fetch(url + '/api/computers').then(r => r.json());
  assert.deepEqual(ssh.computers.map(row => row.id), ['local']);
});

test('Computer inventory is private and an unconfigured installation has an enrollment link', async () => {
  const {getConnectedComputers, allowsDeviceInventory} = await import('../server/lib/connected-computers.mjs');
  const fresh = await getConnectedComputers({localOnly: true});
  assert.equal(fresh.body.configured, false);
  assert.deepEqual(fresh.body.devices.map(r => r.id), ['local']);
  assert.equal(fresh.body.enrollmentUrl, 'https://toolsenabled.ai/connect/');
  assert.equal(fresh.body.managementUrl, 'https://toolsenabled.ai/connect/#connected-computers');
  assert.equal((await getConnectedComputers({brokerUrl:'https://example.org'})).status, 503);
  assert.equal(allowsDeviceInventory({socket:{remoteAddress:'192.0.2.4'},headers:{host:'localhost'}}),false);
  assert.equal(allowsDeviceInventory({socket:{remoteAddress:'::1'},headers:{host:'untrusted.example'}}),false);
});

test('An installed Connect grant is used only for its own status at its verified public origin', async () => {
  const {readLocalPairing} = await import('../server/lib/connected-computers.mjs');
  const stateDir = mkTempDir('teharness-self-');
  const token = 'dt_' + 'A'.repeat(43);
  let calls = 0, httpStatus = 200;
  let result = {active: true, connected: true, paused: false, folder:'/private', account:'private'};
  const fetchImpl = async (url, init) => {
    calls++;
    assert.equal(url, 'https://toolsenabled.ai/api/connect/device/status');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Device ' + token);
    return new Response(JSON.stringify(result), {status: httpStatus});
  };
  const read = () => readLocalPairing({stateDir,fetchImpl,configuredOrigin:null});
  const save = (origin, deviceToken = token) => fs.writeFileSync(path.join(stateDir,'device.json'), JSON.stringify({origin,deviceToken}));
  assert.deepEqual(await read(), {status:'unpaired'});
  save('https://private.example'); assert.deepEqual(await read(), {status:'other-origin'});
  save('https://toolsenabled.ai.example'); assert.deepEqual(await read(), {status:'other-origin'});
  save(undefined); assert.deepEqual(await read(), {status:'other-origin'});
  save('https://toolsenabled.ai','incorrect'); assert.deepEqual(await read(), {status:'unavailable'});
  assert.equal(calls, 0);
  save('https://toolsenabled.ai');
  assert.deepEqual(await readLocalPairing({stateDir,fetchImpl,configuredOrigin:'http://127.0.0.1:9999'}), {status:'other-origin'});
  assert.equal(calls, 0);
  assert.deepEqual(await read(), {status:'connected'});
  result.paused = true; assert.deepEqual(await read(), {status:'paused'});
  result.connected = false; assert.deepEqual(await read(), {status:'offline'});
  result = {connected:true}; assert.deepEqual(await read(), {status:'unavailable'});
  httpStatus = 401; assert.deepEqual(await read(), {status:'revoked'});
  httpStatus = 503; assert.deepEqual(await read(), {status:'unavailable'});
  assert.equal(calls, 6);
});

test('named workspaces share no implicit placement permission through paths or primary computers', async t => {
  const stateDir = mkTempDir('teharness-workspace-members-');
  const hub = createHarnessServer({stateDir, port: 0, execMode: 'preview', readResources: healthyResources, connectConfig: {}});
  const {url} = await hub.listen();
  t.after(async () => { await hub.close(); fs.rmSync(stateDir, {recursive: true, force: true}); });
  const list = () => fetch(url + '/api/workspaces').then(r => r.json());
  const initial = await list();
  for (const workspace of ['/project/one', '/project/two']) {
    const {lead} = await request(url, '/api/leads', {provider: 'claude', workspace}, 201);
    assert.equal(lead.workspaceId, initial.defaultWorkspaceId);
    assert.equal(lead.workspace, workspace);
  }
  assert.equal((await list()).workspaces.length, initial.workspaces.length);
  const make = async (name, computers) => (await request(url, '/api/workspaces', {name, computers}, 200, 'POST', stateDir)).workspace;
  const empty = await make('Archive', []);
  const team = await make('Team', [{computerId: 'local'}]);
  const inventory = await fetch(url + '/api/connected-computers?workspaceId=' + team.id).then(r => r.json());
  assert.deepEqual(inventory.devices.map(row => row.id), ['local']);
  assert.equal(inventory.localPairing, undefined);
  assert.notEqual(empty.id, team.id);
  assert.deepEqual(empty.computers, []);
  assert.equal(empty.computerId, null);
  await request(url, '/api/leads', {workspaceId: empty.id}, 403);
  const {lead} = await request(url, '/api/leads', {workspaceId: team.id, provider:'claude'}, 201);
  const leadPath = '/api/leads/' + lead.id;
  await request(url, leadPath, {workspaceId: empty.id}, 403, 'PATCH');
  await request(url, '/api/workspaces/' + team.id, {allowedWorkerComputers: []}, 200, 'PATCH', stateDir);
  const {workspace} = await request(url, '/api/workspaces/' + team.id, {name:'Review', computers:[{computerId:'local'}]}, 200, 'PATCH', stateDir);
  assert.deepEqual(workspace.computers, [{computerId:'local',allowWorkers:false}]);
  assert.deepEqual(workspace.allowedWorkerComputers, []);
  await request(url, '/api/leads', {workspaceId: team.id, computerId:'local'}, 403);
  await request(url, leadPath + '/message', {text:'check'}, 403);
  await request(url, leadPath + '/fork', {}, 403);
  await request(url, '/api/broadcast', {leadIds:[lead.id], text:'check'}, 403);
  const denied = await request(url, leadPath + '/dispatch-worker', {provider:'claude', objective:'check', computerId:'local'}, 400);
  assert.equal(denied.error, 'worker_computer_not_allowed');
});

test('legacy automatic folder rows merge once and retain cwd, thread and narrow custom grants', async () => {
  const {migrateWorkspaces} = await import('../server/lib/workspaces.mjs');
  const rows = [
    {id:'ws-api',name:'api',path:'/first/api',computerId:'local',allowedWorkerComputers:[]},
    {id:'ws-api-abcd',name:'api',path:'/second/api',computerId:'local',allowedWorkerComputers:[]},
    {id:'team',name:'Custom',path:'/first/api',computerId:'local',allowedWorkerComputers:['build-box']},
  ];
  const leads = rows.map(ws => ({workspaceId:ws.id,workspace:ws.path,cliSession:ws.id,messages:[{text:ws.path}],
    queue:[{route:{workspace:ws.path}}], workers:[{restartDispatch:{workspaceId:'other'}}]}));
  const state = {workspaces:rows,leads};
  migrateWorkspaces(state, {});
  assert.deepEqual(state.workspaces.map(ws => ws.id), [state.defaultWorkspaceId,'team']);
  assert.deepEqual(state.workspaces[1].computers, [{computerId:'local',allowWorkers:false},{computerId:'build-box',allowWorkers:true}]);
  for (const [i, lead] of leads.entries()) {
    assert.equal(lead.workspaceId, i === 2 ? 'team' : state.defaultWorkspaceId);
    assert.equal(lead.queue[0].route.workspaceId, lead.workspaceId);
    assert.equal(lead.workspace, rows[i].path);
    assert.deepEqual(lead.messages, [{text:rows[i].path}]);
    assert.equal(lead.cliSession, rows[i].id);
    assert.equal(lead.workers[0].restartDispatch.workspaceId, 'other');
  }
  const copy = structuredClone(state);
  migrateWorkspaces(copy, {});
  assert.deepEqual(copy, state);
});

test('slow computer status flushes yield, preserve edits and reject superseded probes', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-write-'));
  const store = createComputersStore({ stateDir, runImpl: async () => ({ error: new Error('offline') }) });
  for (const name of ['First', 'Second']) assert.equal(store.upsert({ name, sshTarget: name.toLowerCase() }).ok, true);
  const open = fs.promises.open;
  let edit, flushes = 0;
  const sync = fs.fsyncSync;
  let syncWrites = 0;
  t.mock.method(fs, 'fsyncSync', fd => { syncWrites++; return sync(fd); });
  t.mock.method(fs.promises, 'open', async (...args) => {
    const file = await open(...args);
    const flush = file.sync.bind(file);
    file.sync = async () => {
      flushes++;
      const action = edit;
      edit = null;
      action?.();
      await flush();
    };
    return file;
  });
  assert.equal((await store.probe('first')).ok, true);
  assert.equal(syncWrites, 0);
  assert.equal(flushes, 1);
  edit = () => store.setAllowWorkers('second', false);
  const results = await Promise.all(['first', 'second'].map(id => store.probe(id)));
  assert.ok(results.every(row => row.ok));
  const check = () => createComputersStore({ stateDir });
  assert.equal(check().get('second').allowWorkers, false);
  assert.ok(check().get('second').probe.at);
  edit = () => store.upsert({ id: 'first', name: 'New', sshTarget: 'another-target' });
  assert.equal((await store.probe('first')).error, 'computer_probe_superseded');
  assert.equal(check().get('first').sshTarget, 'another-target');
  assert.equal(check().get('first').probe, null);
  edit = () => { throw Object.assign(new Error('test'), { code: 'EIO' }); };
  const failed = await store.probe('second');
  assert.equal(failed.status, 503);
  assert.equal(failed.error, 'EIO');
  assert.equal(store.isProbing('second'), false);
  assert.ok((await store.probe('second')).ok);
  assert.equal(fs.readdirSync(stateDir).some(name => name.includes('.tmp.')), false);
});
