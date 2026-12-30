import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { matchesStateFile, readHarnessState } from './fixture-state-path.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createDoctorEngine } from '../server/lib/doctor-engine.mjs';

async function until(check, ms = 8000) {
  const deadline = Date.now() + ms;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail('Fixture condition did not arrive');
}

async function fixture(t, { session = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-review-'));
  const attempts = [];
  let server;
  let url;
  async function close() {
    if (!server) return;
    const closing = server;
    await closing.close();
    if (server === closing) server = null;
  }
  t.after(async () => {
    try {
      await close();
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  async function open({ finish = false, resourceCheckIntervalMs } = {}) {
    server = createHarnessServer({
      host: '127.0.0.1', port: 0, stateDir: root, execMode: 'live-cli',
      readResources: healthyResources,
      resourceCheckIntervalMs,
      localLlmUrl: 'http://127.0.0.1:1',
      detectCliOnPath: () => ({ installed: true }),
      spawnImpl(program, args, { env }) {
        assert.equal(path.basename(program).replace(/\.exe$/i, ''), 'claude');
        const proc = new EventEmitter();
        Object.assign(proc, { stdout: new PassThrough(), stdin: new PassThrough(), stderr: new PassThrough(), exitCode: null });
        const emit = (msg) => proc.stdout.write(JSON.stringify(msg) + '\n');
        const attempt = {
          closing: false,
          holdClose: false,
          profile: env.CLAUDE_CONFIG_DIR,
          capability: {
            url: env.TEHARNESS_HUB_URL,
            leadId: env.TEHARNESS_LEAD_ID,
            token: env.TEHARNESS_RUN_TOKEN,
          },
          limit() {
            emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 }, message: 'Usage limit reached.' });
            emit({ type: 'result', is_error: true, result: 'Usage limit reached.' });
          },
          output(text) {
            emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
          },
          finalize(text = 'Fixture completed') {
            emit({ type: 'result', is_error: false, result: text });
          },
          exit() {
            proc.exitCode = 0;
            proc.emit('exit', 0);
            proc.emit('close', 0);
          },
        };
        proc.kill = () => {
          attempt.closing = true;
          attempt.onClose?.();
          if (!attempt.holdClose) attempt.exit();
          return true;
        };
        proc.stdin.on('data', (data) => {
          attempt.text = JSON.parse(String(data)).message.content[0].text;
          attempts.push(attempt);
          if (session) emit({ type: 'system', subtype: 'init', session_id: 'review-fixture-thread' });
          if (finish) attempt.finalize();
        });
        return proc;
      },
    });
    ({ url } = await server.listen());
  }

  async function request(route, body, method = body === undefined ? 'GET' : 'POST', headers = {}) {
    const res = await localFetch(url + route, {
      method, signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  }
  const addLead = async () => {
    const created = await request('/api/leads', { name: 'Review fixture', provider: 'claude', mode: 'ACT', workspace: root });
    assert.equal(created.status, 201, JSON.stringify(created.data).slice(0, 300));
    return created.data.lead.id;
  };
  const send = (id, text) => request(`/api/leads/${id}/message`, { text });
  const lead = async (id) => (await request('/api/state')).data.leads.find((l) => l.id === id);
  const disk = () => readHarnessState(root);
  const diskLead = (id) => disk().leads.find((l) => l.id === id);
  const audit = () => fs.readFileSync(path.join(root, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  await open();
  return { root, open, close, request, addLead, send, lead, disk, diskLead, audit, attempts };
}

test('Doctor clears its stalled turn and releases the next queued message', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead();
  await f.request('/api/doctor/policy', { enabled: true, autoHeal: true, autoEscalate: false, stallThresholdSec: 30, watchdogIntervalMs: 120000, resumeStalledLeads: false });
  const accepted = await f.send(id, 'First stalled turn');
  assert.equal(accepted.status, 200);
  const first = await until(() => f.attempts[0]);
  first.holdClose = true;
  first.output('The provider started this turn.');
  await until(async () => (await f.lead(id)).messages.at(-1).text === 'The provider started this turn.');
  assert.equal((await f.send(id, 'Follow-up after Doctor')).status, 202);

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 31_000;
    const diagnosing = f.request('/api/doctor/wake', { reason: 'Synthetic stall check', escalate: false });
    void diagnosing.catch(() => {});
    await until(() => first.closing);
    first.exit();
    const diagnosis = await diagnosing;
    assert.equal(diagnosis.status, 200);
    assert.ok(diagnosis.data.remediations.some((entry) => entry.includes(`Cleared silent stalled run on lead ${id}`)));
  } finally {
    Date.now = realNow;
  }
  await until(() => f.attempts.length === 2);
  const snapshot = await f.lead(id);
  const retired = snapshot.messages.find((msg) => msg.id === accepted.data.assistantMsg.id);
  assert.equal(retired.streaming, false);
  assert.equal(retired.turnStatus, 'interrupted');
  assert.match(f.attempts[1].text, /^Follow-up after Doctor/);
  assert.equal((await f.request(`/api/leads/${id}/queue`)).data.items.length, 0);
});

test('Doctor leaves a replacement run alone after a delayed provider probe', async () => {
  const original = { startedAt: 1, lastActivityAt: 1, cancel: () => assert.fail('Original was already finished') };
  let replacementCancelled = 0;
  const replacement = { startedAt: 120_000, lastActivityAt: 120_000, cancel: () => { replacementCancelled++; } };
  const runs = new Map([['fixture', original]]);
  const state = { execMode: 'live-cli', doctorPolicy: { enabled: true, autoHeal: true, autoEscalate: false, stallThresholdSec: 60 }, leads: [{ id: 'fixture' }] };
  const doctor = createDoctorEngine({
    getState: () => state, getActiveRuns: () => runs, nowMsFn: () => 120_001,
    teloginsStore: { getPublicSnapshot: () => ({ detectedClis: {}, accounts: [] }), setDriverProbes: () => {} },
    store: { getHealth: () => ({ healthy: true }), enqueueSave: async () => {}, appendEvent: async () => {} },
    probeDrivers: async () => {
      runs.set('fixture', replacement); // Corresponds to finishing A and draining its queued B while the probe waits.
      return {};
    },
  });
  const wake = await doctor.wake({ reason: 'Synthetic stale check', escalate: false });
  assert.equal(wake.ok, true);
  assert.equal(replacementCancelled, 0);
  assert.equal(runs.get('fixture'), replacement);
});

test('a terminal provider reply survives shutdown while its CLI is closing', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead();
  const first = 'Side effect executed once by the provider fixture';
  const accepted = await f.send(id, first);
  assert.equal(accepted.status, 200);
  const attempt = await until(() => f.attempts[0]);
  attempt.holdClose = true;
  attempt.finalize('Provider already completed');
  await until(() => attempt.closing);
  const shutdown = f.close();
  attempt.exit();
  await shutdown;
  const saved = f.diskLead(id);
  assert.equal(saved.messages.find((msg) => msg.id === accepted.data.assistantMsg.id).text, 'Provider already completed');
  assert.equal(saved.queue.length, 0);
  assert.equal(saved.inflight, undefined);

  await f.open({ finish: true });
  const reopened = await f.lead(id);
  assert.equal(reopened.messages.filter((m) => m.role === 'user' && m.text === first).length, 1);
  assert.equal(f.attempts.length, 1);
});

test('a saved restart edit is the text sent to the provider', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead();
  await f.close();
  const state = f.disk();
  state.leads.find((lead) => lead.id === id).pendingHandoffContext = 'Synthetic original handoff';
  fs.writeFileSync(path.join(f.root, 'harness-state.json'), JSON.stringify(state));
  await f.open();
  const oldText = 'Original operation';
  assert.equal((await f.send(id, oldText)).status, 200);
  await until(() => f.attempts.length === 1);
  await f.close();
  const retry = f.diskLead(id).queue[0];
  assert.ok(retry.effectivePrompt.endsWith(oldText));

  const realRename = fs.renameSync;
  const stateFile = path.join(f.root, 'harness-state.json');
  let blocked = 0;
  fs.renameSync = (from, to) => {
    if (matchesStateFile(to, stateFile)) {
      const lead = JSON.parse(fs.readFileSync(from, 'utf8')).leads.find((row) => row.id === id);
      if (lead?.inflight?.attempt === 1) {
        blocked++;
        throw Object.assign(new Error('Fixture state publish is delayed'), { code: 'EIO' });
      }
    }
    return realRename(from, to);
  };
  try {
    await f.open({ finish: true });
    await until(() => blocked);
    const edited = await f.request(`/api/leads/${id}/queue/${retry.id}`, { text: 'Replacement operation' }, 'PATCH');
    assert.equal(edited.status, 200);
    assert.equal((await f.request(`/api/leads/${id}/queue`)).data.items[0].text, 'Replacement operation');
  } finally {
    fs.renameSync = realRename;
  }

  await until(() => f.attempts.length === 2);
  assert.match(f.attempts[1].text, /Replacement operation/);
  assert.doesNotMatch(f.attempts[1].text, /Original operation/);
  const lead = await f.lead(id);
  assert.equal(lead.messages.filter((m) => m.role === 'user' && m.text === 'Replacement operation').length, 1);
});

test('one failed state write does not consume a pending worker retry before dispatch', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead();
  const accepted = await f.request(`/api/leads/${id}/workers`, { provider: 'claude', objective: 'Worker recovery fixture' });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.data).slice(0, 400));
  const workerId = accepted.data.worker.id;
  await until(() => f.attempts.length === 1);
  await f.close();
  assert.equal(f.diskLead(id).workers.find((w) => w.id === workerId).restartDispatch.pending, true);

  const realRename = fs.renameSync;
  const stateFile = path.join(f.root, 'harness-state.json');
  let failures = 0;
  fs.renameSync = (from, to) => {
    if (matchesStateFile(to, stateFile)) {
      const state = JSON.parse(fs.readFileSync(from, 'utf8'));
      const lead = state.leads.find((l) => l.id === id);
      if (lead?.workers.some((w) => w.resumedFromWorkerId === workerId && w.restartDispatch)) {
        failures++;
        throw Object.assign(new Error('Fixture transient save error'), { code: 'EIO' });
      }
    }
    return realRename(from, to);
  };
  try {
    await f.open({ finish: true, resourceCheckIntervalMs: 100 });
    // Observe the failed save and the retained pending receipt before restoring
    // storage. A single injected rename can race another queued save of that state.
    await until(async () => failures && (await f.request('/health')).data.storeHealthy === false);
    assert.equal(f.attempts.length, 1, 'a failed save must not start the replacement');
    assert.equal(f.diskLead(id).workers.find((w) => w.id === workerId).restartDispatch.pending, true);
  } finally {
    fs.renameSync = realRename;
  }
  let skipped;
  try {
    await until(() => f.attempts.length >= 2 || (skipped = f.audit().find((entry) => entry.type === 'worker_recovery_skipped' && entry.workerId === workerId)));
  } catch {
    const { workers } = await f.lead(id);
    assert.fail(`Worker recovery stalled after ${failures} refused saves and ${f.attempts.length} launches: ${JSON.stringify(workers.map(({ status, statusLine }) => ({ status, statusLine })))}`);
  }
  assert.equal(f.attempts.length, 2, skipped?.text || 'the pending worker must retry once after storage recovers');
  const saved = f.diskLead(id);
  assert.equal(saved.workers.find((w) => w.id === workerId).restartDispatch, undefined);
  const recovered = await until(async () => {
    const lead = await f.lead(id);
    return lead.workers.find((w) => w.resumedFromWorkerId === workerId && w.status === 'done');
  });
  assert.ok(recovered);
  await f.close();
  await f.open({ finish: true });
  assert.equal(f.attempts.length, 2);
});

