#!/usr/bin/env node
/**
 * test_workspaces_and_audit.mjs — Round 18 verification tests for:
 *   1. Unified Workspaces CRUD (`GET/POST /api/workspaces`, `PATCH /api/workspaces/:id`) & lead linking
 *   2. Multi-computer worker placement fail-closed guard (`allowedWorkerComputers`, `computer_not_found`,
 *      `computer_unreachable`), Preview mode honesty, and `POST /api/leads/:id/workers/:workerId/stop`
 *   3. Per-message provider/model snapshot preserved across mid-conversation switches
 *   4. `GET/POST /api/settings` (`resetDemo` ordering, `execMode`, `turnTimeoutSec`, `actPermission`,
 *      symmetric local-only routing turning off `teciApiEnabled`)
 *   5. Unpinning last side chat keeps `sideLeadIds = []` with `sideChatsExplicit = true` across reload
 *   6. Honest `POST /api/leads/:id/pr` staging (zero invented PR numbers)
 *   7. Anonymous `POST /api/feedback` (`0600` local `state/feedback.jsonl`, zero email required)
 *   8. Non-mutating health probes & `400 byo_local_url_required` on empty BYO Local URL
 *   9. `Manage for Me` (`allowAutoRoute`) subscription fallback, `agents` cap up to 256, and CLI+API token tracking
 */
import { healthyResources } from './fixture-resources.mjs';
import { readHarnessState } from './fixture-state-path.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { readOperatorToken, ensureWorkspaceAdminToken, WORKSPACE_ADMIN_TOKEN_HEADER } from '../server/lib/operator-auth.mjs';

// Hub close() can leave a debounced state save that recreates files while
// cleanup runs; retry ENOTEMPTY/EBUSY/EPERM instead of failing the test.
function rmTempDir(dir) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      return;
    } catch (error) {
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}


