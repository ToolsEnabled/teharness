#!/usr/bin/env node
/**
 * A model server that stops or restarts does not end the work of its leads. Each one waits, says so, and goes on by
 * itself when the server answers again. Waiting costs no model call, a stop by the person ends it for good, and after
 * the server is back its leads start a few at a time.
 *
 * The four cases of 22 December 2026 are here: two leads without a goal, a goal that was paused after three faults, and
 * a goal that was paused because the lead itself had written the word "forbidden".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { cleanup, leadApi, openHub, tempDir, until } from './fixture-local-lead.mjs';
import { modelServer } from './fixture-model-server.mjs';
import { loadTui } from './ui-vm.mjs';
import { findUnrecoveredFailedLead, isPermanentTurnFailure, isTransientTurnFailure, planTransientTurnRetry, RETRIES_START_AGAIN_AFTER_MS } from '../server/lib/failed-turn-recovery.mjs';
import { createServerReturns, WAITING_FOR_OTHERS, WAITING_FOR_SERVER } from '../server/lib/server-return.mjs';

process.env.TEHARNESS_MANAGED_RUNNER = '/nonexistent/te-instance-manager';

const WAIT_MS = 400; // long enough for ten checks of the server
const sse = (row) => `data: ${JSON.stringify(row)}\n\n`;
const says = (res, text) => res.write(sse({ choices: [{ delta: { content: text } }] }));
const begin = (res) => res.writeHead(200, { 'content-type': 'text/event-stream' });
const finish = (res, text) => {
  begin(res);
  says(res, text);
  res.write(sse({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
  res.end('data: [DONE]\n\n');
};
/** The model writes something, and then its server is stopped. */
const breaksOff = (server, text, error = 'server shutting down') => (res) => {
  begin(res);
  says(res, text);
  res.write(sse({ error: { message: error } }), () => { res.end(); void server.stop(); });
};

async function world(t, options = {}) {
  const dir = tempDir(t, 'return');
  const [workspace, stateDir] = ['work', 'state'].map((name) => path.join(dir, name));
  for (const folder of [workspace, stateDir]) fs.mkdirSync(folder);
  const server = await modelServer('glimmer');
  cleanup(t, server.close);
  const open = () => openHub(t, stateDir, workspace, {
    modelServerCheckMs: 30, transientTurnRetryDelaysMs: [20, 20, 20], transportRetryDelaysMs: [5], ...options,
  });
  const hub = await open();
  const added = await hub.api('/api/telogins', { action: 'add_custom_provider', id: 'glimmer', kind: 'api-key', label: 'Glimmer',
    preset: 'local', protocol: 'openai', baseUrl: server.url, model: 'muse-glimmer-1.5-30b' });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  const newLead = async (name = 'Researcher') => {
    const { status, json } = await hub.api('/api/leads', { name, provider: 'custom', customProviderId: 'glimmer', mode: 'ACT', workspace });
    assert.ok(status < 300, JSON.stringify(json));
    return leadApi(hub, json.lead.id);
  };
  return { hub, server, open, newLead };
}

const row = async (hub, lead) => (await hub.api('/api/state')).json.leads.find((one) => one.id === lead.id);
const send = async (hub, lead, text) => {
  const { status, json } = await hub.api(`/api/leads/${lead.id}/message`, { text, mode: 'ACT' });
  assert.ok(status < 300, JSON.stringify(json));
};
const waiting = (hub, lead) => until(async () => {
  const now = await row(hub, lead);
  return now.queue?.previews?.[0]?.statusLine === WAITING_FOR_SERVER ? now : null;
}, 'the lead waits for its server');
const replied = (hub, lead, text) => until(async () => {
  const now = await row(hub, lead);
  return now.status !== 'working' && now.messages.some((m) => m.role === 'assistant' && !m.streaming && !m.turnFailed && m.text.includes(text)) ? now : null;
}, `the reply "${text}"`);

