import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createCliProcessJournal, readProcessIdentity } from '../server/lib/cli-process-journal.mjs';
import { installFakeProc, processes, signals } from './fake-proc.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

const serverModule = new URL('../server/teharness-server.mjs', import.meta.url).href;
const resourcesModule = new URL('./fixture-resources.mjs', import.meta.url).href;
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const note = 'The hub restarted during this turn';
const first = 'Inspect the first fixture';
const second = 'Inspect the queued fixture';
const cleanups = new Map();

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-restart-'));
  cleanups.set(dir, []);
  t.after(async () => {
    try {
      for (const cleanup of cleanups.get(dir).reverse()) await cleanup();
    } finally {
      cleanups.delete(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return dir;
}

const readState = readHarnessState;
const events = (dir) => fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const byId = (state, id) => state.leads.find((lead) => lead.id === id);

async function until(probe) {
  for (let index = 0; index < 160; index++) {
    const found = await probe();
    if (found) return found;
    await sleep(25);
  }
  throw new Error('Timed out waiting for the recovery fixture');
}

async function request(url, endpoint, body, status = 200) {
  const res = await fetch(url + endpoint, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await res.json();
  assert.equal(res.status, status, JSON.stringify(json).slice(0, 400));
  return json;
}

function fakeClaude(turns, { finish = false } = {}) {
  return (command, args) => {
    assert.equal(command, 'claude');
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => { proc.killed = true; proc.exitCode = 0; };
    proc.stdin.on('data', (data) => {
      const text = JSON.parse(String(data)).message.content[0].text;
      const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
      turns.push({ text, resumed, read: args.includes('plan') });
      const frames = [
        { type: 'system', subtype: 'init', session_id: resumed || 'fake-retained-session' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'partial text' }] } },
        ...(finish ? [{ type: 'result', is_error: false, result: 'fixture complete' }] : []),
      ];
      for (const frame of frames) proc.stdout.write(JSON.stringify(frame) + '\n');
    });
    return proc;
  };
}

async function open(t, dir, { turns = [], finish = false, execMode = 'live-cli' } = {}) {
  const hub = createHarnessServer({
    stateDir: dir, port: 0, execMode,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl: fakeClaude(turns, { finish }),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await hub.close();
  };
  cleanups.get(dir).push(close);
  const { url } = await hub.listen();
  return { url, close, hub, turns };
}

async function newLead(url) {
  const { lead } = await request(url, '/api/leads', {
    name: 'Recovery fixture', provider: 'claude', mode: 'READ', workspace: root,
  }, 201);
  return lead.id;
}

test('one graceful restart retains partial text and the session, then drains the FIFO without duplicate user messages', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir);
  const id = await newLead(original.url);
  const endpoint = `/api/leads/${id}/message`;
  const { assistantMsg } = await request(original.url, endpoint, { text: first, mode: 'READ' });
  await until(() => original.turns.length === 1);
  const queued = await request(original.url, endpoint, { text: second, mode: 'READ' }, 202);
  assert.equal(queued.queued, true);
  assert.equal(queued.position, 1);
  assert.equal(original.turns.length, 1);
  await original.close();

  const stopped = byId(readState(dir), id);
  assert.equal(stopped.status, 'ready');
  const partial = stopped.messages.find((msg) => msg.id === assistantMsg.id);
  assert.match(partial.text, /partial text\n\nThe hub restarted during this turn/);
  assert.equal(partial.streaming, false);
  assert.equal(partial.turnStatus, 'interrupted-by-restart');
  // Steps the restart cut short read as stopped, never ticked done; finished steps keep their tick.
  assert.ok(partial.steps.every((step) => step.status === 'done' || step.status === 'stopped'));
  assert.ok(partial.steps.some((step) => step.status === 'stopped'));
  assert.equal(stopped.pendingTurns, undefined);
  assert.deepEqual(stopped.queue.map(({ text }) => text), [first, second]);
  assert.equal(stopped.queue[0].attempt, 1);
  assert.equal(stopped.queue[1].id, queued.queueId);
  assert.equal(stopped.workers[0].status, 'interrupted');
  assert.equal(readState(dir).board.some((entry) => entry.tag === 'RESTART'), false, 'the board says it once for all leads, when the hub is back');

  const resumed = await open(t, dir, { finish: true });
  const lead = await until(async () => {
    const state = await request(resumed.url, '/api/state');
    const candidate = byId(state, id);
    return resumed.turns.length === 2 && candidate.status === 'ready' && candidate;
  });
  assert.match(resumed.turns[0].text, /Check the current state of the folder first/);
  assert.ok(resumed.turns[0].text.endsWith(first));
  assert.equal(resumed.turns[0].resumed, 'fake-retained-session');
  assert.equal(resumed.turns[0].read, true);
  assert.equal(resumed.turns[1].text, second);
  assert.deepEqual(lead.messages.filter((msg) => msg.role === 'user').map((msg) => msg.text), [first, second]);
  const queuedUserIndex = lead.messages.findIndex((msg) => msg.queueId === queued.queueId);
  assert.ok(queuedUserIndex >= 0);
  assert.equal(lead.messages[queuedUserIndex + 1].text, 'fixture complete');
  assert.equal(lead.messages.filter((msg) => msg.resumedFromMessageId === assistantMsg.id).length, 1);
  await resumed.close();
  assert.equal(byId(readState(dir), id).inflight, undefined);
  assert.equal(events(dir).filter((entry) => entry.type === 'turn_lost_on_restart' && entry.leadId === id).length, 1);
});

