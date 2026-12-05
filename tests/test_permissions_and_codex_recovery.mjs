import { readHarnessState } from './fixture-state-path.mjs';
import { loadTui } from './ui-vm.mjs';
import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { createTurnDeadline } from '../server/lib/approvals.mjs';
import { createDoctorEngine } from '../server/lib/doctor-engine.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const workspace = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const approvalMessage = 'Create a harmless temporary fixture';
const stateFile = (dir) => path.join(dir, 'harness-state.json');
const snapshotOnDisk = (dir) => readHarnessState(dir);
const events = (dir) => fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);

function fixtureProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.kill = () => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.emit('close', 0);
    }
  };
  return proc;
}

function fakeCodex({ resumeError, turnError, readThread } = {}) {
  const launches = [];
  let nextThread = 0;
  return {
    launches,
    spawn(command, _args, { env }) {
      assert.equal(command, 'codex');
      const proc = fixtureProcess();
      const launch = {
        messages: [], proc, env,
        say: (value) => proc.stdout.write(JSON.stringify(value) + '\n'),
        nextApproval(id = 51, summary = approvalMessage) {
          launch.say({ jsonrpc: '2.0', id, method: 'item/commandExecution/requestApproval', params: {
            threadId: launch.threadId, turnId: launch.turnId, itemId: `operation-${id}`, reason: summary,
          } });
        },
        finish(text = 'Fixture finished') {
          launch.say({ method: 'item/agentMessage/delta', params: { delta: text } });
          launch.say({ method: 'turn/completed', params: { threadId: launch.threadId, turn: { id: launch.turnId, status: 'completed' } } });
        },
        answer(id = 51) { return launch.messages.find((message) => message.id === id && !message.method); },
      };
      launches.push(launch);
      let buffer = '';
      proc.stdin.on('data', (chunk) => {
        buffer += String(chunk);
        for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
          const message = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          launch.messages.push(message);
          if (message.id === undefined || !message.method) continue;
          const reply = (result) => launch.say({ jsonrpc: '2.0', id: message.id, result });
          const reject = (error) => launch.say({ jsonrpc: '2.0', id: message.id, error });
          if (message.method === 'initialize') {
            reply({});
          } else if (message.method === 'thread/start') {
            launch.threadId = `fixture-thread-${++nextThread}`;
            reply({ thread: { id: launch.threadId } });
          } else if (message.method === 'thread/read') {
            reply({ thread: readThread?.(message.params.threadId) });
          } else if (message.method === 'thread/resume') {
            const error = resumeError?.(message);
            if (error) reject(error);
            else {
              launch.threadId = message.params.threadId;
              reply({ thread: { id: launch.threadId } });
            }
          } else if (message.method === 'turn/start') {
            launch.prompt = message.params.input[0].text.split('\n\nTo delegate distinct Work tasks,')[0];
            const error = turnError?.(message);
            if (error) {
              reject(error);
            } else {
              launch.turnId = `fixture-turn-${launches.length}`;
              reply({ turn: { id: launch.turnId, status: 'inProgress' } });
              launch.say({ method: 'turn/started', params: { threadId: launch.threadId, turn: { id: launch.turnId } } });
            }
          }
        }
      });
      return proc;
    },
  };
}

async function poll(check, seconds = 8) {
  const expires = performance.now() + seconds * 1000;
  while (performance.now() < expires) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  assert.fail('Timed out waiting for the fixture');
}