function makeTempDir(prefix = 'teharness-r18-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function startLoopbackMock(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

async function waitForLeadReady(baseUrl, leadId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await (await fetch(`${baseUrl}/api/state`)).json();
    const lead = snap.leads.find((l) => l.id === leadId);
    if (lead && lead.status === 'ready') return { snap, lead };
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for lead ${leadId}`);
}

async function workspaceRequest(url, route, body, status = 200, method = 'POST', headers = {}) {
  const response = await fetch(url + route, body === undefined ? undefined : {
    method, headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

test('Named workspaces share folders without sharing computer grants and persist across restart', async t => {
  const stateDir = makeTempDir('teharness-named-ws-');
  const options = {port: 0, stateDir, execMode: 'preview', connectConfig: {}, apiUrl: 'https://toolsenabled.ai/api/v1/teci'};
  let instance;
  t.after(async () => {
    await instance?.close();
    rmTempDir(stateDir);
  });
  instance = createHarnessServer(options);
  let {url} = await instance.listen();
  // Workspace mutations are owner-only: present the operator token plus the
  // independent workspace-admin credential.
  const authHeaders = {
    authorization: `Bearer ${readOperatorToken(stateDir)}`,
    [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(stateDir),
  };
  const call = (route, body, status = 200, method = 'POST') => workspaceRequest(url, route, body, status, method, authHeaders);
  const initial = await call('/api/workspaces');
  assert.equal(initial.workspaces.length, 1);
  assert.equal(initial.workspaces[0].name, 'Personal');
  assert.equal(initial.workspaces[0].id, initial.defaultWorkspaceId);
  const seed = await call('/api/state');
  assert.deepEqual(seed.workspaces, initial.workspaces);
  assert.ok(seed.leads.every(lead => lead.workspaceId === initial.defaultWorkspaceId));

  const bad = await call('/api/workspaces', {name: 'Ghost', computerId: 'no-such-box'}, 404);
  assert.equal(bad.error, 'computer_not_found');
  const {computer: build} = await call('/api/computers', {action: 'upsert', name: 'Build Box', sshTarget: 'buildbox'});
  const {computer: review} = await call('/api/computers', {action: 'upsert', name: 'Review Box', sshTarget: 'reviewbox'});
  const folder = '~/projects/backend';
  const {workspace: buildSpace} = await call('/api/workspaces', {
    name: 'Backend Build', path: folder, defaultProvider: 'claude', defaultModel: 'claude-opus-5-5',
    computers: [
      {computerId: 'local', allowWorkers: true},
      {computerId: build.id, allowWorkers: true},
      {computerId: review.id, allowWorkers: false},
    ],
  });
  const {workspace: reviewSpace} = await call('/api/workspaces', {
    name: 'Backend Review', path: folder,
    computers: [{computerId: 'local'}, {computerId: review.id, allowWorkers: true}],
  });
  assert.notEqual(buildSpace.id, reviewSpace.id);
  assert.deepEqual(buildSpace.allowedWorkerComputers, ['local', build.id]);
  assert.deepEqual(reviewSpace.allowedWorkerComputers, ['local', review.id]);
  const buildPath = '/api/workspaces/' + buildSpace.id;
  const {workspace: edited} = await call(buildPath, {
    name: 'Backend Core', defaultModel: 'claude-sonnet-5-5',
  }, 200, 'PATCH');
  assert.equal(edited.name, 'Backend Core');
  assert.equal(edited.defaultModel, 'claude-sonnet-5-5');
  assert.deepEqual(edited.computers, buildSpace.computers);

  const {lead} = await call('/api/leads', {name: 'Backend Lead', workspaceId: edited.id, provider: 'claude', agents: 256}, 201);
  assert.equal(lead.workspaceId, edited.id);
  assert.equal(lead.workspace, folder);
  // Global TECI n is 0n while TECI API is OFF, and accepts up to 256n globally once TECI API is enabled.
  assert.equal(lead.agents, 0);
  const setCap = await call('/api/settings', {teciNodes: 256});
  assert.equal(setCap.state.teciNodesSaved, 256);
  assert.equal(setCap.state.teciNodes, 0);
  await call('/api/telogins', {action: 'set_teci_api', enabled: true});
  const withoutKeyCap = await call('/api/leads/' + lead.id);
  assert.equal(withoutKeyCap.lead.agents, 0);
  await call('/api/telogins', {action: 'set_api_key', teciApiKey: ['teci', 'acct', 'ws256captest01'].join('_')});
  const afterCap = await call('/api/leads/' + lead.id);
  assert.equal(afterCap.lead.agents, 256);
  assert.equal((await call('/api/leads', {
    workspaceId: edited.id, computerId: review.id, provider: 'claude',
  }, 403)).error, 'lead_computer_not_allowed');
  assert.equal((await call('/api/leads/' + lead.id + '/dispatch-worker', {
    objective: 'Review the change', computerId: review.id,
  }, 400)).error, 'worker_computer_not_allowed');
  assert.equal((await call('/api/workspaces')).workspaces.length, 3);

  await call('/api/workspaces', {action: 'remove', id: reviewSpace.id});
  await instance.close();
  instance = createHarnessServer(options);
  ({url} = await instance.listen());
  const restarted = await call('/api/workspaces');
  assert.deepEqual(restarted.workspaces, [initial.workspaces[0], edited]);
  const savedLead = await call('/api/leads/' + lead.id);
  assert.equal(savedLead.lead.workspaceId, edited.id);
  assert.equal(savedLead.lead.workspace, folder);
});

test('workspace migration saves the legacy catalog, lead identities and custom grants through restart and reset', async t => {
  const stateDir = makeTempDir('teharness-legacy-ws-');
  const options = {port: 0, stateDir, execMode: 'live-cli', connectConfig: {}};
  let instance;
  t.after(async () => {
    await instance?.close();
    rmTempDir(stateDir);
  });
  instance = createHarnessServer(options);
  let {url} = await instance.listen();
  const {lead} = await workspaceRequest(url, '/api/leads', {name: 'Retained lead', provider: 'claude'}, 201);
  const {computer: build} = await workspaceRequest(url, '/api/computers', {action: 'upsert', name: 'Build Box', sshTarget: 'buildbox'});
  await instance.close();
  const filename = instance.stateFile;
  const saved = () => readHarnessState(path.dirname(filename));
  const legacy = saved();
  delete legacy.defaultWorkspaceId;
  legacy.workspaces = [
    {id: 'ws-api', name: 'api', path: '/first/api', computerId: 'local', allowedWorkerComputers: []},
    {id: 'ws-api-abcd', name: 'api', path: '/second/api', computerId: 'local', allowedWorkerComputers: []},
    {id: 'team', name: 'Custom team', path: '/first/api', computerId: 'local', allowedWorkerComputers: [build.id]},
  ];
  legacy.leads = legacy.workspaces.map((row, index) => ({
    ...structuredClone(legacy.leads[0]),
    id: index === 0 ? lead.id : 'legacy-lead-' + index,
    workspace: row.path,
    workspaceId: row.id,
    cliSession: {threadId: 'prior-thread-' + index},
    messages: [{id: 'prior-message-' + index, role: 'user', text: 'Retain this message', at: '2026-12-02T15:00:00Z'}],
    workers: [{
      id: 'prior-worker-' + index, status: 'done', computerId: 'local', folder: row.path,
      parentRoute: {workspaceId: row.id, workspace: row.path},
    }],
  }));
  legacy.leads[2].workers.push({
    id: 'legacy-parked-worker', status: 'waiting-for-subscription', computerId: 'local',
    folder: legacy.leads[2].workspace, subscriptionWait: {retryAt: '2099-01-01T00:00:00Z'},
  });
  const archived = {
    workspaces: structuredClone(legacy.workspaces),
    leadWorkspaces: Object.fromEntries(legacy.leads.map(row => [row.id, row.workspaceId])),
  };
  fs.writeFileSync(filename, JSON.stringify(legacy));

  instance = createHarnessServer(options);
  ({url} = await instance.listen());
  const state = await workspaceRequest(url, '/api/state');
  assert.deepEqual(state.workspaces.map(row => row.id), [state.defaultWorkspaceId, 'team']);
  const [, team] = state.workspaces;
  assert.deepEqual(team.computers, [
    {computerId: 'local', allowWorkers: false}, {computerId: build.id, allowWorkers: true},
  ]);
  const migrated = saved();
  assert.deepEqual(migrated.legacyWorkspaceCatalog, archived);
  for (const [index, original] of legacy.leads.entries()) {
    const expectedId = index < 2 ? state.defaultWorkspaceId : team.id;
    const row = migrated.leads.find(item => item.id === original.id);
    assert.equal(row.workspaceId, expectedId);
    assert.equal(row.workspace, original.workspace);
    assert.deepEqual(row.cliSession, original.cliSession);
    assert.equal(row.messages[0].id, original.messages[0].id);
    assert.equal(row.messages[0].text, original.messages[0].text);
    assert.equal(row.workers[0].id, original.workers[0].id);
    assert.equal(row.workers[0].folder, original.workers[0].folder);
    assert.equal(row.workers[0].parentRoute.workspaceId, expectedId);
  }
  const parked = migrated.leads[2].workers.find(row => row.id === 'legacy-parked-worker');
  assert.equal(parked.parentRoute.workspaceId, 'team');
  assert.deepEqual(parked.subscriptionWait, legacy.leads[2].workers[1].subscriptionWait);
  await instance.close();

  instance = createHarnessServer(options);
  ({url} = await instance.listen());
  assert.deepEqual((await workspaceRequest(url, '/api/workspaces')).workspaces, state.workspaces);
  assert.deepEqual(saved().legacyWorkspaceCatalog, archived);
  assert.equal((await workspaceRequest(url, '/api/leads/' + legacy.leads[2].id + '/message', {
    text: 'No local grant on this workspace',
  }, 403)).error, 'lead_computer_not_allowed');
  await workspaceRequest(url, '/api/settings', {resetDemo: true, execMode: 'preview'});
  const reset = saved();
  assert.deepEqual(reset.workspaces, state.workspaces);
  assert.deepEqual(reset.legacyWorkspaceCatalog, archived);
  assert.ok(reset.leads.length > 0);
  assert.ok(reset.leads.every(row => row.workspaceId === state.defaultWorkspaceId));
});

test('a workspace edit cannot restore a grant removed during repository inspection', {timeout: 5000}, async t => {
  const stateDir = makeTempDir('teharness-workspace-removal-');
  let startInspection, finishInspection;
  const inspected = new Promise(resolve => { startInspection = resolve; });
  const gitResult = new Promise(resolve => { finishInspection = resolve; });
  const hub = createHarnessServer({
    port: 0, stateDir, execMode: 'live-cli', connectConfig: {},
    getGitDiffs: () => {
      startInspection();
      return gitResult;
    },
  });
  t.after(async () => {
    finishInspection(null);
    await hub.close();
    rmTempDir(stateDir);
  });
  const {url} = await hub.listen();
  const authHeaders = {
    authorization: `Bearer ${readOperatorToken(stateDir)}`,
    [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(stateDir),
  };
  const call = (route, body, status = 200, method = 'POST') => workspaceRequest(url, route, body, status, method, authHeaders);
  const registration = {action: 'upsert', name: 'Build Box', sshTarget: 'buildbox'};
  const {computer} = await call('/api/computers', registration);
  const {workspace} = await call('/api/workspaces', {
    name: 'Build', computers: [{computerId: 'local'}, {computerId: computer.id}],
  });
  const route = '/api/workspaces/' + workspace.id;
  const edit = fetch(url + route, {
    method: 'PATCH', headers: {'content-type': 'application/json', ...authHeaders}, body: JSON.stringify({path: stateDir}),
  });
  await inspected;
  await call('/api/computers', {action: 'remove', id: computer.id});
  const {computer: restored} = await call('/api/computers', registration);
  assert.equal(restored.id, computer.id);
  finishInspection(null);
  const response = await edit;
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'workspace_changed');
  const {workspace: retried} = await call(route, {path: stateDir}, 200, 'PATCH');
  assert.deepEqual(retried.allowedWorkerComputers, ['local']);
  assert.deepEqual(retried.computers, [{computerId: 'local', allowWorkers: true}]);
});

test('a worker waiting for a subscription stays bound to its original workspace', async t => {
  const stateDir = makeTempDir('teharness-workspace-wait-');
  const waitingFolder = fs.mkdtempSync(path.join(stateDir, 'waiting-worker-'));
  const controlFolder = fs.mkdtempSync(path.join(stateDir, 'control-worker-'));
  const spawned = [];
  const hub = createHarnessServer({
    port: 0, stateDir, execMode: 'live-cli', connectConfig: {}, subscriptionResumeIntervalMs: 25,
    readResources: healthyResources,
    detectCliOnPath: bin => ({bin, installed: bin === 'codex'}),
    spawnImpl: (bin, args, {cwd}) => {
      if (cwd === waitingFolder || cwd === controlFolder) spawned.push(cwd);
      throw new Error('Fixture stops at native launch');
    },
  });
  t.after(async () => {
    await hub.close();
    rmTempDir(stateDir);
  });
  const {url} = await hub.listen();
  const authHeaders = {
    authorization: `Bearer ${readOperatorToken(stateDir)}`,
    [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(stateDir),
  };
  const call = (route, body, status = 200, method = 'POST') => workspaceRequest(url, route, body, status, method, authHeaders);
  const {defaultWorkspaceId} = await call('/api/workspaces');
  const {workspace: other} = await call('/api/workspaces', {name: 'Other workspace'});
  const profile = fs.mkdtempSync(path.join(stateDir, 'codex-'));
  const updateAccount = catalog => call('/api/telogins', {
    action: 'update', id: 'acc-codex-local', enabled: true, profileDir: profile, catalog,
  });
  await updateAccount({status: 'limited', resetAt: new Date(Date.now() + 60_000).toISOString()});
  const {lead} = await call('/api/leads', {provider: 'codex', workspace: stateDir}, 201);
  const leadPath = '/api/leads/' + lead.id;
  const {worker} = await call(leadPath + '/workers', {provider: 'codex', folder: waitingFolder, objective: 'Wait in the original workspace'}, 202);
  assert.ok(worker.subscriptionWait);
  const {lead: control} = await call('/api/leads', {provider: 'codex', workspace: stateDir}, 201);
  await call('/api/leads/' + control.id + '/workers', {provider: 'codex', folder: controlFolder, objective: 'Resume without moving'}, 202);
  const waitForLaunches = async count => {
    const deadline = Date.now() + 5000;
    while (spawned.length < count && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(spawned.length, count);
  };
  await call(leadPath, {workspaceId: other.id}, 200, 'PATCH');
  await updateAccount(null);
  await waitForLaunches(1);
  assert.deepEqual(spawned, [controlFolder]);
  const waiting = (await call('/api/state')).leads.find(row => row.id === lead.id)
    .workers.find(row => row.id === worker.id);
  assert.ok(waiting.subscriptionWait, JSON.stringify(waiting));
  await call(leadPath, {workspaceId: defaultWorkspaceId}, 200, 'PATCH');
  await waitForLaunches(2);
  assert.deepEqual(spawned, [controlFolder, waitingFolder]);
});

test('Worker placement fail-closed guards (allowedWorkerComputers, unreachable, not_found), preview honesty, and worker stop', async () => {
  const stateDir = makeTempDir('teharness-r18-workers-');
  const mockRunImpl = (_cmd, args) => {
    const target = args.find((a) => a === 'buildbox' || a === 'sleepbox') || '';
    if (target === 'sleepbox') {
      return Promise.resolve({ outcome: RUN_OUTCOME.NONZERO, exitCode: 255, stdout: '', stderr: 'ssh: connect to host sleepbox: Connection refused' });
    }
    return Promise.resolve({
      outcome: RUN_OUTCOME.SUCCESS,
      exitCode: 0,
      stdout: `${PROBE_SENTINEL}\nhome=/srv/buildbox\ncli=claude\ncli=codex\ncli=agy\nfolder=yes\nend=${PROBE_SENTINEL}\n`,
      stderr: '',
    });
  };
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview', runImpl: mockRunImpl });
  try {
    const { url } = await instance.listen();
    const authHeaders = {
      authorization: `Bearer ${readOperatorToken(stateDir)}`,
      [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(stateDir),
    };

    // Register two remote computer entries via real computersStore with mocked SSH probe
    const okBoxRes = await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upsert', name: 'Build Box', sshTarget: 'buildbox', probe: true }),
    });
    assert.equal(okBoxRes.status, 200);
    const okBoxJson = await okBoxRes.json();
    const buildBoxId = okBoxJson.computer.id;
    assert.equal(okBoxJson.probe.reachable, true);

    const downBoxRes = await fetch(`${url}/api/computers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upsert', name: 'Sleep Box', sshTarget: 'sleepbox', probe: true }),
    });
    assert.equal(downBoxRes.status, 200);
    const downBoxJson = await downBoxRes.json();
    const sleepBoxId = downBoxJson.computer.id;
    assert.equal(downBoxJson.probe.reachable, false);

    const st = await (await fetch(`${url}/api/state`)).json();
    const leadApi = st.leads.find((l) => l.id === 'lead-api');
    assert.ok(leadApi.workspaceId);

    // Restrict workspace allowedWorkerComputers to ['local'] explicitly to test fail-closed guard
    const restrictRes = await fetch(`${url}/api/workspaces/${leadApi.workspaceId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ allowedWorkerComputers: ['local'] }),
    });
    assert.equal(restrictRes.status, 200);

    // 1. Unknown computer -> 404 computer_not_found
    const r404 = await fetch(`${url}/api/leads/lead-api/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objective: 'Check tests', computerId: 'ghost-box' }),
    });
    assert.equal(r404.status, 404);
    assert.equal((await r404.json()).error, 'computer_not_found');

    // 2. Unauthorized computer (workspace only allows ['local']) -> 400 worker_computer_not_allowed
    const rDenied = await fetch(`${url}/api/leads/lead-api/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objective: 'Run on buildbox', computerId: buildBoxId }),
    });
    assert.equal(rDenied.status, 400);
    const deniedJson = await rDenied.json();
    assert.equal(deniedJson.ok, false);
    assert.equal(deniedJson.error, 'worker_computer_not_allowed');
    assert.ok(deniedJson.message.includes('local'));

    // 3. Expand workspace allowedWorkerComputers to include buildBoxId & sleepBoxId
    const wsPatch = await fetch(`${url}/api/workspaces/${leadApi.workspaceId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ allowedWorkerComputers: ['local', buildBoxId, sleepBoxId] }),
    });
    assert.equal(wsPatch.status, 200);

    // 4. Unreachable computer -> 400 computer_unreachable
    const rDown = await fetch(`${url}/api/leads/lead-api/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objective: 'Run on offline box', computerId: sleepBoxId }),
    });
    assert.equal(rDown.status, 400);
    assert.equal((await rDown.json()).error, 'computer_unreachable');

    // 5. Authorized reachable computer in Preview mode (using /workers alias) -> Preview honesty!
    const rPrev = await fetch(`${url}/api/leads/lead-api/workers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        objective: 'Run smoke verification',
        computerId: buildBoxId,
        folder: '~/remote-repo',
        provider: 'claude',
        model: 'claude-sonnet-5-5',
        mode: 'READ',
      }),
    });
    assert.equal(rPrev.status, 201);
    const prevJson = await rPrev.json();
    assert.equal(prevJson.worker.computerId, buildBoxId);
    assert.equal(prevJson.worker.computerName, 'Build Box');
    assert.equal(prevJson.worker.folder, '~/remote-repo');
    assert.equal(prevJson.worker.provider, 'claude');
    assert.equal(prevJson.worker.model, 'claude-sonnet-5-5');
    assert.equal(prevJson.worker.preview, true);
    assert.equal(prevJson.worker.placement, 'preview');
    assert.equal(prevJson.worker.kvSavings, 'Preview only (not executed)');
    assert.deepEqual(prevJson.worker.checks, ['preview-only']);

    // Wait for dry-run completion and verify it NEVER fabricates 'verified ✓' or 'Verified'
    await new Promise((r) => setTimeout(r, 850));
    const afterPrev = await (await fetch(`${url}/api/state`)).json();
    const doneWorker = afterPrev.leads.find((l) => l.id === 'lead-api').workers.find((w) => w.id === prevJson.worker.id);
    assert.equal(doneWorker.status, 'done');
    assert.equal(doneWorker.preview, true);
    assert.deepEqual(doneWorker.checks, ['preview-only']);
    assert.equal(JSON.stringify(doneWorker.checks).toLowerCase().includes('verified'), false);
    assert.ok(doneWorker.output && doneWorker.output.includes('Preview only'));

    // 6. Dispatch a worker and immediately stop it via POST /api/leads/:id/workers/:workerId/stop
    const rStopTarget = await fetch(`${url}/api/leads/lead-api/dispatch-worker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objective: 'Stoppable worker test', computerId: 'local' }),
    });
    assert.equal(rStopTarget.status, 201);
    const { worker: targetW } = await rStopTarget.json();

    const stopRes = await fetch(`${url}/api/leads/lead-api/workers/${targetW.id}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Operator pressed Stop' }),
    });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json();
    assert.equal(stopJson.ok, true);
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.workerId, targetW.id);
    assert.equal(stopJson.remoteStop, null);
    assert.equal(stopJson.worker.status, 'stopped');

    // Confirm timer was cancelled so it remains 'stopped' after 850ms
    await new Promise((r) => setTimeout(r, 850));
    const afterStop = await (await fetch(`${url}/api/state`)).json();
    const stoppedW = afterStop.leads.find((l) => l.id === 'lead-api').workers.find((w) => w.id === targetW.id);
    assert.equal(stoppedW.status, 'stopped');
  } finally {
    await instance.close();
    rmTempDir(stateDir);
  }
});