for (const name of ['Quantizing', 'Trading']) {
  test(`${name}: a lead without a goal goes on when its server is back`, async (t) => {
    const { hub, server, newLead } = await world(t);
    const lead = await newLead(name);
    server.reply = breaksOff(server, 'I read the rules and the state first.');
    await send(hub, lead, 'Go on with the list.');
    const held = await waiting(hub, lead);
    assert.equal(held.startsAgain, true);
    assert.equal(held.messages.at(-1).errorNote, 'server shutting down');
    server.reply = (res) => finish(res, 'The list is done.');
    await sleep(WAIT_MS);
    assert.equal(server.requests.length, 1, 'no model call while the server is away');
    await server.start();
    const done = await replied(hub, lead, 'The list is done.');
    assert.equal(server.requests.length, 2);
    assert.equal(done.messages.filter((m) => m.role === 'user').length, 1, 'the request is there once');
    assert.equal(done.queue.count, 0);
    assert.equal(done.startsAgain, undefined);
  });
}

test('a server that loads its model answers, but is not ready: nothing is sent to it before it is', async (t) => {
  const { hub, server, newLead } = await world(t);
  const lead = await newLead();
  const health = structuredClone(server.answers['/health']);
  server.answers['/health'] = { status: 503, body: { ok: false } };
  server.reply = (res) => {
    begin(res);
    says(res, 'First part.');
    res.end(sse({ error: { message: 'server shutting down' } }));
  };
  await send(hub, lead, 'Go on.');
  await waiting(hub, lead);
  server.reply = (res) => finish(res, 'Second part.');
  await sleep(WAIT_MS);
  assert.equal(server.requests.length, 1);
  server.answers['/health'] = health;
  await replied(hub, lead, 'Second part.');
  assert.equal(server.requests.length, 2);
});

test('Prover: a goal is still active after its server stopped three times', async (t) => {
  const { hub, server, newLead } = await world(t);
  const lead = await newLead();
  let stops = 0;
  server.reply = (res) => {
    if (stops === 3) return finish(res, 'Proved.\n<!-- GOAL_ACHIEVED -->');
    stops += 1;
    return breaksOff(server, `Part ${stops} of the proof.`)(res);
  };
  await hub.api(`/api/leads/${lead.id}/goal`, { command: '/goal --harness Prove it' });
  for (let stop = 1; stop <= 3; stop += 1) {
    await until(() => stops === stop, `stop ${stop}`);
    const held = await waiting(hub, lead);
    assert.equal(held.goal.status, 'active');
    await server.start();
  }
  await until(async () => (await row(hub, lead)).goal.status === 'achieved', 'the goal is achieved');
  assert.equal(server.requests.length, 4);
});

test('Prover 2: "forbidden" in the lead\'s own words is not the fault', async (t) => {
  const { hub, server, newLead } = await world(t);
  const lead = await newLead();
  server.reply = breaksOff(server, 'The forbidden words form a regular language. HTTP 403 is only an example here.',
    'Upstream SSE stream terminated unexpectedly before completion.');
  await hub.api(`/api/leads/${lead.id}/goal`, { command: '/goal --harness Prove it' });
  assert.equal((await waiting(hub, lead)).goal.status, 'active');
  server.reply = (res) => finish(res, 'Proved.\n<!-- GOAL_ACHIEVED -->');
  await server.start();
  await until(async () => (await row(hub, lead)).goal.status === 'achieved', 'the goal is achieved');
});