async function call(base, route, body, expected = 200) {
  const response = await fetch(base + route, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok((Array.isArray(expected) ? expected : [expected]).includes(response.status),
    `${route}: got ${response.status} ${JSON.stringify(data).slice(0, 250)}`);
  return data;
}

function scenario(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-permissions-'));
  const openHubs = new Set();
  t.after(async () => {
    try {
      for (const hub of openHubs) await hub.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    dir,
    async start(fake = fakeCodex(), options = {}) {
      const hub = createHarnessServer({ port: 0, stateDir: dir, execMode: 'live-cli',
        readResources: healthyResources,
        localLlmUrl: 'http://127.0.0.1:1', detectCliOnPath: () => ({ installed: true }),
        spawnImpl: fake.spawn, ...options,
      });
      openHubs.add(hub);
      const { url } = await hub.listen();
      return {
        url, fake,
        close: async () => { await hub.close(); openHubs.delete(hub); },
      };
    },
  };
}

const newLead = async (url) => (await call(url, '/api/leads', {
  name: 'Permission fixture', provider: 'codex', mode: 'ACT', workspace,
}, 201)).lead.id;
const getLead = async (url, id) => (await call(url, '/api/state')).leads.find((lead) => lead.id === id);
const waitReady = (url, id) => poll(async () => {
  const lead = await getLead(url, id);
  return lead.status === 'ready' && lead;
});
const askMode = (url, timeout) => call(url, '/api/settings', {
  actPermission: 'ask', ...(timeout === undefined ? {} : { approvalTimeoutSec: timeout }),
});
const begin = (url, id, text, mode = 'ACT') => call(url, `/api/leads/${id}/message`, { text, mode });
const approvalPath = (id, approvalId, workerId) => `/api/leads/${id}${workerId ? `/workers/${workerId}` : ''}/approvals/${approvalId}`;
const pending = async (url) => (await call(url, '/api/approvals')).approvals;

test('a lead holds a Codex approval for the operator and sends one exact native answer', async (t) => {
  const fixture = scenario(t);
  const { url, fake } = await fixture.start();
  assert.equal((await call(url, '/api/settings')).settings.approvalTimeoutSec, 900);
  await askMode(url);
  const id = await newLead(url);
  const other = await newLead(url);
  await begin(url, id, 'Make a harmless fixture');
  const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  native.nextApproval();
  native.nextApproval(); // Same outstanding provider request ID.
  const card = await poll(async () => (await pending(url))[0]);
  const lead = await getLead(url, id);
  assert.equal(native.answer(), undefined);
  assert.equal((await pending(url)).length, 1);
  assert.equal(lead.approvals[0].id, card.id);
  assert.equal(lead.waitingForApproval, true);
  assert.equal(lead.workers[0].waitingForApproval, true);
  assert.ok(card.turnId);
  assert.equal(card.messageId, lead.messages.at(-1).id);
  const traces = lead.messages.at(-1).toolEvents.filter((entry) => entry.kind === 'permission');
  assert.equal(traces.length, 1);
  assert.equal(traces[0].id, card.id);
  assert.equal(traces[0].status, 'running');
  assert.equal(card.kind, 'item/commandExecution/requestApproval');
  assert.equal(card.workerId, null);
  assert.equal(Date.parse(card.expiresAt) - Date.parse(card.requestedAt), 900_000);
  assert.equal(lead.messages.at(-1).statusLine, `Waiting for your approval: ${approvalMessage}`);
  await call(url, approvalPath(other, card.id), { decision: 'approve' }, 404);
  await call(url, approvalPath(id, card.id), { decision: 'maybe' }, 400);
  assert.equal(native.answer(), undefined);

  const answers = await Promise.all([
    call(url, approvalPath(id, card.id), { decision: 'approve' }, [200, 404, 409]),
    call(url, approvalPath(id, card.id), { decision: 'approve' }, [200, 404, 409]),
  ]);
  assert.equal(answers.filter((answer) => answer.ok).length, 1);
  assert.deepEqual(native.answer()?.result, { decision: 'accept' });
  assert.equal(native.messages.filter((message) => message.id === 51 && !message.method).length, 1);
  native.finish();
  const reply = (await waitReady(url, id)).messages.at(-1);
  assert.equal(reply.text, 'Fixture finished');
  const trace = reply.toolEvents.find((entry) => entry.id === card.id);
  assert.equal(trace.status, 'done');
  assert.equal(trace.input, 'approved');
  assert.ok(trace.durationMs >= 0);
  assert.equal((await pending(url)).length, 0);
  assert.equal(events(fixture.dir).filter((entry) => entry.type === 'approval_resolved' && entry.approvalId === card.id).length, 1);
  assert.ok((await call(url, '/api/state')).board.some((item) => item.tag === 'APPROVAL' && item.text.includes('approved')));
});

test('the worker route binds the decision to its worker and the remaining card keeps the worker waiting', async (t) => {
  const fixture = scenario(t);
  const { url, fake } = await fixture.start();
  await askMode(url);
  const id = await newLead(url);
  const { worker } = await call(url, `/api/leads/${id}/dispatch-worker`, {
    provider: 'codex', objective: 'Run the synthetic worker', mode: 'ACT', folder: workspace,
  }, 201);
  const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  native.nextApproval();
  native.nextApproval(52, 'Check a second fixture');
  const cards = await poll(async () => {
    const approvals = await pending(url);
    return approvals.length === 2 && approvals;
  });
  assert.ok(cards.every((card) => card.workerId === worker.id && card.turnId === worker.id));
  await call(url, approvalPath(id, cards[0].id), { decision: 'deny' }, 404);
  assert.equal(native.answer(), undefined);
  await call(url, approvalPath(id, cards[0].id, worker.id), { decision: 'deny' });
  assert.deepEqual(native.answer()?.result, { decision: 'decline' });
  const waiting = (await getLead(url, id)).workers.find((item) => item.id === worker.id);
  assert.equal(waiting.waitingForApproval, true);
  assert.equal(waiting.statusLine, 'Waiting for your approval: Check a second fixture');
  await call(url, approvalPath(id, cards[1].id, worker.id), { decision: 'approve' });
  assert.deepEqual(native.answer(52)?.result, { decision: 'accept' });
  native.finish('Worker finished successfully');
  const result = await poll(async () => {
    const value = (await getLead(url, id)).workers.find((item) => item.id === worker.id);
    return value.status === 'done' && value;
  });
  assert.equal(result.waitingForApproval, false);
  assert.equal(result.output, 'Worker finished successfully');
});

test('an unattended approval is denied on its configured deadline and the note survives final output', async (t) => {
  const fixture = scenario(t);
  const { url, fake } = await fixture.start();
  await call(url, '/api/settings', { approvalTimeoutSec: 0 }, 400);
  await call(url, '/api/settings', { approvalTimeoutSec: '1' }, 400);
  await askMode(url, 1);
  assert.equal((await call(url, '/api/settings')).approvalTimeoutSec, 1);
  const id = await newLead(url);
  await begin(url, id, 'Check unattended approval behavior');
  const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  native.nextApproval();
  const card = await poll(async () => (await pending(url))[0]);
  assert.equal(Date.parse(card.expiresAt) - Date.parse(card.requestedAt), 1000);
  await poll(() => native.answer());
  assert.deepEqual(native.answer().result, { decision: 'decline' });
  native.finish('Continued after the decision.');
  const lead = await waitReady(url, id);
  assert.match(lead.messages.at(-1).text, /Continued after the decision.\n\nTool approval timed out and was denied by the hub/);
  assert.equal(lead.approvals.find((value) => value.id === card.id).status, 'timed-out');
  await call(url, approvalPath(id, card.id), { decision: 'approve' }, 409);
});

test('READ stays deny-only and accept-edits and full retain their automatic ACT answers', async (t) => {
  const { url, fake } = await scenario(t).start();
  const id = await newLead(url);
  for (const [index, [mode, permission, expected]] of [
    ['READ', 'ask', 'decline'], ['ACT', 'accept-edits', 'accept'], ['ACT', 'full', 'accept'],
  ].entries()) {
    await call(url, '/api/settings', { actPermission: permission });
    await begin(url, id, `Permission mode case ${index}`, mode);
    const native = await poll(() => fake.launches[index]?.turnId && fake.launches[index]);
    native.nextApproval();
    assert.deepEqual(native.answer()?.result, { decision: expected });
    assert.equal((await pending(url)).length, 0);
    native.finish();
    await waitReady(url, id);
  }
});

test('a worker timeout denies through the native request and keeps the notice in its output', async (t) => {
  const { url, fake } = await scenario(t).start();
  await askMode(url, 1);
  const id = await newLead(url);
  const { worker } = await call(url, `/api/leads/${id}/dispatch-worker`, {
    provider: 'codex', objective: 'Test only the worker timeout', mode: 'ACT', folder: workspace,
  }, 201);
  const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  native.nextApproval();
  await poll(() => native.answer());
  assert.deepEqual(native.answer().result, { decision: 'decline' });
  native.finish('Worker continued');
  const result = await poll(async () => {
    const value = (await getLead(url, id)).workers.find((item) => item.id === worker.id);
    return value.status === 'done' && value;
  });
  assert.match(result.output, /Worker continued\n\nTool approval timed out and was denied by the hub/);
  assert.equal(result.approvals[0].status, 'timed-out');
});

test('normal shutdown and startup expiry discard live approval bindings without replaying either turn', async (t) => {
  const fixture = scenario(t);
  const { url, fake, close } = await fixture.start();
  await askMode(url);
  const id = await newLead(url);
  await begin(url, id, 'First interrupted approval');
  await poll(() => fake.launches[0]?.turnId);
  const { worker } = await call(url, `/api/leads/${id}/dispatch-worker`, {
    provider: 'codex', objective: 'Second interrupted approval', folder: workspace, mode: 'ACT',
  }, 201);
  await poll(() => fake.launches[1]?.turnId);
  for (const launch of fake.launches) launch.nextApproval();
  const cards = await poll(async () => {
    const found = await pending(url);
    return found.length === 2 && found;
  });
  const crashSnapshot = await poll(() => {
    const candidate = snapshotOnDisk(fixture.dir);
    const lead = candidate.leads.find((item) => item.id === id);
    return lead.approvals?.length && lead.workers.find((value) => value.id === worker.id)?.approvals?.length && candidate;
  });
  await close();
  const afterGraceful = snapshotOnDisk(fixture.dir).leads.find((item) => item.id === id);
  assert.equal(afterGraceful.approvals[0].status, 'expired');
  assert.equal(afterGraceful.workers.find((item) => item.id === worker.id).restartDispatch.pending, false);
  assert.equal(afterGraceful.pendingTurns, undefined);
  assert.equal(fake.launches.some((launch) => launch.answer()), false);

  const crash = scenario(t);
  fs.writeFileSync(stateFile(crash.dir), JSON.stringify(crashSnapshot));
  const restarted = await crash.start();
  const lead = await getLead(restarted.url, id);
  assert.equal(lead.status, 'ready');
  assert.match(lead.messages.at(-1).text, /outstanding approval expired/);
  assert.equal(lead.approvals[0].status, 'expired');
  assert.equal(lead.workers.find((item) => item.id === worker.id).approvals[0].status, 'expired');
  assert.equal((await pending(restarted.url)).length, 0);
  for (const card of cards) await call(restarted.url, approvalPath(id, card.id, card.workerId), { decision: 'approve' }, 409);
  assert.equal(restarted.fake.launches.length, 0);
  assert.deepEqual(events(crash.dir).filter((item) => item.type === 'approval_expired').map((item) => item.approvalId).sort(),
    cards.map((item) => item.id).sort());
});

test('provider exit expires an approval and a late answer cannot restart the driver', async (t) => {
  const { url, fake } = await scenario(t).start();
  await askMode(url);
  const id = await newLead(url);
  await begin(url, id, 'Leave a pending native approval');
  const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  native.nextApproval();
  const card = await poll(async () => (await pending(url))[0]);
  native.proc.exitCode = 1;
  native.proc.emit('close', 1);
  const lead = await waitReady(url, id);
  assert.equal(lead.approvals[0].status, 'expired');
  await call(url, approvalPath(id, card.id), { decision: 'approve' }, 409);
  assert.equal(native.answer(), undefined);
  assert.equal(fake.launches.length, 1);
});

test('waiting for approval preserves the remaining turn deadline', async () => {
  let fired = 0;
  const deadline = createTurnDeadline(60, () => { fired++; });
  deadline.pause();
  await sleep(100);
  assert.equal(fired, 0);
  deadline.resume();
  await poll(() => fired);
  assert.equal(fired, 1);
  deadline.close();
});

test('Doctor skips a pending approval and still remediates a silent lead', async () => {
  const now = 1_800_000_000_000;
  const state = { execMode: 'live-cli', leads: [
    { id: 'waiting', asks: [], workers: [] }, { id: 'silent', asks: [], workers: [] },
  ] };
  const cancelled = [];
  const runs = new Map(state.leads.map(({ id }) => [id, {
    startedAt: now - 500_000,
    waitingForApproval: id === 'waiting',
    cancel: () => cancelled.push(id),
  }]));
  const doctor = createDoctorEngine({ getState: () => state, getActiveRuns: () => runs, nowMsFn: () => now,
    teloginsStore: { getPublicSnapshot: () => ({ detectedClis: {}, accounts: [] }) },
    store: { getHealth: () => ({ healthy: true }) },
  });
  await doctor.runDiagnostics({ trigger: 'diagnose', forceJournal: true });
  assert.deepEqual(cancelled, ['silent']);
  assert.ok(runs.has('waiting'));
});

test('a refused Codex thread/resume retries on a new thread with recent context and keeps the replacement', async (t) => {
  const fake = fakeCodex({ resumeError: ({ params }) => params.threadId === 'fixture-thread-1'
    ? { code: -32602, message: 'no rollout found for thread id' } : null });
  const { url } = await scenario(t).start(fake);
  const id = await newLead(url);
  await begin(url, id, 'Remember the earlier fixture marker');
  const first = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  first.finish('Earlier context is blue.');
  await waitReady(url, id);
  await begin(url, id, 'Report the current fixture');
  const replacement = await poll(() => fake.launches[2]?.turnId && fake.launches[2]);
  assert.equal(fake.launches[1].messages.find((msg) => msg.method === 'thread/resume').params.threadId, 'fixture-thread-1');
  assert.ok(fake.launches[1].messages.every((msg) => msg.method !== 'turn/start'));
  assert.ok(replacement.messages.some((msg) => msg.method === 'thread/start'));
  assert.match(replacement.prompt, /Earlier context is blue\./);
  assert.equal(replacement.prompt.split('Report the current fixture').length, 2);
  replacement.finish('A fresh thread finished the same request.');
  const lead = await waitReady(url, id);
  assert.equal(lead.cliSession.threadId, 'fixture-thread-2');
  assert.equal(lead.messages.filter((msg) => msg.role === 'user').length, 2);
  assert.equal(lead.messages.at(-1).handoffInjected, true);
  assert.ok(lead.workers[0].logs.includes('[live-cli] the saved conversation could not be resumed; continued in a new one'));
  await begin(url, id, 'Use the replacement thread');
  const next = await poll(() => fake.launches[3]?.turnId && fake.launches[3]);
  assert.equal(next.messages.find((msg) => msg.method === 'thread/resume').params.threadId, 'fixture-thread-2');
  assert.equal(next.prompt, 'Use the replacement thread');
});

test('hub restart uses a new Codex thread when the persisted session cannot be resumed', async (t) => {
  const fixture = scenario(t);
  let missing = null;
  const fake = fakeCodex({ resumeError: ({ params }) => params.threadId === missing
    ? { code: -32602, message: 'no rollout found for thread id ' + missing } : null });
  const original = await fixture.start(fake);
  const id = await newLead(original.url);
  await begin(original.url, id, 'Remember the restart marker');
  const first = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  first.finish('The restart marker is blue.');
  await waitReady(original.url, id);
  await begin(original.url, id, 'Complete the unfinished request');
  const interrupted = await poll(() => fake.launches[1]?.turnId && fake.launches[1]);
  const retained = snapshotOnDisk(fixture.dir);
  await original.close();

  missing = interrupted.threadId;
  const crash = scenario(t);
  fs.writeFileSync(stateFile(crash.dir), JSON.stringify(retained));
  const restarted = await crash.start(fake);
  await poll(() => fake.launches.length >= 4);
  const replacement = fake.launches[3];
  await poll(() => replacement.messages.some((m) => ['thread/start', 'thread/resume'].includes(m.method)));
  assert.deepEqual(fake.launches.slice(2).flatMap((l) => l.messages)
    .filter((m) => ['thread/start', 'thread/resume'].includes(m.method)).map((m) => m.method),
    ['thread/resume', 'thread/start']);
  await poll(() => replacement.turnId);
  assert.equal(fake.launches[2].messages.some((m) => m.method === 'turn/start'), false);
  assert.match(replacement.prompt, /The restart marker is blue/);
  assert.match(replacement.prompt, /Check the current state of the folder first/);
  assert.equal(replacement.prompt.split('Complete the unfinished request').length, 2);
  replacement.finish('Completed the interrupted request.');
  const result = await waitReady(restarted.url, id);
  assert.equal(result.cliSession.threadId, replacement.threadId);
  assert.deepEqual(result.messages.filter((m) => m.role === 'user').map((m) => m.text),
    ['Remember the restart marker', 'Complete the unfinished request']);
  await begin(restarted.url, id, 'Resume the replacement');
  const next = await poll(() => fake.launches[4]?.turnId && fake.launches[4]);
  assert.equal(next.threadId, replacement.threadId);
  assert.equal(next.messages.some((m) => m.method === 'thread/resume'), true);
  next.finish();
  await waitReady(restarted.url, id);
});

test('Codex does not replay a turn rejected after a successful thread/resume', async (t) => {
  const fake = fakeCodex({ turnError: ({ params }) => params.input[0].text.split('\n\nTo delegate distinct Work tasks,')[0] === 'Reject this turn'
    ? { code: -32603, message: 'Turn rejected for the fixture' } : null });
  const { url } = await scenario(t).start(fake);
  const id = await newLead(url);
  await begin(url, id, 'Save a native conversation');
  const first = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  first.finish();
  await waitReady(url, id);
  await begin(url, id, 'Reject this turn');
  const failed = await waitReady(url, id);
  assert.equal(fake.launches.length, 2);
  assert.ok(fake.launches[1].messages.some((message) => message.method === 'thread/resume'));
  assert.match(failed.messages.at(-1).text, /Turn rejected for the fixture/);
});

test('a provider safety refusal during thread/resume does not qualify for fallback', async (t) => {
  const fake = fakeCodex({ resumeError: () => ({
    code: -32603, message: 'Provider safety refusal', data: { failure: { category: 'safety-policy' } },
  }) });
  const { url } = await scenario(t).start(fake);
  const id = await newLead(url);
  await begin(url, id, 'Save the original thread');
  const original = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  original.finish();
  await waitReady(url, id);
  await begin(url, id, 'Observe the safety boundary in the fixture');
  assert.match((await waitReady(url, id)).messages.at(-1).text, /Provider safety refusal/);
  assert.equal(fake.launches.length, 2);
  assert.equal(fake.launches[1].messages.filter((msg) => msg.method === 'turn/start').length, 0);
});


test('resource-waiting delegated worker keeps its id, asks on its parent, and delivers while follow-up is blocked', async (t) => {
  const fixture = scenario(t);
  const healthy = { availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 4 };
  let resources = healthy;
  const { url, fake } = await fixture.start(fakeCodex(), {
    readResources: () => resources, resourceCheckIntervalMs: 35,
  });
  const id = await newLead(url);
  await askMode(url, 15);
  await begin(url, id, 'Parent for delegated approval');
  const parent = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  const token = parent.env.TEHARNESS_RUN_TOKEN;
  assert.ok(token);
  resources = { ...healthy, availableBytes: 1024 ** 3 };
  const launched = await fetch(`${url}/api/leads/${id}/worker-command`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-teharness-run-token': token },
    body: JSON.stringify({ task: 'Resource-waiting delegated approval', provider: 'codex' }),
  });
  assert.equal(launched.status, 202);
  const { worker } = await launched.json();
  assert.equal(worker.status, 'waiting-for-resources');
  assert.equal(fake.launches.length, 1);
  resources = healthy;
  const child = await poll(() => fake.launches[1]?.turnId && fake.launches[1]);
  assert.equal(child.env.TEHARNESS_RUN_TOKEN, undefined);
  // A provider echo of the parent capability must never enter the approval or audit records.
  child.nextApproval(51, `Fixture approval ${token}`);
  const card = await poll(async () => (await pending(url)).find((approval) => approval.workerId === worker.id));
  assert.equal(card.leadId, id);
  assert.equal(card.summary.includes(token), false);
  assert.equal((await getLead(url, id)).workers.find((value) => value.id === worker.id).parentReplyId, worker.parentReplyId);
  await call(url, approvalPath(id, card.id, worker.id), { decision: 'approve' });
  assert.equal((await poll(() => child.answer())).result.decision, 'accept');
  resources = { ...healthy, availableBytes: 1024 ** 3 };
  child.finish('Verified delegated output');
  parent.finish('Parent completed');
  const resultLead = await poll(async () => {
    const lead = await getLead(url, id);
    return lead.messages.some((msg) => msg.workerResult?.workerId === worker.id) && lead;
  });
  assert.equal(fake.launches.length, 2);
  assert.equal(resultLead.messages.filter((msg) => msg.workerResult?.workerId === worker.id).length, 1);
  assert.equal((await call(url, `/api/leads/${id}/queue`)).items[0].statusLine, 'Waiting for memory on This computer');
  const archive = path.join(fixture.dir, 'worker-results', id, worker.id + '.json');
  const result = await poll(() => fs.existsSync(archive) && fs.readFileSync(archive, 'utf8'));
  for (const content of [result, fs.readFileSync(stateFile(fixture.dir), 'utf8'),
    fs.readFileSync(path.join(fixture.dir, 'events.jsonl'), 'utf8')]) assert.ok(!content.includes(token));
  resources = healthy;
  const next = await poll(() => fake.launches[2]?.turnId && fake.launches[2]);
  assert.match(next.prompt, /Verified delegated output/);
  assert.equal((await getLead(url, id)).messages.filter((msg) => msg.workerResult?.workerId === worker.id).length, 1);
  next.finish();
});

function renderedTranscript(tui, lead) {
  tui.ui.connected = true;
  tui.ui.server = { execMode: 'live-cli', activeLeadId: lead.id, leads: [lead], sideLeadIds: [] };
  return tui.buildFrame(140, 42).map(tui.stripAnsi).join('\n');
}

test('native item streams retain multipart UTF-8 answers and equal-length revisions through the UI and restart', async (t) => {
  const fixture = scenario(t);
  const hub = await fixture.start();
  const id = await newLead(hub.url);
  await begin(hub.url, id, 'Write a multipart response');
  const native = await poll(() => hub.fake.launches[0]?.turnId && hub.fake.launches[0]);
  const tui = loadTui();
  const item = (method, id, phase, text) => native.say({ method, params: { item: { type: 'agentMessage', id, phase, text } } });
  const checkText = async (text) => {
    const lead = await getLead(hub.url, id);
    assert.equal(lead.messages.at(-1).text, text);
    return renderedTranscript(tui, lead);
  };
  item('item/completed', 'progress', 'commentary', 'Checking input');
  item('item/started', 'one', 'final_answer', '');
  const line = Buffer.from(JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'one', delta: 'Blue 🪶' } }) + '\n');
  const split = line.indexOf(Buffer.from('🪶')) + 2;
  native.proc.stdout.write(line.subarray(0, split));
  native.proc.stdout.write(line.subarray(split));
  assert.match(await checkText('Blue 🪶'), /Blue 🪶/);
  item('item/completed', 'one', 'final_answer', 'Gold 🪶');
  assert.match(await checkText('Gold 🪶'), /Gold 🪶/);
  item('item/started', 'two', 'final_answer', '');
  native.say({ method: 'item/agentMessage/delta', params: { itemId: 'two', delta: 'Second' } });
  const second = 'Second\n~~~~txt\n  ' + 'x'.repeat(160) + ' END_MARKER\n```\n~~~~';
  item('item/completed', 'two', 'final_answer', second);
  const expected = 'Gold 🪶\n\n' + second;
  assert.match(await checkText(expected), /Second/);
  native.say({ method: 'turn/completed', params: { turn: { id: native.turnId, status: 'completed', items: [] } } });
  const finished = await waitReady(hub.url, id);
  assert.equal(finished.messages.at(-1).text, expected);
  await hub.close();
  const reopened = await fixture.start();
  const saved = await getLead(reopened.url, id);
  assert.equal(saved.messages.at(-1).text, expected);
  const frame = renderedTranscript(tui, saved);
  assert.match(frame, /Gold 🪶/);
  assert.match(frame, /Second/);
  assert.match(frame, /END_MARKER/);
  assert.match(frame, /```/);
  assert.doesNotMatch(frame, /Checking input|Blue 🪶/);
});

for (const [name, parts, expected] of [
  ['explicit empty final', [['final_answer', '']], ''],
  ['commentary-only turn', [['commentary', 'Intermediate text']], ''],
  ['authoritative multipart snapshot', [['final_answer', 'First  '], ['commentary', 'Intermediate text'], ['final_answer', 'Last']], 'First  \n\nLast'],
]) {
  test('native completion reaches the UI with ' + name, async (t) => {
    const { url, fake } = await scenario(t).start();
    const id = await newLead(url);
    await begin(url, id, 'Run the fixture');
    const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
    native.say({ method: 'item/agentMessage/delta', params: { delta: 'Provisional output' } });
    const tui = loadTui();
    assert.match(renderedTranscript(tui, await getLead(url, id)), /Provisional output/);
    const items = parts.map(([phase, text], i) => ({ type: 'agentMessage', id: 'part' + i, phase, text }));
    native.say({ method: 'turn/completed', params: { turn: { id: native.turnId, status: 'completed', items } } });
    const lead = await waitReady(url, id);
    assert.equal(lead.messages.at(-1).text, expected);
    const frame = renderedTranscript(tui, lead);
    assert.doesNotMatch(frame, /Provisional output|Intermediate text/);
    if (!expected) {
      assert.match(frame, /✓ Done\b/);
      assert.doesNotMatch(frame, /without a written reply|No written reply/i);
    }
    else { assert.match(frame, /First/); assert.match(frame, /Last/); }
  });
}

test('native Claude multipart text and nested tool output reach the UI with the top-level final', async (t) => {
  let proc;
  const { url } = await scenario(t).start({ spawn(command) {
    assert.equal(command, 'claude');
    proc = fixtureProcess();
    return proc;
  } });
  const id = (await call(url, '/api/leads', { name: 'Claude fixture', provider: 'claude', mode: 'ACT', workspace }, 201)).lead.id;
  await begin(url, id, 'Write a multipart answer');
  await poll(() => proc);
  const say = event => proc.stdout.write(JSON.stringify(event) + '\n');
  say({ type: 'assistant', message: { content: [
    { type: 'text', text: 'First α ' },
    { type: 'tool_use', id: 'fixture-tool', name: 'Read', input: {} },
    { type: 'text', text: 'Second β' },
  ] } });
  say({ type: 'assistant', parent_tool_use_id: 'fixture-tool', message: { content: [
    { type: 'text', text: 'Child answer' },
    { type: 'tool_use', id: 'child-tool', name: 'Read', input: {} },
  ] } });
  say({ type: 'user', parent_tool_use_id: 'fixture-tool', message: { content: [
    { type: 'tool_result', tool_use_id: 'child-tool', content: 'Child tool output' },
  ] } });
  say({ type: 'result', parent_tool_use_id: 'fixture-tool', result: 'Child answer' });
  const live = await getLead(url, id);
  assert.equal(live.messages.at(-1).text, 'First α Second β');
  assert.ok(live.messages.at(-1).toolEvents.some(event => event.status === 'done' && event.output === 'Child tool output'));
  const tui = loadTui();
  assert.match(renderedTranscript(tui, live), /First α Second β/);
  say({ type: 'result', subtype: 'success', result: '' });
  proc.kill();
  const finished = await waitReady(url, id);
  // An empty top-level final keeps what the agent said during the turn, and the child's answer never becomes the parent's.
  assert.equal(finished.messages.at(-1).text, 'First α Second β');
  assert.match(renderedTranscript(tui, finished), /First α Second β/);
  assert.doesNotMatch(renderedTranscript(tui, finished), /Child answer/);
});

test('native completion reaches the browser across equal-length edits, multipart output and reload', {
  skip: !process.env.PLAYWRIGHT_PATH && 'Set PLAYWRIGHT_PATH to the existing Playwright module',
}, async (t) => {
  const { url, fake } = await scenario(t).start();
  const id = await newLead(url);
  await begin(url, id, 'Show the final answer');
  const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  const { chromium } = createRequire(import.meta.url)(path.resolve(process.env.PLAYWRIGHT_PATH));
  const browser = await chromium.launch({
    executablePath: process.env.TEHARNESS_FEATURE_LOCK_CHROME || undefined,
    args: ['--password-store=basic'],
  });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const expectBody = text => page.waitForFunction(expected =>
      document.querySelector('#chat-transcript .msg-card:last-child .msg-body')?.innerText.includes(expected), text);
    const send = (id, phase, text) => native.say({ method: 'item/completed', params: { item: { type: 'agentMessage', id, phase, text } } });
    send('note', 'commentary', 'Reading notes');
    await expectBody('Reading notes');
    send('one', 'final_answer', 'Blue 🪶');
    await expectBody('Blue 🪶');
    send('one', 'final_answer', 'Gold 🪶');
    await expectBody('Gold 🪶');
    send('two', 'final_answer', 'Second paragraph');
    native.say({ method: 'turn/completed', params: { turn: { id: native.turnId, status: 'completed' } } });
    await waitReady(url, id);
    const check = async () => {
      await expectBody('Second paragraph');
      const paragraphs = page.locator('#chat-transcript .msg-card:last-child .msg-body > p');
      assert.deepEqual(await paragraphs.allTextContents(), ['Gold 🪶', 'Second paragraph']);
    };
    await check();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await check();
  } finally {
    await browser.close();
  }
});

test('busy lead steers only the addressed Codex turn, and queues on explicit request or rejection', async (t) => {
  const fixture = scenario(t);
  const { url, fake } = await fixture.start();
  const id = await newLead(url);
  const route = `/api/leads/${id}/message`;
  const first = await begin(url, id, 'Initial turn');
  const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  const body = { busyAction: 'steer', text: 'Current correction', requestId: 'steer-1', expectedReplyId: first.assistantMsg.id };
  const steering = call(url, route, body);
  const rpc = await poll(() => native.messages.find(m => m.method === 'turn/steer'));
  assert.equal(rpc.params.threadId, native.threadId);
  assert.equal(rpc.params.expectedTurnId, native.turnId);
  assert.deepEqual(rpc.params.input, [{ type: 'text', text: body.text }]);
  const beforeAck = snapshotOnDisk(fixture.dir);
  assert.equal(beforeAck.messageReceipts[body.requestId].accepted.delivery, 'unconfirmed');
  assert.equal(beforeAck.leads.find(l => l.id === id).messages.find(m => m.id === rpc.params.clientUserMessageId).text, body.text);
  native.say({ id: rpc.id, result: { turnId: native.turnId } });
  assert.equal((await steering).delivery, 'steered');
  assert.equal((await call(url, route, body)).delivery, 'steered');
  assert.equal(native.messages.filter(m => m.method === 'turn/steer').length, 1);
  const queued = await call(url, route, { busyAction: 'queue', text: 'Next task' }, 202);
  assert.equal(queued.position, 1);
  const stale = await call(url, route, { ...body, requestId: 'stale', expectedReplyId: 'other-reply', text: 'Stale target' }, 202);
  assert.equal(stale.position, 2);
  const rejected = call(url, route, { ...body, requestId: 'rejected', text: 'Turn ended' }, 202);
  const second = await poll(() => native.messages.filter(m => m.method === 'turn/steer')[1]);
  native.say({ id: second.id, error: { code: -32602, message: 'No matching active turn' } });
  assert.equal((await rejected).position, 3);
  const lead = await getLead(url, id);
  assert.deepEqual(lead.messages.filter(m => m.steering).map(m => [m.text, m.steering]), [[body.text, 'steered']]);
  assert.equal(lead.queue.count, 3);
  native.finish();
});

test('a mismatched provider acknowledgement retains an unconfirmed message across hub restart', async (t) => {
  const fixture = scenario(t);
  const { url, fake, close } = await fixture.start();
  const id = await newLead(url);
  const route = `/api/leads/${id}/message`;
  await begin(url, id, 'Initial turn');
  const native = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  const body = { busyAction: 'steer', text: 'Save this correction', requestId: 'lost-ack' };
  const sending = call(url, route, body);
  const rpc = await poll(() => native.messages.find(m => m.method === 'turn/steer'));
  native.say({ id: rpc.id, result: { turnId: 'unrelated-turn' } });
  assert.equal((await sending).delivery, 'unconfirmed');
  native.finish();
  await waitReady(url, id);
  await close();
  const restarted = await fixture.start();
  const replay = await call(restarted.url, route, body);
  assert.equal(replay.delivery, 'unconfirmed');
  assert.equal(replay.replayed, true);
  const lead = await getLead(restarted.url, id);
  assert.equal(lead.messages.find(m => m.id === replay.messageId)?.text, body.text);
  assert.equal(lead.queue.count, 0);
  assert.equal(restarted.fake.launches.length, 0);
});

test('child notifications cannot replace or complete the saved parent turn', async (t) => {
  const fixture = scenario(t);
  const { url, fake, close } = await fixture.start();
  const id = await newLead(url);
  await begin(url, id, 'Parent request');
  const parent = await poll(() => fake.launches[0]?.turnId && fake.launches[0]);
  const threadId = 'fixture-child';
  parent.say({ method: 'turn/started', params: { threadId, turn: { id: 'child-turn' } } });
  parent.say({ method: 'item/agentMessage/delta', params: { threadId, delta: 'child-only result' } });
  parent.say({ method: 'turn/completed', params: { threadId, turn: { id: 'child-turn', status: 'completed' } } });
  const active = await getLead(url, id);
  assert.equal(active.cliSession.threadId, parent.threadId);
  assert.doesNotMatch(JSON.stringify(active.messages), /child-only result/);
  parent.finish('Parent final');
  assert.equal((await waitReady(url, id)).messages.at(-1).text, 'Parent final');
  await close();
  const restarted = await fixture.start();
  await begin(restarted.url, id, 'Next parent turn');
  const next = await poll(() => restarted.fake.launches[0]?.turnId && restarted.fake.launches[0]);
  assert.equal(next.threadId, parent.threadId);
  assert.ok(next.messages.some((m) => m.method === 'thread/resume'));
  next.finish('Parent continued');
  assert.equal((await waitReady(restarted.url, id)).messages.at(-1).text, 'Parent continued');
});

for (const recordedParent of [true, false]) {
  test('legacy child resume checks its recorded parent: ' + recordedParent, async (t) => {
    const fixture = scenario(t);
    const original = await fixture.start();
    const id = await newLead(original.url);
    await begin(original.url, id, 'First parent request');
    const first = await poll(() => original.fake.launches[0]?.turnId && original.fake.launches[0]);
    first.finish('Original answer');
    await waitReady(original.url, id);
    await original.close();
    const root = first.threadId;
    const child = 'fixture-legacy-child';
    const statePath = stateFile(fixture.dir);
    const state = JSON.parse(fs.readFileSync(statePath));
    const lead = state.leads.find((l) => l.id === id);
    lead.cliSession.threadId = lead.threadId = lead.cliSessionId = child;
    fs.writeFileSync(statePath, JSON.stringify(state));
    const logPath = path.join(fixture.dir, 'lead-history', id + '.json');
    const log = JSON.parse(fs.readFileSync(logPath));
    if (recordedParent) log.workerLogs[lead.workers[0].id].push('[live-cli] Session accepted (' + child + ')');
    fs.writeFileSync(logPath, JSON.stringify(log));

    const fake = fakeCodex({
      resumeError: ({ params }) => params.threadId === child
        ? { code: -32602, message: 'cannot resume an unloaded multi-agent v2 sub-agent through its parent' } : null,
      readThread: (threadId) => threadId === child
        ? { id: child, cwd: workspace, parentThreadId: root, source: { subAgent: { thread_spawn: { parent_thread_id: root } } } }
        : { id: root, cwd: workspace, parentThreadId: null, source: 'vscode' },
    });
    const restarted = await fixture.start(fake);
    await begin(restarted.url, id, 'Continue once');
    const run = await poll(() => fake.launches.find((launch) => launch.turnId));
    const requests = fake.launches.flatMap((launch) => launch.messages);
    assert.deepEqual(requests.filter((m) => m.method === 'thread/resume').map((m) => m.params.threadId),
      recordedParent ? [child, root] : [child]);
    assert.equal(requests.filter((m) => m.method === 'thread/start').length, recordedParent ? 0 : 1);
    assert.equal(requests.filter((m) => m.method === 'turn/start').length, 1);
    run.finish('Recovered final');
    assert.equal((await waitReady(restarted.url, id)).messages.at(-1).text, 'Recovered final');
  });
}