test('Per-message provider/model snapshot stays immutable when lead switches vendor mid-conversation', async () => {
  const stateDir = makeTempDir('teharness-r18-snap-');
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();

    // Verify seeded assistant message m-2 carries Antigravity snapshot
    const st0 = await (await fetch(`${url}/api/state`)).json();
    const m2Before = st0.leads.find((l) => l.id === 'lead-api').messages.find((m) => m.id === 'm-2');
    assert.equal(m2Before.provider, 'antigravity');
    assert.equal(m2Before.providerLabel, 'Antigravity');
    assert.equal(m2Before.modelLabel, 'Gemini 4 Neon');

    // Switch lead-api to Claude Opus 5.5 and send a turn
    await fetch(`${url}/api/leads/lead-api`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', model: 'claude-opus-5-5' }),
    });
    await fetch(`${url}/api/leads/lead-api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'New turn under Claude' }),
    });
    const { lead } = await waitForLeadReady(url, 'lead-api');

    const m2After = lead.messages.find((m) => m.id === 'm-2');
    assert.equal(m2After.provider, 'antigravity');
    assert.equal(m2After.providerLabel, 'Antigravity');
    assert.equal(m2After.modelLabel, 'Gemini 4 Neon');

    const latestAssist = [...lead.messages].reverse().find((m) => m.role === 'assistant');
    assert.equal(latestAssist.provider, 'claude');
    assert.equal(latestAssist.providerLabel, 'Claude Code');
    assert.equal(latestAssist.modelLabel, 'Claude Opus 5.5');
  } finally {
    await instance.close();
    rmTempDir(stateDir);
  }
});

test('MENU-AUDIT fixes: settings ordering, symmetric local-only, unpin last side chat, honest PR, anonymous feedback, non-mutating health, BYO empty URL 400', async () => {
  const stateDir = makeTempDir('teharness-r18-audit-');
  const mock = await startLoopbackMock((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'local-demo-model' }] }));
  });

  let instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();

    // 1. Empty BYO Local URL with enabled:true -> 400 byo_local_url_required
    const badByo = await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set_byo_local', enabled: true, url: '' }),
    });
    assert.equal(badByo.status, 400);
    const badByoJson = await badByo.json();
    assert.equal(badByoJson.ok, false);
    assert.equal(badByoJson.error, 'byo_local_url_required');
    assert.ok(badByoJson.message);

    // 2. Non-mutating health tests (must NEVER silently flip enabled=true!)
    const teciHealth = await fetch(`${url}/api/teci-api/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: mock.url }),
    });
    assert.equal(teciHealth.status, 200);
    const teciHealthJson = await teciHealth.json();
    assert.equal(teciHealthJson.ok, true);
    assert.equal(teciHealthJson.state.teciApiEnabled, false);

    const byoHealth = await fetch(`${url}/api/byo-local/health`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: mock.url }),
    });
    assert.equal(byoHealth.status, 200);
    const byoHealthJson = await byoHealth.json();
    assert.equal(byoHealthJson.ok, true);
    assert.equal(byoHealthJson.probe.enabled, false);
    assert.equal(byoHealthJson.state.byoLocal.enabled, false);

    // 3. Turn ON teciApiEnabled, then verify resetDemo + settings ordering & symmetric local-only
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set_teci_api', enabled: true }),
    });
    const setRes = await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resetDemo: true,
        execMode: 'live-cli',
        turnTimeoutSec: 240,
        actPermission: 'full',
        offloadPolicy: 'frontier-only',
      }),
    });
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json();
    assert.equal(setJson.state.execMode, 'live-cli');
    assert.equal(setJson.state.turnTimeoutSec, 240);
    assert.equal(setJson.state.actPermission, 'full');
    assert.equal(setJson.state.autoManageLeads, undefined);
    assert.equal(setJson.state.offloadPolicy.mode, 'frontier-only');
    assert.equal(setJson.state.teciApiEnabled, false, 'frontier-only must symmetrically disable teciApiEnabled');

    // GET /api/settings returns matching values
    const getSet = await (await fetch(`${url}/api/settings`)).json();
    assert.equal(getSet.ok, true);
    assert.equal(getSet.execMode, 'live-cli');
    assert.equal(getSet.turnTimeoutSec, 240);
    assert.equal(getSet.actPermission, 'full');
    assert.equal(getSet.autoManageLeads, undefined);
    assert.equal(getSet.offloadPolicy, 'frontier-only');

    // Symmetric local-only policy also disables teciApiEnabled
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set_teci_api', enabled: true }),
    });
    const localOnlyRes = await (await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ offloadPolicy: 'local-only' }),
    })).json();
    assert.equal(localOnlyRes.state.teciApiEnabled, false);

    // 4. Honest PR staging (no invented #142 number!)
    const prRes = await fetch(`${url}/api/leads/lead-api/pr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(prRes.status, 200);
    const prJson = await prRes.json();
    assert.equal(prJson.ok, true);
    assert.equal(prJson.branch, 'feat/place-worker-v1');
    assert.ok(Array.isArray(prJson.stagedFiles));
    assert.equal(prJson.summary, 'Staged on feat/place-worker-v1 — ready to push & open PR');
    assert.equal(prJson.pr.number, undefined, 'must never invent a fake PR number');
    assert.equal(prJson.state.board[0].text.includes('#1'), false, 'board note must never contain fake PR number');

    // 5. Anonymous POST /api/feedback (D85: zero email required, 0600 local JSONL)
    const emptyFb = await fetch(`${url}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '   ' }),
    });
    assert.equal(emptyFb.status, 400);

    const fbRes = await fetch(`${url}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Love the cross-vendor switching!', category: 'praise', surface: 'gui' }),
    });
    assert.equal(fbRes.status, 200);
    const fbJson = await fbRes.json();
    assert.equal(fbJson.ok, true);
    assert.equal(fbJson.savedLocally, true);
    assert.equal(fbJson.to, 'support@toolsenabled.ai');
    const fbFile = path.join(stateDir, 'feedback.jsonl');
    assert.ok(fs.existsSync(fbFile));
    if (process.platform !== 'win32') {
      assert.equal((fs.statSync(fbFile).mode & 0o777).toString(8).padStart(4, '0'), '0600');
    }
    const fbLine = JSON.parse(fs.readFileSync(fbFile, 'utf8').trim());
    assert.equal(fbLine.email, null);
    assert.equal(fbLine.to, 'support@toolsenabled.ai');

    // 6. ONE Side Chat Rule (max 1 pinned side chat everywhere) + unpinning last side chat persists across restart
    const beforeSide = await (await fetch(`${url}/api/state`)).json();
    assert.deepEqual(beforeSide.sideLeadIds, ['lead-dag'], 'seeded state has exactly ONE side lead');

    const pinSecond = await (await fetch(`${url}/api/leads/lead-ui`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinnedSide: true }),
    })).json();
    assert.deepEqual(pinSecond.state.sideLeadIds, ['lead-ui'], 'pinning a 2nd side lead replaces the single slot');

    const capSettings = await (await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sideLeadIds: ['lead-dag', 'lead-ui'] }),
    })).json();
    assert.deepEqual(capSettings.state.sideLeadIds, ['lead-ui'], 'settings sideLeadIds caps to 1');

    const unpinLast = await (await fetch(`${url}/api/leads/lead-ui`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinnedSide: false }),
    })).json();
    assert.deepEqual(unpinLast.state.sideLeadIds, []);
    assert.equal(unpinLast.state.sideChatsExplicit, true);

    // 7. Live TECI API default URL, uiTheme persistence, and drag-to-reorder account priority persistence
    assert.equal(beforeSide.telogins.teciApi.suggestedUrl, 'https://toolsenabled.ai/api/v1/teci');
    assert.equal(beforeSide.telogins.teciApi.url, process.env.TECI_API_URL || beforeSide.telogins.teciApi.suggestedUrl);
    assert.equal(beforeSide.uiTheme, 'dark');

    const themeRes = await (await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uiTheme: 'light' }),
    })).json();
    assert.equal(themeRes.state.uiTheme, 'light');
    const getTheme = await (await fetch(`${url}/api/settings`)).json();
    assert.equal(getTheme.uiTheme, 'light');

    const origOrder = beforeSide.telogins.accounts.map((a) => a.id);
    const reversedOrder = [...origOrder].reverse();
    const reorderRes = await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reorder', order: reversedOrder }),
    });
    assert.equal(reorderRes.status, 200);
    const reorderJson = await reorderRes.json();
    assert.deepEqual(reorderJson.telogins.accounts.map((a) => a.id), reversedOrder);

    await instance.close();
    instance = createHarnessServer({ port: 0, stateDir });
    const { url: url2 } = await instance.listen();
    const reloaded = await (await fetch(`${url2}/api/state`)).json();
    assert.deepEqual(reloaded.sideLeadIds, []);
    assert.equal(reloaded.sideChatsExplicit, true);
    assert.equal(reloaded.uiTheme, 'light', 'uiTheme must persist across restart');
    assert.deepEqual(reloaded.telogins.accounts.map((a) => a.id), reversedOrder, 'account reorder must persist across restart');
  } finally {
    await instance.close();
    await mock.close();
    rmTempDir(stateDir);
  }
});

test('Manage for Me subscription fallback + CLI and API token tracking in state.savings & lead.tokensUsed', async () => {
  const stateDir = makeTempDir('teharness-r18-tokens-');
  const apiMock = await startLoopbackMock(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'API mock response text' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 42, completion_tokens: 18 },
    }));
  });

  // A workstation's local model service would add a healthy route to the demo.
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview', localLlmUrl: 'http://127.0.0.1:0', readResources: healthyResources });
  try {
    const { url } = await instance.listen();

    // This case needs real token accounting before resetting to the preview demo.
    const live = await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ execMode: 'live-cli' }),
    });
    assert.equal(live.status, 200);

    // Register 1 custom CLI + 1 custom API provider
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'add_custom_provider',
        id: 'cp-cli-tok',
        kind: 'custom-cli',
        label: 'Local Echo CLI',
        command: process.execPath,
        argsTemplate: ['-e', 'process.stdout.write("CLI response tokens counted here")'],
        model: 'echo-cli',
      }),
    });
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'add_custom_provider',
        id: 'cp-api-tok',
        kind: 'api-key',
        protocol: 'openai',
        label: 'Local Mock API',
        baseUrl: apiMock.url,
        model: 'mock-api-1',
      }),
    });

    // Spawn CLI lead + API lead and run one live turn each
    const { lead: cliLead } = await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'CLI Token Lead', provider: 'custom', customProviderId: 'cp-cli-tok' }),
    })).json();
    await fetch(`${url}/api/leads/${cliLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Count my CLI input and output tokens' }),
    });
    const afterCli = await waitForLeadReady(url, cliLead.id);
    assert.ok(afterCli.lead.tokensUsed > 0);
    assert.ok(afterCli.snap.savings.cliTokensIn > 0);
    assert.ok(afterCli.snap.savings.cliTokensOut > 0);
    assert.equal(afterCli.snap.savings.totalCliTokens, afterCli.snap.savings.cliTokensIn + afterCli.snap.savings.cliTokensOut);

    const { lead: apiLead } = await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'API Token Lead', provider: 'custom', customProviderId: 'cp-api-tok' }),
    })).json();
    await fetch(`${url}/api/leads/${apiLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Count my API tokens' }),
    });
    const afterApi = await waitForLeadReady(url, apiLead.id);
    assert.equal(afterApi.lead.tokensUsed, 60);
    assert.equal(afterApi.snap.savings.apiTokensIn, 42);
    assert.equal(afterApi.snap.savings.apiTokensOut, 18);
    assert.equal(
      afterApi.snap.savings.totalTokens,
      afterApi.snap.savings.totalCliTokens + afterApi.snap.savings.totalApiTokens,
    );

    // Verify retired autoManageLeads/allowAutoRoute never reroutes away from the addressed lead.
    const reset = await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resetDemo: true, execMode: 'preview', autoManageLeads: true }),
    });
    assert.equal(reset.status, 200);
    const directRes = await (await fetch(`${url}/api/leads/lead-api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Stay on addressed lead', allowAutoRoute: true }),
    })).json();
    assert.equal(directRes.ok, true);
    assert.equal(directRes.autoRouted, false);
    assert.equal(directRes.leadId, 'lead-api');
    assert.equal(directRes.autoRoutedFrom, null);
    await waitForLeadReady(url, directRes.leadId);
  } finally {
    await instance.close();
    await apiMock.close();
    rmTempDir(stateDir);
  }
});

