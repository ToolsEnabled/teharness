#!/usr/bin/env node
/**
 * /pause stops a lead at once, in the middle of whatever it does, and nothing starts it again before /unpause. Then it
 * goes on where it was: the cut turn, its workers, its goals, loops and schedules, and what was typed meanwhile in order.
 *
 * Every test has its own hub, state folder and account folder, and a played model or program.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { busyAgyLead } from './fixture-agy-program.mjs';
import { addClaude, claudeProcesses } from './fixture-claude-worker.mjs';
import { busyCliLead } from './fixture-cli-programs.mjs';
import { busyLead, cleanup, fixture, leadApi, openHub, tempDir, until, userRows } from './fixture-local-lead.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { readHarnessState } from './fixture-state-path.mjs';
import { loadTui } from './ui-vm.mjs';
import { runningTools } from '../server/lib/lead-pause.mjs';
import { REMOTE_HEARTBEAT } from '../server/lib/remote-lease.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { RUN_TOKEN_HEADER } from '../server/lib/worker-delegation.mjs';

const BY_HAND = { 'x-teharness-client': 'terminal' };
const TASK = 'Paint the house.';
const HINT = 'Paused. Will be read after /unpause';
// Several times the interval of the hub's sweeps (100 ms) and of the short timers used here.
const A_WHILE = 1500;

const command = (ctx, text, headers = BY_HAND, body = {}) => ctx.hub.api(`/api/leads/${ctx.lead.id}/message`, { text, busyAction: 'steer', ...body }, { headers });
async function pause(ctx) {
  const { status, json } = await command(ctx, '/pause');
  assert.equal(status, 200, JSON.stringify(json).slice(0, 300));
  assert.equal(json.action, 'pause', JSON.stringify(json).slice(0, 300));
  return json;
}
async function unpause(ctx) {
  const { status, json } = await command(ctx, '/unpause');
  assert.deepEqual([status, json.action, json.changed], [200, 'unpause', true], JSON.stringify(json).slice(0, 300));
  return json;
}
const inMemory = ({ hub, lead }) => hub.live().leads.find((entry) => entry.id === lead.id);
const past = () => new Date(Date.now() - 60_000).toISOString();
const texts = (call) => call.users ?? call.texts;
const count = (call, text) => texts(call).filter((entry) => entry.includes(text)).length;
const order = (call, words) => words.map((word) => texts(call).join('\n').lastIndexOf(word));
const ascending = (list) => list.every((value, i) => value >= 0 && (!i || value > list[i - 1]));

// ── The running turn ─────────────────────────────────────────────────────────

const OPEN = {
  'A local model': async (t) => { const ctx = await busyLead(t); return { ...ctx, requests: ctx.model.calls, request: ctx.model.call }; },
  Antigravity: async (t) => { const ctx = await busyAgyLead(t); return { ...ctx, requests: ctx.program.requests, request: ctx.program.request }; },
  ...Object.fromEntries(Object.entries({ codex: 'Codex', claude: 'Claude Code', grok: 'Grok' }).map(([kind, name]) => [name, async (t) => {
    const ctx = await busyCliLead(t, kind);
    return { ...ctx, requests: ctx.program.requests, request: ctx.program.request };
  }])),
};

for (const [name, open] of Object.entries(OPEN)) {
  test(`${name}: /pause stops the turn at once, nothing starts it, and /unpause goes on with it once`, async (t) => {
    const ctx = await open(t);
    const { lead, second, requests, request } = ctx;
    const started = performance.now();
    const answer = await pause(ctx);
    assert.ok(performance.now() - started < 5000, 'at once');
    assert.equal(answer.message, 'Paused. /unpause to go on.');
    const view = await lead.view();
    assert.notEqual(view.status, 'working');
    assert.ok(view.paused?.at && !view.paused.stopping && !view.paused.unconfirmed);

    for (const [text, busyAction] of [['Use green paint.', 'steer'], ['Use blue paint.', 'queue']]) {
      await command(ctx, text, BY_HAND, { busyAction });
    }
    await sleep(A_WHILE);
    assert.equal(requests.length, 2, 'the model is not asked while paused');
    const waiting = (await lead.view()).queue;
    assert.equal(waiting.count, 3);
    assert.deepEqual(waiting.previews.map((item) => item.statusLine), ['Paused. Goes on after /unpause', HINT, HINT]);

    await unpause(ctx);
    const third = await request(2);
    assert.equal(count(third, 'The user paused you and has now told you to go on.'), 1);
    assert.ok(texts(third).join('\n').includes(TASK));
    assert.equal(requests.length, 3);
    const heard = [third];
    const auto = (later) => { heard.push(later); later.says('Done with that.'); };
    if (ctx.model) ctx.model.auto = auto; else ctx.program.auto = auto;
    third.says('The house is white.');
    await lead.idle();
    const all = heard.at(-1);
    assert.ok(ascending(order(all, ['The user paused you', 'Use green paint.', 'Use blue paint.'])), JSON.stringify(texts(all)).slice(0, 1500));
    const rows = await lead.rows();
    for (const text of [TASK, 'Use green paint.', 'Use blue paint.']) assert.equal(userRows(rows, text).length, 1, text);
    assert.equal((await lead.view()).paused, undefined);
    assert.ok(second);
  });
}

test('a running command is stopped for real; the person and later the lead are told', async (t) => {
  const ctx = await fixture(t);
  const { lead, model, workspace } = ctx;
  await lead.send(TASK);
  (await model.call(0)).runs('echo $$ > pid; sleep 300; echo late > late', 'I run the long test.');
  const pid = await until(() => { try { return Number(fs.readFileSync(path.join(workspace, 'pid'), 'utf8')) || null; } catch { return null; } }, 'the command to run');
  const { message } = await pause(ctx);
  assert.match(message, /^Paused\. \/unpause to go on\. Was still running and is lost: run_command: .*sleep 300/);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the command to be gone', 5000);
  await unpause(ctx);
  const next = await model.call(1);
  assert.match(next.users.at(-1), /stopped without a result; run them again if you still need them:\n- .*sleep 300/);
  assert.equal(fs.existsSync(path.join(workspace, 'late')), false);
  next.says('Done.');
  await lead.idle();
});

test('a command that went on in the background for a steer is stopped too', async (t) => {
  const ctx = await busyLead(t, { options: { midTurnTimes: { cutAfterMs: 1_500, cutPauseMs: 4_000, writingMs: 3_000, flowMs: 1_000, toolGraceMs: 300, firstOutputMs: 1_500 } } });
  const { lead, model, second, workspace } = ctx;
  second.runs('echo $$ > pid; sleep 300');
  const pid = await until(() => { try { return Number(fs.readFileSync(path.join(workspace, 'pid'), 'utf8')) || null; } catch { return null; } }, 'the command to run');
  await command(ctx, 'Use blue paint.');
  await model.call(2);
  process.kill(pid, 0);
  const { message } = await pause(ctx);
  assert.match(message, /is lost: .*sleep 300/);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the command to be gone', 5000);
  await unpause(ctx);
  const next = await model.call(3);
  assert.equal(count(next, 'run them again if you still need them:\n- '), 1);
  assert.equal(userRows(await lead.rows(), 'Use blue paint.').length, 1);
  next.says('Done.');
  await lead.idle();
});

test('Grok and Antigravity call the tools of a server through one of their own; the person reads the real one', () => {
  const running = (name, input) => runningTools([{ toolEvents: [{ status: 'running', name, input }] }]);
  assert.deepEqual(running('use_tool', JSON.stringify({ tool_name: 'tesolo__run_command', tool_input: { command: 'npm test' } })), ['run_command: npm test']);
  assert.deepEqual(running('call_mcp_tool', JSON.stringify({ Arguments: { command: 'npm test' }, ServerName: 'tesolo', ToolName: 'run_command' })), ['run_command: npm test']);
  assert.deepEqual(running('use_tool', '{"tool_name":"tesolo__run_co'), ['use_tool: {"tool_name":"tesolo__run_co']);
  assert.deepEqual(running('run_command', JSON.stringify({ CommandLine: 'npm test', Cwd: '/home/user/work' })), ['run_command: npm test']);
  assert.deepEqual(running('call_mcp_tool', JSON.stringify({ Arguments: { CommandLine: 'npm test' }, ToolName: 'run_command' })), ['run_command: npm test']);
  assert.deepEqual(running('Bash', 'npm test'), ['Bash: npm test']);
  assert.deepEqual(running('view_file', '{"AbsolutePath":"a.txt"}'), ['view_file: {"AbsolutePath":"a.txt"}']);
});

test('a turn that has just ended is not started again', async (t) => {
  const ctx = await busyLead(t);
  ctx.second.says('The house is white.');
  await ctx.lead.idle();
  assert.equal((await pause(ctx)).message, 'Paused. /unpause to go on.');
  await unpause(ctx);
  await sleep(A_WHILE);
  assert.equal(ctx.model.calls.length, 2);
});

test('it can be paused and unpaused many times in one turn', async (t) => {
  const ctx = await busyLead(t);
  for (let i = 0; i < 7; i += 1) {
    await pause(ctx);
    await unpause(ctx);
    await ctx.model.call(2 + i);
  }
  ctx.model.calls.at(-1).says('The house is white.');
  await ctx.lead.idle();
  const rows = await ctx.lead.rows();
  assert.equal(userRows(rows, TASK).length, 1);
  assert.match(rows.at(-1).text, /The house is white\.$/);
});

// ── What could wake it ───────────────────────────────────────────────────────

const PLANS = {
  goal: { route: 'goal', field: 'goal', command: '/goal Paint the whole house.' },
  loop: { route: 'loop', field: 'loop', command: '/loop 10s 50t Look at the paint.', due: (plan) => { if (plan.nextFireAt) plan.nextFireAt = past(); } },
  scheduler: { route: 'scheduler', field: 'scheduler', command: '/scheduler Paint the whole house.', wake: '\n<!-- SCHEDULER_WAKE: 20m | look at the paint -->', due: (plan) => { plan.nextWakeAt = past(); } },
  hillclimb: { route: 'hillclimb', field: 'hillclimb', command: '/hillclimb Paint it better and better.' },
  monitor: { route: 'monitor', field: 'hillclimb', command: '/monitor 5m watch the paint' },
  'task-owner': { route: 'task-owner', field: 'ownerPlan', command: '/task-owner Own the paint of the house' },
};

for (const [name, plan] of Object.entries(PLANS)) {
  test(`${name}: does not wake a paused lead, and goes on by itself after /unpause`, async (t) => {
    const ctx = await fixture(t);
    const { hub, lead, model } = ctx;
    const started = await hub.api(`/api/leads/${lead.id}/${plan.route}`, { command: plan.command }, { headers: BY_HAND });
    assert.ok(started.status < 300, JSON.stringify(started.json).slice(0, 300));
    await model.call(0);
    await pause(ctx);
    const before = structuredClone(inMemory(ctx)[plan.field]);
    plan.due?.(inMemory(ctx)[plan.field]);
    await sleep(A_WHILE);
    assert.equal(model.calls.length, 1, 'no turn while paused');
    assert.equal(inMemory(ctx)[plan.field].status, before.status);
    assert.ok(['active', 'planning'].includes(before.status), before.status);
    await unpause(ctx);
    (await model.call(1)).says(`I go on.${plan.wake || ''}`);
    await until(() => ['goal', 'hillclimb'].includes(name) ? model.calls.length >= 3 : true, 'the next round');
    await sleep(plan.wake ? A_WHILE : 0);
    if (plan.wake) assert.equal(model.calls.length, 2, 'a wake time that passed fires once');
    assert.ok(['active', 'planning'].includes(inMemory(ctx)[plan.field].status));
  });
}

test('a wake time that passed during the pause of an idle lead fires once', async (t) => {
  const ctx = await fixture(t);
  const { hub, lead, model } = ctx;
  await hub.api(`/api/leads/${lead.id}/scheduler`, { command: '/scheduler Paint the whole house.' }, { headers: BY_HAND });
  (await model.call(0)).says('Later.\n<!-- SCHEDULER_WAKE: 20m | look at the paint -->');
  await lead.idle();
  await hub.api(`/api/leads/${lead.id}/delay`, { command: '/delay 20 Check the door.' }, { headers: BY_HAND });
  await pause(ctx);
  inMemory(ctx).scheduler.nextWakeAt = past();
  inMemory(ctx).delay.fireAt = past();
  await sleep(A_WHILE);
  assert.equal(model.calls.length, 1);
  model.auto = (call) => call.says(texts(call).at(-1).includes('Check the door.') ? 'The door is shut.' : 'Looked.\n<!-- SCHEDULER_WAKE: 20m | again -->');
  await unpause(ctx);
  await sleep(4000);
  assert.deepEqual([model.calls.length, inMemory(ctx).delay.status, inMemory(ctx).scheduler.status], [3, 'fired', 'active']);
  await lead.idle();
  await sleep(A_WHILE);
  assert.equal(model.calls.length, 3, 'one turn for the schedule and one for the delay');
});

test('a goal that was paused before stays paused', async (t) => {
  const ctx = await fixture(t);
  const { hub, lead, model } = ctx;
  await hub.api(`/api/leads/${lead.id}/goal`, { command: '/goal Paint the whole house.' }, { headers: BY_HAND });
  await model.call(0);
  await hub.api(`/api/leads/${lead.id}/goal`, { command: '/goal pause' }, { headers: BY_HAND });
  await lead.idle();
  const { length } = model.calls;
  await pause(ctx);
  await unpause(ctx);
  await sleep(A_WHILE);
  assert.equal(model.calls.length, length);
  assert.equal(inMemory(ctx).goal.status, 'paused');
});

test('time spent paused does not count towards a time limit', async (t) => {
  const ctx = await fixture(t);
  const { hub, lead, model } = ctx;
  await hub.api(`/api/leads/${lead.id}/scheduler`, { command: '/scheduler 60m Paint the whole house.' }, { headers: BY_HAND });
  await model.call(0);
  await pause(ctx);
  const saved = inMemory(ctx);
  assert.ok(saved.scheduler.deadlineAt, JSON.stringify(saved.scheduler));
  // As if the pause had begun two hours ago, with 30 minutes left.
  const pausedAt = Date.now() - 2 * 3_600_000;
  saved.paused.at = new Date(pausedAt).toISOString();
  saved.scheduler.createdAt = new Date(pausedAt - 1_800_000).toISOString();
  saved.scheduler.deadlineAt = new Date(pausedAt + 1_800_000).toISOString();
  await sleep(A_WHILE);
  assert.equal(saved.scheduler.status, 'active', 'the limit does not run out during the pause');
  await unpause(ctx);
  await model.call(1);
  const left = (Date.parse(inMemory(ctx).scheduler.deadlineAt) - Date.now()) / 60_000;
  assert.ok(left > 29 && left <= 30.1, `${left} minutes left`);
});

// ── Workers ──────────────────────────────────────────────────────────────────

async function withWorkers(t, options = {}) {
  const claude = claudeProcesses();
  const ctx = await busyLead(t, { command: 'printf %s "$TEHARNESS_RUN_TOKEN" > token', options: { spawnImpl: claude.spawnImpl, ...options } });
  await addClaude(ctx.hub, ctx.dir);
  const fleet = await ctx.hub.api('/api/settings', { fleetMode: 'normal', fleetCustomLimit: 6 });
  assert.ok(fleet.status < 300, JSON.stringify(fleet.json).slice(0, 300));
  const tokenOf = () => ({ [RUN_TOKEN_HEADER]: fs.readFileSync(path.join(ctx.workspace, 'token'), 'utf8') });
  const worker = async (task) => {
    const started = await ctx.hub.api(`/api/leads/${ctx.lead.id}/worker-command`, { task, provider: 'claude' }, { headers: tokenOf() });
    assert.equal(started.status, 201, JSON.stringify(started.json).slice(0, 300));
    const job = await until(() => claude.jobs.find((row) => row.prompt.includes(task)), 'the worker to start');
    return { id: started.json.worker.id, job };
  };
  return { ...ctx, claude, worker, tokenOf };
}
const workerOf = (ctx, id) => inMemory(ctx).workers.find((row) => row.id === id);

test('its workers stop and go on with it; those of another lead are not touched', async (t) => {
  const ctx = await withWorkers(t);
  const { hub, claude, workspace } = ctx;
  const mine = await ctx.worker('Count the windows');
  const made = await hub.api('/api/leads', { name: 'Other lead', provider: 'custom', customProviderId: 'local-fixture', model: 'fixture-model', mode: 'ACT', workspace });
  const other = { ...ctx, lead: leadApi(hub, made.json.lead.id) };
  await other.lead.send('Clean the garden.');
  const garden = await ctx.model.call(2);
  garden.runs('printf %s "$TEHARNESS_RUN_TOKEN" > other-token');
  await ctx.model.call(3);
  const theirs = await hub.api(`/api/leads/${other.lead.id}/worker-command`, { task: 'Count the trees', provider: 'claude' },
    { headers: { [RUN_TOKEN_HEADER]: fs.readFileSync(path.join(workspace, 'other-token'), 'utf8') } });
  assert.equal(theirs.status, 201, JSON.stringify(theirs.json).slice(0, 300));
  await until(() => claude.jobs.length === 2, 'both workers');

  const token = ctx.tokenOf();
  assert.equal((await pause(ctx)).message, 'Paused. /unpause to go on.');
  assert.equal(workerOf(ctx, mine.id).status, 'interrupted');
  assert.notEqual((await hub.api(`/api/leads/${ctx.lead.id}/worker-command`, { task: 'Count the doors', provider: 'claude' }, { headers: token })).status, 201);
  await sleep(A_WHILE);
  assert.equal(claude.jobs.length, 2, 'nothing starts while paused');
  assert.equal(inMemory(other).workers.find((row) => row.id === theirs.json.worker.id).status, 'running');
  assert.equal((await other.lead.view()).status, 'working');

  await unpause(ctx);
  const again = await until(() => claude.jobs[2], 'the worker to go on');
  assert.match(again.prompt, /The user paused you and has now told you to go on\.[^]*Count the windows/);
  await sleep(A_WHILE);
  assert.equal(claude.jobs.length, 3, 'once');
  again.finish('There are 14 windows.');
  await until(() => inMemory(ctx).workers.some((row) => row.status === 'done'), 'the worker to finish');
});

test('a worker that could not go on later is stopped for good, as when the lead is closed', async (t) => {
  const ctx = await withWorkers(t);
  const { id } = await ctx.worker('Count the windows');
  delete workerOf(ctx, id).restartDispatch;
  assert.equal((await pause(ctx)).message, 'Paused. /unpause to go on. 1 worker cannot go on later and was stopped for good.');
  assert.notEqual(workerOf(ctx, id).status, 'running');
  await sleep(A_WHILE);
  assert.equal(ctx.claude.jobs.length, 1);
});

test('the result of a worker that came before the pause waits for /unpause', async (t) => {
  const ctx = await withWorkers(t);
  const { job } = await ctx.worker('Count the windows');
  job.finish('There are 14 windows.');
  await until(() => inMemory(ctx).queue?.length, 'the result to arrive');
  await pause(ctx);
  await sleep(A_WHILE);
  assert.equal(ctx.model.calls.length, 2);
  ctx.model.auto = (call) => call.says('Fine.');
  await unpause(ctx);
  await ctx.lead.idle();
  assert.ok(ctx.model.calls.some((call) => count(call, 'There are 14 windows.') === 1));
});

// ── Restart, stop, end, delete, and who may do it ────────────────────────────

test('the pause survives a restart of the hub, and /unpause then goes on where it was', async (t) => {
  for (const resumeOnRestart of [true, false]) {
    const ctx = await busyLead(t);
    await pause(ctx);
    await command(ctx, 'Use green paint.');
    inMemory(ctx).resumeOnRestart = resumeOnRestart;
    ctx.hub.live().resumeOnRestart = resumeOnRestart;
    assert.ok(ctx.hub.instance.store.saveSync(ctx.hub.live()));
    await ctx.hub.close();
    const hub = await openHub(t, ctx.hub.stateDir, ctx.workspace);
    const after = { ...ctx, hub, lead: leadApi(hub, ctx.lead.id) };
    await sleep(A_WHILE);
    assert.equal(ctx.model.calls.length, 2, 'the restart starts nothing');
    const view = await after.lead.view();
    assert.ok(view.paused?.at);
    assert.deepEqual(view.queue.previews.map((item) => item.statusLine), ['Paused. Goes on after /unpause', HINT]);
    await unpause(after);
    const third = await ctx.model.call(2);
    assert.equal(count(third, 'The user paused you'), 1);
    ctx.model.auto = (call) => call.says('Done.');
    third.says('White.');
    await after.lead.idle();
    assert.equal(userRows(await after.lead.rows(), TASK).length, 1);
  }
});

test('a crash while it is being paused leaves it paused', async (t) => {
  const ctx = await busyLead(t);
  await ctx.hub.close();
  const crashed = readHarnessState(ctx.hub.stateDir);
  crashed.leads.find((row) => row.id === ctx.lead.id).paused = { at: new Date().toISOString(), stopping: true };
  fs.writeFileSync(path.join(ctx.hub.stateDir, 'harness-state.json'), JSON.stringify(crashed));
  const hub = await openHub(t, ctx.hub.stateDir, ctx.workspace);
  const after = { ...ctx, hub, lead: leadApi(hub, ctx.lead.id) };
  await sleep(A_WHILE);
  assert.equal(ctx.model.calls.length, 2);
  const { paused } = await after.lead.view();
  assert.ok(paused?.at && !paused.stopping, JSON.stringify(paused));
  await unpause(after);
  assert.ok((await ctx.model.call(2)).users.join('\n').includes(TASK));
});

test('Ctrl+C on a paused lead drops the held turn and keeps the pause', async (t) => {
  const ctx = await busyLead(t);
  await pause(ctx);
  await command(ctx, 'Use green paint.');
  const stopped = await ctx.hub.api(`/api/leads/${ctx.lead.id}/interrupt`, {}, { headers: BY_HAND });
  assert.equal(stopped.json.interrupted, true, JSON.stringify(stopped.json).slice(0, 300));
  assert.ok((await ctx.lead.view()).paused);
  await unpause(ctx);
  const third = await ctx.model.call(2);
  assert.match(third.users.at(-1), /Use green paint\./);
  assert.ok(!third.users.join('\n').includes('The user paused you'));
});

test('/end and delete work on a paused lead', async (t) => {
  const ended = await busyLead(t);
  await pause(ended);
  const end = await ended.hub.api(`/api/leads/${ended.lead.id}/end`, {}, { headers: BY_HAND });
  assert.ok(end.status < 300, JSON.stringify(end.json).slice(0, 300));
  await sleep(A_WHILE);
  assert.equal(ended.model.calls.length, 2);

  const deleted = await busyLead(t);
  await pause(deleted);
  const gone = await deleted.hub.api(`/api/leads/${deleted.lead.id}`, undefined, { method: 'DELETE', headers: BY_HAND });
  assert.ok(gone.status < 300, JSON.stringify(gone.json).slice(0, 300));
  await sleep(A_WHILE);
  assert.equal(deleted.model.calls.length, 2);
  assert.equal(await deleted.lead.view(), undefined);
});

test('one plain line when there is nothing to do, no text behind the command, and no agent may use it', async (t) => {
  const ctx = await withWorkers(t);
  const not = await command(ctx, '/unpause');
  assert.deepEqual([not.status, not.json.changed, not.json.message], [200, false, 'Not paused; there is nothing to do.']);
  const agent = await ctx.hub.api(`/api/leads/${ctx.lead.id}/pause`, {}, { headers: ctx.tokenOf() });
  assert.ok(agent.status >= 400, `an agent: ${agent.status}`);
  assert.equal((await ctx.lead.view()).paused, undefined);
  const more = await command(ctx, '/pause for an hour');
  assert.deepEqual([more.status, more.json.error], [400, 'pause_takes_no_text']);
  assert.equal((await ctx.lead.view()).status, 'working');
  const first = await ctx.hub.api(`/api/leads/${ctx.lead.id}/pause`, {}, { headers: BY_HAND });
  assert.deepEqual([first.status, first.json.changed], [200, true]);
  const again = await command(ctx, '/pause');
  assert.deepEqual([again.status, again.json.changed, again.json.message], [200, false, 'Already paused. /unpause to go on.']);
  const byAgent = await ctx.hub.api(`/api/leads/${ctx.lead.id}/unpause`, {}, { headers: ctx.tokenOf() });
  assert.ok(byAgent.status >= 400);
  assert.ok((await ctx.lead.view()).paused);
});

// ── Other computers ──────────────────────────────────────────────────────────

const BOOT = '11111111-1111-4111-8111-111111111111';
function sshBox() {
  const box = { answers: true, launches: [], stops: 0 };
  box.options = {
    enableFleetHub: false, sshCommand: 'fixture-ssh', remoteHeartbeatMs: 5000, remoteLeaseMs: 90_000, remoteStopRetryMs: 20, maxConnectionLostRetries: 0,
    runImpl: async (cmd, args) => {
      const script = String(args.at(-1));
      if (script.includes('teharness-stop=')) {
        box.stops += 1;
        return box.answers ? { outcome: RUN_OUTCOME.SUCCESS, code: 0, stdout: 'teharness-stop=clean\n', stderr: '', timedOut: false }
          : { outcome: RUN_OUTCOME.ERROR, code: 255, stdout: '', stderr: 'ssh: connect failed', timedOut: false };
      }
      const stdout = [PROBE_SENTINEL, 'home=/srv/work', 'cli=agy', 'folder=yes', `memAvailableKiB=${8 * 1024 ** 2}`, `memTotalKiB=${16 * 1024 ** 2}`,
        'load1m=0.2', 'cores=8', 'cpuBusyPercent=5', `end=${PROBE_SENTINEL}`].join('\n');
      return { outcome: RUN_OUTCOME.SUCCESS, code: 0, stdout, stderr: '', timedOut: false };
    },
    spawnImpl: (_cmd, args) => {
      const token = /teharness-lease '([a-f0-9]{32})'/.exec(args.at(-1))?.[1];
      const proc = Object.assign(new EventEmitter(), { killed: false, exitCode: null, signalCode: null, pid: undefined,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      proc.kill = () => {
        if (proc.exitCode === null) { proc.killed = true; proc.exitCode = 0; setImmediate(() => { proc.emit('exit', 0); proc.emit('close', 0); }); }
        return true;
      };
      const launch = { prompts: [] };
      box.launches.push(launch);
      setImmediate(() => proc.stderr.write(`TEHARNESS_REMOTE_ID=${token}\t${5000 + box.launches.length}\t400\t${BOOT}\t/usr/bin/bash\n`));
      const send = (row) => proc.stdout.write(`${JSON.stringify(row)}\n`);
      proc.stdin.on('data', (chunk) => {
        for (const raw of String(chunk).split('\n')) {
          if (!raw.trim() || raw.trim() === REMOTE_HEARTBEAT) continue;
          launch.prompts.push(raw);
          send({ event: 'init', conversation_id: 'conv-pause-1', init: { model: 'gemini-4-neon-xhigh' } });
        }
      });
      launch.finish = () => {
        send({ event: 'result', result: { status: 'SUCCESS', response: 'Done remotely.', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 } } });
        proc.stderr.write(`TEHARNESS_REMOTE_EXIT=${token}\n`);
        proc.kill();
      };
      return proc;
    },
  };
  return box;
}

test('SSH: a computer that does not answer the stop is named, and the screen says when it stopped', async (t) => {
  const dir = tempDir(t, 'ssh');
  const box = sshBox();
  const hub = await openHub(t, path.join(dir, 'state'), dir, box.options);
  const { computer } = (await hub.api('/api/computers', { action: 'upsert', name: 'Remote Box', sshTarget: 'remote-box', probe: true })).json;
  const { defaultWorkspaceId } = (await hub.api('/api/workspaces')).json;
  await hub.api(`/api/workspaces/${defaultWorkspaceId}`, { allowedWorkerComputers: ['local', computer.id] }, { method: 'PATCH' });
  const made = await hub.api('/api/leads', { name: 'Remote lead', provider: 'antigravity', computerId: computer.id, workspace: '/srv/work', mode: 'ACT' });
  assert.ok(made.status < 300, JSON.stringify(made.json).slice(0, 300));
  const ctx = { hub, lead: leadApi(hub, made.json.lead.id) };
  await ctx.lead.send(TASK);
  await until(() => box.launches[0]?.prompts.length, 'the remote program');
  await until(() => inMemory(ctx).inflight?.remoteLease?.identity, 'its lease');
  box.answers = false;
  const { message } = await pause(ctx);
  assert.match(message, /Not stopped yet on Remote Box: no answer from there/);
  assert.deepEqual((await ctx.lead.view()).paused.unconfirmed.map((row) => row.name), ['Remote Box']);
  await sleep(A_WHILE);
  assert.equal(box.launches.length, 1);
  assert.ok(box.stops > 1, 'it keeps asking');
  box.answers = true;
  await until(async () => !(await ctx.lead.view()).paused.unconfirmed, 'the stop to be confirmed', 60_000);
  assert.ok(inMemory(ctx).messages.some((row) => row.text === 'Stopped on Remote Box too.'));
  assert.equal(box.launches.length, 1, 'still paused');
  await unpause(ctx);
  await until(() => box.launches[1]?.prompts.length, 'the remote program to go on');
  assert.match(box.launches[1].prompts.join(''), /The user paused you and has now told you to go on/);
  box.launches[1].finish();
  await ctx.lead.idle();
  assert.equal(box.launches.length, 2);
});

test('a paired computer: the job there is cancelled, and /unpause starts a new one in the same conversation', async (t) => {
  const saved = {};
  for (const key of Object.keys(process.env)) if (/^(TEHARNESS_|TESI_|TEAA_|KNOWLEDGE_|FLEET_)/.test(key)) { saved[key] = process.env[key]; delete process.env[key]; }
  process.env.TEHARNESS_FLEET_HUB = '0';
  cleanup(t, () => { delete process.env.TEHARNESS_FLEET_HUB; Object.assign(process.env, saved); });
  const dir = tempDir(t, 'paired');
  const pair = `pair-${'c'.repeat(32)}`;
  const broker = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { op } = raw ? JSON.parse(raw) : {};
    const value = op === 'status' ? { computers: [{ pairId: pair, name: 'Paired Box', platform: 'linux', arch: 'x64', state: 'connected', workAllowed: true, allowWorkers: true, folder: '/srv/work', clis: ['agy'] }] }
      : { platform: 'linux', arch: 'x64', available: true, cliCapabilities: { agy: true, gemini: true }, reverseMcpCapabilities: { gemini: true },
        resources: { cpuBusyPercent: 5, cpuCount: 8, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 } };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, value }));
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise((resolve) => { broker.close(resolve); broker.closeAllConnections(); }));
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'token-of-the-test', { mode: 0o600 });
  const jobs = [];
  const cancelled = [];
  let done = false;
  let answers = false;
  const directConnectWorkTransport = {
    async call(_pair, action, args) {
      if (action === 'submit') {
        jobs.push(JSON.stringify(args));
        return { contract: { contractId: `ct-${jobs.length}`, status: 'in_progress', revision: 1 } };
      }
      if (action === 'cancel') {
        if (!answers) throw new Error('no answer');
        cancelled.push(args.contractId);
        return { ok: true };
      }
      if (action === 'inspect') {
        const execution = { sessionId: 'conv-paired-1' };
        return { contract: done ? { contractId: args.contractId, status: 'completed', revision: 2, execution, reportedOutcome: { items: [{ text: 'The house is white.' }] } }
          : { contractId: args.contractId, status: 'in_progress', revision: 1, execution } };
      }
      return { ok: true };
    },
  };
  const hub = await openHub(t, path.join(dir, 'state'), dir, {
    attachConnectors: true, tesiProfile: null, disableExternalPasskeyRelay: true, remoteKnowledgePolicy: 'notice', operatorAuth: 'transition',
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }), readResources: healthyResources, directConnectWorkTransport,
    connectConfig: { workspaceId: 'ws-pause', workspaceIds: ['ws-pause'], brokerUrl: `http://127.0.0.1:${broker.address().port}`, tokenFile },
  });
  await hub.api('/api/computers/resources?refresh=1');
  await hub.api('/api/workspaces', { action: 'upsert', id: 'ws-pause', name: 'Pause', path: dir, computerId: 'local', knowledgeMode: 'isolated',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: pair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: dir }, { computerId: pair, path: '/srv/work' }] });
  const made = await hub.api('/api/leads', { name: 'Paired lead', provider: 'antigravity', workspaceId: 'ws-pause', computerId: pair, workspace: '/srv/work' });
  assert.ok(made.status < 300, JSON.stringify(made.json).slice(0, 300));
  const ctx = { hub, lead: leadApi(hub, made.json.lead.id) };
  await ctx.lead.send(TASK);
  await until(() => inMemory(ctx).workers?.some((row) => row.contractId === 'ct-1'), 'the job there');
  await sleep(A_WHILE);

  const { message } = await pause(ctx);
  assert.match(message, /Not stopped yet on Paired Box/);
  assert.equal((await ctx.lead.view()).paused.unconfirmed[0].contractId, 'ct-1');
  answers = true;
  await until(async () => !(await ctx.lead.view()).paused.unconfirmed, 'the cancel to be confirmed', 60_000);
  assert.ok(cancelled.includes('ct-1'));
  await sleep(A_WHILE);
  assert.equal(jobs.length, 1);

  await unpause(ctx);
  await until(() => jobs.length === 2, 'the new job');
  assert.match(jobs[1], /The user paused you and has now told you to go on/);
  assert.match(jobs[1], /Paint the house\./);
  done = true;
  await ctx.lead.idle();
  assert.equal(jobs.length, 2, 'one job goes on');
  assert.match((await ctx.lead.rows()).at(-1).text, /The house is white\./);
});

// ── The screen ───────────────────────────────────────────────────────────────

function screen(paused, status = 'ready') {
  const tui = loadTui({ fetch: async () => Response.json({ ok: true, items: [] }),
    globals: { setInterval: () => ({ unref() {} }), setTimeout: () => ({ unref() {} }), clearTimeout() {} } });
  Object.assign(tui.ui, { connected: true, theme: 'dark', themeExplicit: true, view: 'chat', modal: null, draft: '', cursor: 0 });
  tui.ui.server = {
    activeLeadId: 'l1', sideLeadIds: [], execMode: 'live-cli', board: [], providers: { codex: { id: 'codex', name: 'Codex CLI', short: 'CDX', models: [] } }, telogins: { accounts: [] },
    leads: [{ id: 'l1', name: 'Painter', provider: 'codex', model: 'gpt-6.2-sol', status, mode: 'ACT', workspace: '~/work', workers: [], diffs: [], asks: [], ...(paused ? { paused } : {}),
      messages: [{ id: 'm1', role: 'user', text: TASK }] }],
  };
  return tui;
}

test('the sidebar marks a paused lead with one short word, and the rest of the screen stays as it is', () => {
  const at = new Date().toISOString();
  const draw = (paused, width = 150) => { const tui = screen(paused); return tui.buildFrame(width, 40).map(tui.stripAnsi).join('\n'); };
  const words = (shown) => shown.match(/\bpaus\w+/gi) || [];
  assert.deepEqual(words(draw(null)), []);
  for (const width of [150, 100]) {
    assert.deepEqual(words(draw({ at }, width)), ['paused']);
    assert.ok(draw({ at }, width).includes('‖ Painter'));
    assert.deepEqual(words(draw({ at, stopping: true }, width)), ['pausing']);
    assert.deepEqual(words(draw({ at, unconfirmed: [{ name: 'Remote Box' }] }, width)), ['pausing'], 'not called paused before it is');
  }
  assert.ok(draw({ at }, 80).includes('‖ Painter'), 'a narrow screen has no sidebar');
});