test('shutdown overlapping an acknowledged operator interrupt does not replay the turn', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead();
  const text = 'Operation the operator cancels';
  assert.equal((await f.send(id, text)).status, 200);
  const attempt = await until(() => f.attempts[0]);
  attempt.holdClose = true;
  const interrupt = f.request(`/api/leads/${id}/interrupt`, { reason: 'Fixture operator cancels' });
  void interrupt.catch(() => {});
  await until(() => attempt.closing);
  const shutdown = f.close();
  attempt.exit();
  const [acknowledgement] = await Promise.all([interrupt, shutdown]);
  assert.equal(acknowledgement.status, 200);
  assert.equal(acknowledgement.data.interrupted, true);
  assert.equal(f.diskLead(id).queue.length, 0);
  assert.equal(f.diskLead(id).messages.at(-1).turnStatus, 'interrupted');

  await f.open({ finish: true });
  assert.equal(f.attempts.length, 1);
});

test('a restart without a saved session can still use the next subscription', async (t) => {
  const f = await fixture(t, { session: false });
  const id = await f.addLead();
  const primaryHome = path.join(f.root, 'primary-account');
  const backupHome = path.join(f.root, 'backup-account');
  fs.mkdirSync(primaryHome);
  fs.mkdirSync(backupHome);
  for (const [action, accountId, profileDir] of [
    ['update', 'acc-claude-local', primaryHome], ['add', 'fixture-backup', backupHome],
  ]) {
    assert.equal((await f.request('/api/telogins', {
      action, id: accountId, provider: 'claude', label: accountId, profileDir,
    })).status, 200);
  }
  const first = 'Operation with no saved provider session';
  assert.equal((await f.send(id, first)).status, 200);
  await until(() => f.attempts.length === 1);
  await f.close();
  assert.equal(f.diskLead(id).cliSession, undefined);
  assert.equal(f.diskLead(id).queue[0].attempt, 1);

  await f.open();
  const recovered = await until(() => f.attempts[1]);
  assert.ok(recovered.text.includes(first));
  assert.ok([primaryHome, backupHome].includes(recovered.profile));
  recovered.limit();
  const sibling = await until(() => f.attempts[2]);
  assert.equal(sibling.profile, recovered.profile === primaryHome ? backupHome : primaryHome);
  assert.ok(sibling.text.includes(first));
  sibling.finalize('Recovered on sibling subscription');
  const done = await until(async () => {
    const lead = await f.lead(id);
    return lead.status === 'ready' && lead;
  });
  assert.match(done.messages.at(-1).text, /Recovered on sibling subscription/);
  assert.equal(done.messages.filter((m) => m.role === 'user' && m.text === first).length, 1);
});