test('consecutive crashes never stop a turn: it keeps resuming with growing backoff, and a planned restart resets the streak', async (t) => {
  const dir = temp(t);
  const firstHub = await open(t, dir);
  const id = await newLead(firstHub.url);
  await request(firstHub.url, `/api/leads/${id}/message`, { text: first });
  await until(() => firstHub.turns.length);
  // First crash: the turn is re-queued immediately, with no backoff.
  await firstHub.hub.close({ crashed: true });
  let lead = byId(readState(dir), id);
  assert.equal(lead.queue[0].crashStreak, 1);
  assert.equal(lead.queue[0].notBeforeMs, undefined);

  // Second consecutive crash: the turn still resumes, but now waits ~15s.
  const hub1 = await open(t, dir);
  await until(() => hub1.turns.length);
  await hub1.hub.close({ crashed: true });
  lead = byId(readState(dir), id);
  assert.equal(lead.queue[0].crashStreak, 2);
  const backoff = lead.queue[0].notBeforeMs - Date.now();
  assert.ok(backoff > 10000 && backoff < 20000, `expected ~15s backoff, got ${backoff}`);
  // Simulate the wait elapsing so the next open dispatches.
  const state = readState(dir);
  delete byId(state, id).queue[0].notBeforeMs;
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(state));

  // A planned restart resumes the turn and clears the crash streak.
  const hub2 = await open(t, dir);
  await until(() => hub2.turns.length);
  await hub2.close();
  lead = byId(readState(dir), id);
  assert.equal(lead.queue[0].crashStreak, undefined);
  assert.equal(lead.queue[0].notBeforeMs, undefined);

  // The turn is still queued after a planned restart, so it resumes again.
  const hub3 = await open(t, dir);
  await until(() => hub3.turns.length);
  await hub3.close();

  const final = readState(dir);
  const finalLead = byId(final, id);
  assert.equal(finalLead.messages.filter((m) => m.text?.includes('Automatic retry has ended')).length, 0);
  const boardTexts = final.board.filter((entry) => entry.tag === 'RESTART').map((entry) => entry.text);
  assert.equal(boardTexts.length, 3);
  assert.ok(boardTexts.every((text) => text.endsWith('went on.')), JSON.stringify(boardTexts));
  assert.deepEqual(events(dir).filter((entry) => entry.type === 'turn_lost_on_restart' && entry.leadId === id)
    .map((entry) => [entry.attempt, entry.willResume]),
    [[0, true], [1, true], [2, true], [3, true]]);
});