test('CLI and API token tracking in state.savings & lead.tokensUsed + retired autoManageLeads stays direct', async () => {
  const stateDir = makeTempDir('teharness-r18-tokens-');
  const apiMock = await startLoopbackMock(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'API mock response text' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 42, completion_tokens: 18 },
    }));
  });

  // A workstation's local model service would add a healthy route to the demo.
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview', localLlmUrl: 'http://127.0.0.1:0', readResources: healthyResources });
  try {
    const { url } = await instance.listen();

    // This case needs real token accounting before resetting to the preview demo.
    const live = await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ execMode: 'live-cli' }),
    });
    assert.equal(live.status, 200);

    // Register 1 custom CLI + 1 custom API provider
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'add_custom_provider',
        id: 'cp-cli-tok',
        kind: 'custom-cli',
        label: 'Local Echo CLI',
        command: process.execPath,
        argsTemplate: ['-e', 'process.stdout.write("CLI response tokens counted here")'],
        model: 'echo-cli',
      }),
    });
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'add_custom_provider',
        id: 'cp-api-tok',
        kind: 'api-key',
        protocol: 'openai',
        label: 'Local Mock API',
        baseUrl: apiMock.url,
        model: 'mock-api-1',
      }),
    });

    // Spawn CLI lead + API lead and run one live turn each
    const { lead: cliLead } = await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'CLI Token Lead', provider: 'custom', customProviderId: 'cp-cli-tok' }),
    })).json();
    await fetch(`${url}/api/leads/${cliLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Count my CLI input and output tokens' }),
    });
    const afterCli = await waitForLeadReady(url, cliLead.id);
    assert.ok(afterCli.lead.tokensUsed > 0);
    assert.ok(afterCli.snap.savings.cliTokensIn > 0);
    assert.ok(afterCli.snap.savings.cliTokensOut > 0);
    assert.equal(afterCli.snap.savings.totalCliTokens, afterCli.snap.savings.cliTokensIn + afterCli.snap.savings.cliTokensOut);

    const { lead: apiLead } = await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'API Token Lead', provider: 'custom', customProviderId: 'cp-api-tok' }),
    })).json();
    await fetch(`${url}/api/leads/${apiLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Count my API tokens' }),
    });
    const afterApi = await waitForLeadReady(url, apiLead.id);
    assert.equal(afterApi.lead.tokensUsed, 60);
    assert.equal(afterApi.snap.savings.apiTokensIn, 42);
    assert.equal(afterApi.snap.savings.apiTokensOut, 18);
    assert.equal(
      afterApi.snap.savings.totalTokens,
      afterApi.snap.savings.totalCliTokens + afterApi.snap.savings.totalApiTokens,
    );

    // Verify retired autoManageLeads/allowAutoRoute never reroutes away from the addressed lead.
    const reset = await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resetDemo: true, execMode: 'preview', autoManageLeads: true }),
    });
    assert.equal(reset.status, 200);
    const directRes = await (await fetch(`${url}/api/leads/lead-api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Stay on addressed lead', allowAutoRoute: true }),
    })).json();
    assert.equal(directRes.ok, true);
    assert.equal(directRes.autoRouted, false);
    assert.equal(directRes.leadId, 'lead-api');
    assert.equal(directRes.autoRoutedFrom, null);
    await waitForLeadReady(url, directRes.leadId);
  } finally {
    await instance.close();
    await apiMock.close();
    rmTempDir(stateDir);
  }
});

test('attached roots govern lead creation, moves and worker dispatch on a shared computer', async t => {
  const dir = makeTempDir('teharness-folder-selection-');
  const instance = createHarnessServer({port: 0, stateDir: dir, execMode: 'preview', tesiProfile: null});
  t.after(async () => { await instance.close(); rmTempDir(dir); });
  const {url} = await instance.listen();
  const authHeaders = {
    authorization: `Bearer ${readOperatorToken(dir)}`,
    [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(dir),
  };
  const call = (route, body, status = 200, method = 'POST') => workspaceRequest(url, route, body, status, method, authHeaders);
  const root = path.join(dir, 'Bob');
  const other = path.join(dir, 'Amy');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'existing'), 'retained');
  const {workspace} = await call('/api/workspaces', {name: 'Shared', computerId: 'local',
    folderAction: {computerId: 'local', mode: 'new', path: root}});
  assert.ok(fs.statSync(root).isDirectory());
  const spec = {workspaceId: workspace.id, provider: 'codex'};
  const {lead} = await call('/api/leads', {...spec, name: 'In workspace'}, 201);
  assert.equal(lead.workspace, root);
  const route = '/api/leads/' + lead.id;
  await call('/api/leads', {...spec, workspace: other}, 403);
  await call(route, {workspace: other}, 403, 'PATCH');
  await call(route + '/workers', {folder: other, objective: 'Review workspace'}, 400);
  await call('/api/workspaces/' + workspace.id, {folderAction: {computerId: 'local', mode: 'existing', path: other}}, 200, 'PATCH');
  await call(route, {workspace: other}, 200, 'PATCH');
  assert.equal(fs.readFileSync(path.join(other,'existing'), 'utf8'), 'retained');
});