test('a stop by the person ends the wait for good', async (t) => {
  for (const [how, stop] of [
    ['Stop', (hub, lead) => hub.api(`/api/leads/${lead.id}/interrupt`, { reason: 'Stopped by the person' })],
    ['Clear the queue', (hub, lead) => hub.api(`/api/leads/${lead.id}/queue/clear`, {})],
    ['Take it out of the queue', async (hub, lead) => {
      const [item] = (await hub.api(`/api/leads/${lead.id}/queue`)).json.items;
      return hub.api(`/api/leads/${lead.id}/queue/${item.id}`, undefined, { method: 'DELETE' });
    }],
  ]) {
    const { hub, server, newLead } = await world(t);
    const lead = await newLead();
    server.reply = breaksOff(server, 'I start.');
    await send(hub, lead, 'Go on.');
    await waiting(hub, lead);
    const { status, json } = await stop(hub, lead);
    assert.equal(status, 200, how);
    if (how === 'Stop') assert.equal(json.interrupted, true);
    server.reply = (res) => finish(res, 'Not wanted.');
    await server.start();
    await hub.api('/api/doctor/diagnose', {});
    await sleep(WAIT_MS);
    const now = await row(hub, lead);
    assert.equal(server.requests.length, 1, how);
    assert.equal(now.queue.count, 0, how);
    assert.equal(findUnrecoveredFailedLead(hub.live().leads.find((one) => one.id === lead.id)), null, `${how}: the doctor leaves it`);
    server.reply = (res) => finish(res, 'Here again.');
    await send(hub, lead, 'Go on now.');
    await replied(hub, lead, 'Here again.');
    await hub.close();
  }
});

test('a server that answers and still fails is not asked again and again', async (t) => {
  const { hub, server, newLead } = await world(t, { transportRetryDelaysMs: [5, 5] });
  const lead = await newLead();
  server.reply = (res) => res.destroy();
  await send(hub, lead, 'Go on.');
  const failed = await until(async () => {
    const now = await row(hub, lead);
    return now.status !== 'working' && now.messages.at(-1).turnFailed ? now : null;
  }, 'the turn has failed');
  await hub.api('/api/doctor/diagnose', {});
  await sleep(WAIT_MS);
  assert.equal(server.requests.length, 3, 'only the turn with its own two retries');
  assert.equal(failed.startsAgain, undefined);
  assert.equal((await row(hub, lead)).queue.count, 0);
});

test('a stop counts while the hub still asks whether the server is away', async (t) => {
  let asking = null;
  let answer;
  const { hub, server, newLead } = await world(t, {
    fetchImpl: async (url, init) => {
      if (asking && (init?.method || 'GET') === 'GET') { asking(); await new Promise((resolve) => { answer = resolve; }); }
      return fetch(url, init);
    },
  });
  const lead = await newLead();
  server.reply = breaksOff(server, 'I start.');
  const asked = new Promise((resolve) => { asking = resolve; });
  await send(hub, lead, 'Go on.');
  await asked;
  await until(() => server.requests.length === 1, 'the server got the request');
  assert.equal((await hub.api(`/api/leads/${lead.id}/interrupt`, { reason: 'Stopped by the person' })).status, 200);
  asking = null;
  answer();
  await server.start();
  await sleep(WAIT_MS);
  const now = await row(hub, lead);
  assert.equal(server.requests.length, 1);
  assert.equal(now.status === 'working' || now.queue.count > 0, false);
});

test('/pause ends the wait, and /unpause goes on with it', async (t) => {
  const { hub, server, newLead } = await world(t);
  const lead = await newLead();
  server.reply = breaksOff(server, 'I start.');
  await send(hub, lead, 'Go on.');
  await waiting(hub, lead);
  await hub.api(`/api/leads/${lead.id}/message`, { text: '/pause' }, { headers: { 'x-teharness-client': 'terminal' } });
  await until(async () => (await row(hub, lead)).paused && !(await row(hub, lead)).paused.stopping, 'paused');
  server.reply = (res) => finish(res, 'Done.');
  await server.start();
  const asked = server.asked.length;
  await sleep(WAIT_MS);
  assert.equal(server.requests.length, 1);
  assert.equal(server.asked.length, asked, 'a paused lead does not ask the server either');
  await hub.api(`/api/leads/${lead.id}/message`, { text: '/unpause' }, { headers: { 'x-teharness-client': 'terminal' } });
  await replied(hub, lead, 'Done.');
});