test('a healthy long-running lead resets its crash counter and always resumes across repeated hub or doctor restarts', async () => {
  const { reconcileRestart, HEALTHY_RUN_RESET_MS } = await import('../server/lib/restart-recovery.mjs');
  const staleStart = new Date(Date.now() - HEALTHY_RUN_RESET_MS - 5000).toISOString();
  const mockState = {
    execMode: 'live-cli',
    resumeOnRestart: true,
    board: [],
    restartEvents: [],
    leads: [{
      id: 'lead-healthy',
      name: 'Healthy Lead',
      provider: 'claude',
      status: 'working',
      messages: [{ id: 'm1', role: 'assistant', streaming: true, text: 'working...' }],
      workers: [],
      queue: [],
      inflight: {
        id: 'q1',
        prompt: 'Finish the task',
        assistantId: 'm1',
        execMode: 'live-cli',
        attempt: 2,
        startedAt: staleStart,
      },
    }],
  };
  reconcileRestart(mockState, 'live-cli');
  assert.equal(mockState.leads[0].queue.length, 1);
  assert.equal(mockState.leads[0].queue[0].attempt, 1);
  assert.equal(mockState.restartEvents.at(-1).willResume, true);
  assert.equal(mockState.restartEvents.at(-1).attempt, 0);
});

test('the setting defaults on, persists off, and leaves an interrupted request available in chat', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir);
  assert.equal((await request(original.url, '/api/settings')).settings.resumeOnRestart, true);
  await request(original.url, '/api/settings', { resumeOnRestart: false });
  const id = await newLead(original.url);
  await request(original.url, `/api/leads/${id}/message`, { text: first });
  await until(() => original.turns.length);
  await original.close();
  const later = await open(t, dir);
  assert.equal((await request(later.url, '/api/settings')).resumeOnRestart, false);
  const lead = byId(await request(later.url, '/api/state'), id);
  assert.equal(lead.status, 'ready');
  assert.match(lead.messages.at(-1).text, /Automatic restart recovery is off/);
  assert.equal(later.turns.length, 0);
});

test('startup repairs legacy streaming and running records on ready leads without changing completed records', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir, { execMode: 'preview' });
  const id = await newLead(original.url);
  await original.close();
  const state = readState(dir);
  const lead = byId(state, id);
  lead.messages.push(
    { id: 'legacy-finished', role: 'assistant', text: 'already finished', streaming: false },
    { id: 'legacy-open', role: 'assistant', text: 'legacy partial', streaming: true, steps: [{ status: 'running' }] },
  );
  lead.workers.push({ id: 'legacy-worker', status: 'running', output: 'legacy worker output' });
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(state));
  const restarted = await open(t, dir, { execMode: 'preview' });
  const next = byId(await request(restarted.url, '/api/state'), id);
  assert.equal(next.status, 'ready');
  assert.equal(next.messages.at(-2).text, 'already finished');
  assert.match(next.messages.at(-1).text, /legacy partial\n\nThe hub restarted/);
  assert.equal(next.messages.at(-1).steps[0].detail, 'interrupted by restart');
  assert.equal(next.workers[0].status, 'interrupted');
  assert.equal(next.workers[0].output, 'legacy worker output');
  assert.equal(restarted.turns.length, 0);
});

test('old state with only the native conversation can recover in the original saved session', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir);
  const id = await newLead(original.url);
  await request(original.url, `/api/leads/${id}/message`, { text: first });
  await until(() => original.turns.length);
  await original.close();
  const state = readState(dir);
  const lead = byId(state, id);
  delete lead.queue;
  lead.status = 'working';
  lead.messages.at(-1).streaming = true;
  lead.messages.at(-1).text = 'legacy text';
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(state));

  const restarted = await open(t, dir, { finish: true });
  await until(() => restarted.turns.length);
  assert.equal(restarted.turns[0].resumed, 'fake-retained-session');
  assert.ok(restarted.turns[0].text.endsWith(first));
});