async function startedDelegatedWorker(f, id) {
  assert.equal((await f.send(id, 'Parent starts a delegated worker')).status, 200);
  const parent = await until(() => f.attempts[0]);
  assert.equal(parent.capability.leadId, id);
  const response = await f.request(`/api/leads/${id}/worker-command`, { task: 'Delegated work' }, 'POST',
    { 'x-teharness-run-token': parent.capability.token });
  assert.equal(response.status, 201);
  const worker = await until(() => f.attempts[1]);
  return { parent, worker, workerId: response.data.worker.id };
}

test('shutdown while handling a completed delegated notification preserves its reply and never re-sends it', async (t) => {
  const f = await fixture(t);
  const id = await f.addLead();
  const { parent, worker, workerId } = await startedDelegatedWorker(f, id);
  worker.finalize('Verified worker output');
  parent.finalize();
  const notification = await until(() => f.attempts[2]);
  assert.match(notification.text, /Verified worker output/);
  notification.holdClose = true;
  notification.finalize('Lead considered the delegated result');
  await until(() => notification.closing);
  const shutdown = f.close();
  notification.exit();
  await shutdown;
  await f.open({ finish: true });
  const lead = await until(async () => {
    const restored = await f.lead(id);
    return restored.status === 'ready' && restored;
  });
  assert.equal(f.attempts.length, 3);
  assert.deepEqual(lead.messages.filter((m) => m.kind === 'worker-result').map((m) => m.id), [`worker_result_${workerId}`]);
  assert.equal(lead.messages.at(-1).text, 'Lead considered the delegated result');
});