test('eight leads: the server gets two conversations at a time when it is back', async (t) => {
  const { hub, server, newLead } = await world(t);
  const leads = [];
  for (let i = 1; i <= 8; i += 1) leads.push(await newLead(`Lead ${i}`));
  const running = [];
  server.reply = (res) => { begin(res); says(res, 'I start.'); running.push(res); };
  for (const lead of leads) await send(hub, lead, 'Go on.');
  await until(() => running.length === 8, 'all eight run');
  for (const res of running) res.write(sse({ error: { message: 'server shutting down' } }));
  await server.stop();
  for (const lead of leads) await waiting(hub, lead);
  let reading = 0;
  let most = 0;
  server.reply = async (res) => {
    most = Math.max(most, reading += 1);
    await sleep(60);
    reading -= 1;
    finish(res, 'Done.');
  };
  await server.start();
  for (const lead of leads) await replied(hub, lead, 'Done.');
  assert.equal(server.requests.length, 16);
  assert.ok(most <= 2, `${most} conversations were read at the same time`);
});

test('a lead that waits still waits after a restart of the hub', async (t) => {
  const { hub, server, open, newLead } = await world(t);
  const lead = await newLead();
  server.reply = breaksOff(server, 'I start.');
  await send(hub, lead, 'Go on.');
  await waiting(hub, lead);
  await hub.close();
  const again = await open();
  await waiting(again, lead);
  assert.equal(server.requests.length, 1);
  server.reply = (res) => finish(res, 'Done.');
  await server.start();
  const now = await replied(again, lead, 'Done.');
  assert.equal(now.messages.filter((m) => m.role === 'user' && m.text === 'Go on.').length, 1);
});

test('a lead that is moved to another agent does not wait for the server any more', async (t) => {
  const { hub, server, newLead } = await world(t);
  const other = await modelServer('llamacpp', { reply: 'Done over here.' });
  cleanup(t, other.close);
  const lead = await newLead();
  server.reply = breaksOff(server, 'I start.');
  await send(hub, lead, 'Go on.');
  await waiting(hub, lead);
  const added = await hub.api('/api/telogins', { action: 'add_custom_provider', id: 'other', kind: 'api-key', label: 'Other',
    preset: 'local', protocol: 'openai', baseUrl: other.url, model: 'any' });
  assert.ok(added.status < 300, JSON.stringify(added.json));
  const switched = await hub.api(`/api/leads/${lead.id}`, { provider: 'custom', customProviderId: 'other' }, { method: 'PATCH' });
  assert.ok(switched.status < 300, JSON.stringify(switched.json).slice(0, 300));
  await replied(hub, lead, 'Done over here.');
  assert.equal(server.requests.length, 1);
});

test('only the error itself is judged', () => {
  const failed = (words, error) => `${words}\n\n**Local Model (Muse) failed:** ${error}`;
  for (const [text, permanent, passing] of [
    [failed('All good.', 'server shutting down'), false, true],
    [failed('The word is forbidden, unauthorized even.', 'server shutting down'), false, true],
    [failed('The stream is terminated by a newline.', 'HTTP 401: invalid_api_key'), true, false],
    [failed('**Local Model (Old) failed:** fetch failed', 'model x not found'), true, false],
    ['fetch failed', false, true],
    ['HTTP 403 forbidden', true, false],
  ]) {
    assert.equal(isPermanentTurnFailure({ errorCode: 'custom_api_failed', text }), permanent, text);
    assert.equal(isTransientTurnFailure({ errorCode: 'custom_api_failed', text }), passing, text);
    const note = text.split('failed:** ').at(-1);
    assert.equal(isPermanentTurnFailure({ errorCode: 'custom_api_failed', fallbackNote: note, text }), permanent, `${text} with its note`);
    const lead = { id: 'l', messages: [{ id: 'm', role: 'assistant', turnFailed: true, completedAt: new Date().toISOString(), text }] };
    assert.equal(findUnrecoveredFailedLead(lead).recoverable, passing, `${text} for the doctor`);
  }
  for (const error of ['The server is restarting', 'Loading model', 'model is still loading', 'engine is stopping']) {
    assert.equal(isTransientTurnFailure({ fallbackNote: error }), true, error);
  }
});