test('worker dispatch reuses the saved route, retains partial output, and keeps resuming through consecutive crashes', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir);
  const id = await newLead(original.url);
  const { worker } = await request(original.url, `/api/leads/${id}/dispatch-worker`, {
    provider: 'claude', objective: first, mode: 'READ', folder: root,
  }, 201);
  await until(() => original.turns.length);
  await original.hub.close({ crashed: true });

  const lost = byId(readState(dir), id).workers.find((candidate) => candidate.id === worker.id);
  assert.equal(lost.status, 'interrupted');
  assert.equal(lost.output, 'partial text');
  assert.equal(lost.restartDispatch.pending, true);
  assert.equal(lost.restartDispatch.crashStreak, 1);
  assert.equal(lost.restartDispatch.notBeforeMs, undefined);
  let lastResumedId = worker.id;
  for (let round = 0; round < 3; round++) {
    const restarted = await open(t, dir);
    await until(() => restarted.turns.length);
    if (round === 0) {
      assert.match(restarted.turns[0].text, /Check the current state of the folder first/);
      assert.ok(restarted.turns[0].text.endsWith(first));
      assert.equal(restarted.turns[0].read, true);
      assert.equal(restarted.turns[0].resumed, 'fake-retained-session');
    }
    await restarted.hub.close({ crashed: true });
    const retryRow = byId(readState(dir), id).workers.find((candidate) => candidate.resumedFromWorkerId === lastResumedId);
    assert.ok(retryRow);
    assert.equal(retryRow.status, 'interrupted');
    assert.equal(retryRow.restartDispatch.pending, true);
    assert.equal(retryRow.restartDispatch.crashStreak, round + 2);
    lastResumedId = retryRow.id;
    // Consecutive crashes back off, doubling each time (15s, then 30s);
    // simulate the wait elapsing so the next restart can resume immediately.
    const state = readState(dir);
    const row = byId(state, id).workers.find((candidate) => candidate.id === lastResumedId);
    const delta = row.restartDispatch.notBeforeMs - Date.now();
    const expected = 15000 * (2 ** round);
    assert.ok(delta > expected - 5000 && delta < expected + 5000, `expected ~${expected}ms backoff, got ${delta}`);
    delete row.restartDispatch.notBeforeMs;
    fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(state));
  }

  // A planned restart resumes the worker and clears the crash streak.
  const planned = await open(t, dir);
  await until(() => planned.turns.length);
  await planned.close();
  const finalRow = byId(readState(dir), id).workers.find((candidate) => candidate.resumedFromWorkerId === lastResumedId);
  assert.equal(finalRow.status, 'interrupted');
  assert.equal(finalRow.folder, root);
  assert.equal(finalRow.restartDispatch.pending, true);
  assert.equal(finalRow.restartDispatch.crashStreak, undefined);
  assert.equal(finalRow.restartDispatch.notBeforeMs, undefined);
  assert.deepEqual(events(dir).filter((entry) => entry.type === 'worker_lost_on_restart' && entry.leadId === id)
    .map((entry) => [entry.attempt, entry.willResume]),
    [[0, true], [1, true], [2, true], [3, true], [4, true]]);
});

test('an explicit operator stop is never replayed', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir);
  const id = await newLead(original.url);
  await request(original.url, `/api/leads/${id}/message`, { text: first });
  await until(() => original.turns.length);
  await request(original.url, `/api/leads/${id}/interrupt`, {});
  await original.close();
  const restarted = await open(t, dir);
  assert.equal(byId(await request(restarted.url, '/api/state'), id).status, 'ready');
  assert.equal(restarted.turns.length, 0);
});

test('a preview start does not replay a live turn with different semantics', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir);
  const id = await newLead(original.url);
  await request(original.url, `/api/leads/${id}/message`, { text: first });
  await until(() => original.turns.length);
  await original.close();
  const preview = await open(t, dir, { execMode: 'preview' });
  const lead = byId(await request(preview.url, '/api/state'), id);
  assert.equal(lead.status, 'ready');
  assert.equal(lead.messages.filter((m) => m.resumedFromMessageId).length, 0);
  assert.equal(preview.turns.length, 0);
});

test('state ownership and an occupied port both preserve pending work when another hub cannot start', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir);
  const id = await newLead(original.url);
  await request(original.url, `/api/leads/${id}/message`, { text: first });
  await until(() => original.turns.length);
  await original.hub.store.flush();
  const stateFile = path.join(dir, 'harness-state.json');
  const before = fs.readFileSync(stateFile);
  const port = Number(new URL(original.url).port);
  assert.throws(() => createHarnessServer({ stateDir: dir, port, execMode: 'preview' }),
    { code: 'STATE_DIRECTORY_IN_USE' });
  assert.deepEqual(fs.readFileSync(stateFile), before);

  // A separate directory reaches the socket bind. Its interrupted-turn record
  // must survive a failed listen and close without dispatching recovery.
  const copy = temp(t);
  const file = path.join(copy, 'harness-state.json');
  fs.copyFileSync(path.join(dir, 'harness-state.json'), file);
  const initialBytes = fs.readFileSync(file);
  const contender = createHarnessServer({ stateDir: copy, port, execMode: 'preview' });
  try {
    await assert.rejects(contender.listen(), { code: 'EADDRINUSE' });
  } finally {
    await contender.close();
  }
  assert.deepEqual(fs.readFileSync(file), initialBytes);
  const saved = byId(readState(dir), id);
  assert.equal(saved.status, 'working');
  assert.equal(saved.inflight.prompt, first);
});