for (const ending of ['completion', 'stop']) {
  test(`delegated worker ${ending} overlapping shutdown yields one result and no worker replay`, async (t) => {
    const f = await fixture(t);
    const id = await f.addLead();
    const { parent, worker, workerId } = await startedDelegatedWorker(f, id);
    parent.finalize();
    await until(async () => (await f.lead(id)).status === 'ready');
    let shutdown;
    if (ending === 'completion') {
      shutdown = f.close();
      worker.finalize('Result finished during shutdown');
    } else {
      worker.onClose = () => { shutdown ??= f.close(); };
      const stopped = await f.request(`/api/leads/${id}/workers/${workerId}/stop`, { reason: 'Stop this delegated task' });
      assert.equal(stopped.status, 200);
      assert.equal(stopped.data.stopped, true);
      assert.ok(shutdown);
    }
    await shutdown;
    await f.open({ finish: true });
    const notification = await until(() => f.attempts[2]);
    assert.match(notification.text, ending === 'completion' ? /Result finished during shutdown/ : /Stop this delegated task/);
    const result = await f.request(`/api/leads/${id}/workers/${workerId}/result`);
    assert.equal(result.status, 200);
    assert.equal(result.data.worker.status, ending === 'completion' ? 'done' : 'stopped');
    await until(async () => (await f.lead(id)).status === 'ready');
    await f.close();
    await f.open({ finish: true });
    assert.equal(f.attempts.length, 3);
    assert.deepEqual((await f.lead(id)).messages.filter((m) => m.kind === 'worker-result').map((m) => m.id), [`worker_result_${workerId}`]);
  });
}