test('a fault after a long turn gets all its retries again', () => {
  const nowMs = Date.now();
  const plan = (ranMs, extra) => planTransientTurnRetry({ lead: {}, assistantMsg: { id: 'm' }, fallbackNote: 'server shutting down', nowMs,
    turn: { prompt: 'x', transientRetryCount: 3, startedAt: new Date(nowMs - ranMs).toISOString() }, ...extra });
  assert.equal(plan(1000).shouldRetry, false);
  assert.equal(plan(RETRIES_START_AGAIN_AFTER_MS + 1).nextAttempt, 1);
  assert.equal(plan(RETRIES_START_AGAIN_AFTER_MS + 1, { exhaustedInTurnRetries: true }).shouldRetry, false);
  assert.equal(plan(RETRIES_START_AGAIN_AFTER_MS + 1, { exhaustedInTurnRetries: true, onServer: true }).shouldRetry, false, 'a server that answers and still fails is not tried again and again');
  assert.equal(plan(RETRIES_START_AGAIN_AFTER_MS + 1, { onServer: true }).queueItem.waitsForServer, true);
});

test('a lead that never says anything does not keep the others waiting', async () => {
  let at = 0;
  const returns = createServerReturns({ read: async () => ({ answers: true, loading: false }), atOnce: 1, loadMs: 100, now: () => at });
  assert.equal(await returns.ask('one', 'http://127.0.0.1:1/v1'), null);
  assert.equal(await returns.ask('two', 'http://localhost:1'), WAITING_FOR_OTHERS);
  assert.equal(await returns.ask('three', 'http://127.0.0.1:2'), null, 'another server has its own places');
  at = 101;
  assert.equal(await returns.ask('two', 'http://127.0.0.1:1'), null);
  assert.equal(returns.loaded('two'), true);
  assert.equal(returns.loaded('two'), false);
});

test('the terminal says what the lead waits for, and its stop ends the wait', async (t) => {
  const { hub, server, newLead } = await world(t);
  const lead = await newLead();
  const other = await newLead('Writer');
  server.reply = breaksOff(server, 'I start.');
  await send(hub, lead, 'Go on.');
  await waiting(hub, lead);
  const posts = [];
  const tui = loadTui({ fetch: async (url, init) => {
    if (init?.method === 'POST') posts.push(String(url).replace(/^https?:\/\/[^/]+/, ''));
    return { ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true, interrupted: true }) };
  } });
  tui.applyHubState((await hub.api('/api/state')).json);
  Object.assign(tui.ui, { connected: true, view: 'leads' });
  Object.assign(tui.ui.server, { activeLeadId: lead.id, sideLeadIds: [], sideChatsExplicit: true });
  const screen = () => tui.stripAnsi(tui.buildFrame(150, 46).join('\n'));
  assert.match(screen(), /Queued 1 · Go on\. · Waiting for the model server/);
  assert.match(screen(), /■ Stop/);
  // The same lead in the side chat, beside another one.
  Object.assign(tui.ui.server, { activeLeadId: other.id, sideLeadIds: [lead.id] });
  assert.match(screen(), /SIDE CHAT[\s\S]*│ +Waiting for the model server/);
  Object.assign(tui.ui.server, { activeLeadId: lead.id, sideLeadIds: [] });
  tui.handleKey('', { name: 'escape', sequence: '\x1b' });
  await until(() => posts.includes(`/api/leads/${lead.id}/interrupt`), 'the stop reaches the hub');
});