test('a recovery event already appended before a crash is published only once', async (t) => {
  const dir = temp(t);
  const original = await open(t, dir, { execMode: 'preview' });
  await original.close();
  const saved = readState(dir);
  const event = { type: 'turn_lost_on_restart', restartEventId: 'fixture-event', leadId: 'lead-api' };
  saved.restartEvents = [event];
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(saved));
  fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify(event) + '\n');
  const restarted = await open(t, dir, { execMode: 'preview' });
  await restarted.close();
  assert.equal(events(dir).filter((candidate) => candidate.restartEventId === event.restartEventId).length, 1);
  assert.equal(readState(dir).restartEvents, undefined);
});

test('crash recovery reaps only the exact old CLI group and resumes the saved turn with fake /proc',
  { skip: process.platform !== 'linux' }, async (t) => {
    t.after(installFakeProc());
    const dir = temp(t);
    const previousOwner = process.pid;
    const leader = 900_001;
    const descendant = 900_002;
    const outsider = 900_003;
    const reused = 900_005;
    const entry = (parent, group, startTime) => ({ parent, group, session: group, startTime, command: '/fixture/cli' });
    const original = await open(t, dir);
    const id = await newLead(original.url);
    await request(original.url, `/api/leads/${id}/message`, { text: first });
    await until(() => byId(readState(dir), id).messages.at(-1).text === 'partial text');
    const inflight = byId(readState(dir), id).inflight;
    processes.set(previousOwner, entry(1, previousOwner, '11'));
    processes.set(leader, entry(previousOwner, leader, '12'));
    processes.set(descendant, entry(leader, leader, '13'));
    processes.set(outsider, entry(previousOwner, outsider, '14'));
    processes.set(reused, entry(previousOwner, reused, '16'));
    const journal = createCliProcessJournal(dir);
    for (const pid of [leader, outsider, reused]) {
      const child = Object.assign(new EventEmitter(), { pid });
      journal.track(child, pid === leader ? inflight.id : `unrelated-${pid}`);
    }
    const journalDir = path.join(dir, 'running-clis');
    const records = fs.readdirSync(journalDir).map((file) => path.join(journalDir, file));
    const record = records.map((file) => JSON.parse(fs.readFileSync(file))).find((item) => item.pid === leader);
    assert.equal(record.startTime, readProcessIdentity(leader).startTime);
    assert.equal(record.runId, inflight.id);
    assert.ok((await journal.reap()).every(({ result }) => result === 'owner-still-running'));
    processes.set(outsider, { ...processes.get(outsider), command: '/fixture/reused-executable' });
    processes.set(reused, { ...processes.get(reused), startTime: '17' });
    // Keep the abrupt-crash preimage while closing the fixture's HTTP listener normally.
    const crashed = readState(dir);
    await original.close();
    fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(crashed));
    const oldOwnerPid = 900_004;
    for (const file of records) {
      const saved = JSON.parse(fs.readFileSync(file));
      saved.parent = oldOwnerPid;
      saved.owner.pid = oldOwnerPid;
      fs.writeFileSync(file, JSON.stringify(saved));
    }
    processes.set(previousOwner, entry(1, previousOwner, '15'));
    try {
      const recovered = await open(t, dir, { finish: true });
      await until(() => recovered.turns.length);
      assert.equal(readProcessIdentity(leader), null);
      assert.equal(readProcessIdentity(descendant), null);
      assert.ok(readProcessIdentity(outsider));
      assert.equal(readProcessIdentity(reused)?.startTime, '17');
      assert.ok(signals.some(([pid, signal]) => pid === -leader && signal === 'SIGKILL'));
      const lead = byId(await request(recovered.url, '/api/state'), id);
      assert.match(lead.messages.find((m) => m.turnStatus === 'interrupted-by-restart').text, /partial text/);
      assert.equal(recovered.turns[0]?.resumed, 'fake-retained-session');
      assert.deepEqual(events(dir).filter((event) => event.type === 'orphan_cli_recovery' && event.pid === leader)
        .map((event) => event.result), ['stopped']);
    } finally {
      processes.clear();
    }
  });

const stubSource = `
  const readline = require('node:readline');
  const { spawn } = require('node:child_process');
  const { writeFileSync } = require('node:fs');
  const sub = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(process.argv[1], String(sub.pid));
  readline.createInterface({ input: process.stdin }).once('line', () => {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'crash-thread' }));
    console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'durable partial' }] } }));
  });
  setInterval(() => {}, 1000);
`;

test('SIGKILL recovery stops the journaled CLI group and leaves a command-mismatched process alive',
  { skip: process.platform !== 'linux' }, async (t) => {
    const dir = temp(t);
    const descendantFile = path.join(dir, 'descendant.pid');
    const source = `
      import { spawn } from 'node:child_process';
      import { createHarnessServer } from ${JSON.stringify(serverModule)};
      import { healthyResources } from ${JSON.stringify(resourcesModule)};
      const hub = createHarnessServer({
        readResources: healthyResources,
        port: 0, stateDir: ${JSON.stringify(dir)}, execMode: 'live-cli',
        localLlmUrl: 'http://127.0.0.1:1',
        detectCliOnPath: () => ({ installed: true }),
        spawnImpl: (_command, _args, options) => spawn(process.execPath,
          ['-e', ${JSON.stringify(stubSource)}, ${JSON.stringify(descendantFile)}], { ...options, env: {} }),
      });
      console.log((await hub.listen()).url);
    `;
    const childHub = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
    const owned = new Map([[childHub.pid, readProcessIdentity(childHub.pid)]]);
    cleanups.get(dir).push(() => {
      for (const [pid, identity] of owned) if (identity?.startTime === readProcessIdentity(pid)?.startTime && identity) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    });
    const [stdout] = await once(childHub.stdout, 'data');
    const url = String(stdout).trim();
    const id = await newLead(url);
    await request(url, `/api/leads/${id}/message`, { text: first });
    const file = await until(() => {
      try {
        return fs.readdirSync(path.join(dir, 'running-clis')).find((name) => name.endsWith('.json'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
      }
    });
    const journal = path.join(dir, 'running-clis');
    const record = JSON.parse(fs.readFileSync(path.join(journal, file), 'utf8'));
    owned.set(record.pid, record);
    assert.equal(record.startTime, readProcessIdentity(record.pid).startTime);
    assert.equal(record.command, readProcessIdentity(record.pid).command);
    assert.equal(record.runId, byId(readState(dir), id).inflight.id);
    const descendant = await until(() => fs.existsSync(descendantFile) && Number(fs.readFileSync(descendantFile, 'utf8')));
    owned.set(descendant, readProcessIdentity(descendant));
    await until(() => byId(readState(dir), id).messages.at(-1).text === 'durable partial');

    const outsider = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const identity = readProcessIdentity(outsider.pid);
    assert.ok(identity);
    owned.set(outsider.pid, identity);
    fs.writeFileSync(path.join(journal, '10000000-0000-0000-0000-000000000000.json'),
      JSON.stringify({ ...record, ...identity, runId: 'unrelated-command', parent: record.owner.pid, command: '/not-the-expected-command' }));
    fs.writeFileSync(path.join(journal, '20000000-0000-0000-0000-000000000000.json'),
      JSON.stringify({ ...record, ...identity, runId: 'unrelated-incarnation', parent: record.owner.pid, startTime: '0' }));

    childHub.kill('SIGKILL');
    await once(childHub, 'exit');
    owned.delete(childHub.pid);
    const recovered = await open(t, dir, { finish: true });
    await until(() => !readProcessIdentity(record.pid) && !readProcessIdentity(descendant));
    await until(() => recovered.turns.length);
    owned.delete(record.pid);
    owned.delete(descendant);
    assert.ok(readProcessIdentity(outsider.pid));
    const lead = byId(await request(recovered.url, '/api/state'), id);
    assert.match(lead.messages.find((m) => m.turnStatus === 'interrupted-by-restart').text, /durable partial/);
    assert.equal(recovered.turns[0]?.resumed, 'crash-thread');
    assert.deepEqual(events(dir).filter((event) => event.type === 'orphan_cli_recovery' && event.pid === record.pid)
      .map((event) => event.result), ['stopped']);
  });
