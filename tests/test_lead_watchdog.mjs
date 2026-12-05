import { localFetch } from './fixture-http.mjs';
import { readHarnessState } from './fixture-state-path.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after } from 'node:test';
import { createHarnessServer, readProcessTreeActivity, readProcessTreeCpuTicks } from '../server/teharness-server.mjs';
import { createPsActivitySampler } from '../server/lib/process-cpu.mjs';
import { isLeadModelOutput, trackLeadTools } from '../server/lib/lead-watchdog.mjs';
import { createAwayDigest, parseAwaySince } from '../server/lib/away-digest.mjs';
import { createSerializedStore } from '../server/lib/store.mjs';
import { ENGINE_EVENT_TYPES } from '../server/lib/engine-drivers.mjs';

const since = '2000-01-01T00:00:00Z';
const silentMs = 900_001;
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-watchdog-'));
  tempDirs.push(dir);
  return dir;
}

async function openHub(stateDir, options) {
  const hub = createHarnessServer({
    port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', ...options,
  });
  await hub.listen();
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const request = async (suffix, body) => {
    const res = await localFetch(url + suffix, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const get = async (suffix) => (await request(suffix)).body;
  const post = async (suffix, body = {}) => {
    const result = await request(suffix, body);
    assert.ok(result.status < 400, JSON.stringify(result));
    return result.body;
  };
  const away = () => get(`/api/away?since=${since}`);
  try {
    await until(async () => !(await get('/api/doctor')).doctor.busy, 10_000);
    return { hub, request, get, post, away };
  } catch (error) {
    await hub.close();
    throw error;
  }
}

// Model deadlines use the fixture clock. Child startup, local HTTP and durable
// state writes use real time and can take several seconds on a cold machine.
async function until(check, timeoutMs = 15_000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('Expected fixture state did not arrive');
}

function mockTurnDeadline(t, delayMs) {
  // Advance the hub's turn deadline without advancing the HTTP client's socket timers.
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const fakeTimers = new WeakSet();
  const pending = new Map();
  let time = 0;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== delayMs) return realSet(callback, delay, ...args);
    const timer = { unref() { return this; } };
    fakeTimers.add(timer);
    pending.set(timer, { deadline: time + delay, run: () => callback(...args) });
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', (timer) => {
    if (fakeTimers.has(timer)) pending.delete(timer);
    else realClear(timer);
  });
  return (ms) => {
    time += ms;
    for (const [timer, { deadline, run }] of pending) {
      if (deadline <= time && pending.delete(timer)) run();
    }
  };
}

function fakeCodex({
  autoClose = true, resumeId = 'thread-test', acknowledgeTurn = true, resumedUsage, deferResume, activityProcess,
} = {}) {
  const proc = Object.assign(new EventEmitter(), {
    killed: false, exitCode: null, signalCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const calls = [];
  const send = (packet) => proc.stdout.write(`${JSON.stringify(packet)}\n`);
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
  const exit = () => {
    if (proc.exitCode !== null) return;
    proc.exitCode = 0;
    proc.emit('exit', 0);
    proc.emit('close', 0);
  };
  if (activityProcess) {
    proc.pid = activityProcess.pid;
    activityProcess.once('exit', () => { proc.killed = true; exit(); });
  }
  proc.kill = () => {
    proc.killed = true;
    if (activityProcess) {
      if (activityProcess.exitCode === null && activityProcess.signalCode === null) activityProcess.kill();
    } else if (autoClose) {
      setImmediate(exit);
    }
    return true;
  };
  proc.stdin.on('data', (chunk) => {
    for (const line of String(chunk).trim().split('\n')) {
      const call = JSON.parse(line);
      calls.push(call);
      if (call.id === undefined) continue;
      const isResume = call.method === 'thread/resume';
      const threadId = isResume ? resumeId : 'thread-test';
      if (isResume && resumedUsage) notify('thread/tokenUsage/updated', { tokenUsage: resumedUsage });
      if (acknowledgeTurn || call.method !== 'turn/start') {
        const reply = () => send({ id: call.id, result: { thread: { id: threadId }, turn: { id: 'turn-test' } } });
        if (isResume && deferResume) deferResume(reply);
        else reply();
      }
      if (call.method === 'turn/start') {
        notify('turn/started', { threadId: call.params.threadId, turn: { id: 'turn-test' } });
      }
    }
  });
  return {
    proc, send, notify, exit, calls,
    say: (text) => notify('item/agentMessage/delta', { delta: text }),
    usage: (inputTokens, outputTokens, cachedInputTokens) => notify('thread/tokenUsage/updated', {
      tokenUsage: { inputTokens: inputTokens + cachedInputTokens, outputTokens, cachedInputTokens },
    }),
    finish: () => notify('turn/completed', { turn: { status: 'completed' } }),
    started: () => calls.find((call) => call.method === 'turn/start'),
  };
}

async function createCodexHub(t, options = {}, childOptions = () => ({}), retainedLeadId = null) {
  const dir = options.stateDir || temp();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const agents = [];
  const api = await openHub(dir, {
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ installed: bin === 'codex' }),
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 8 }),
    readProcessTreeActivity: (pid) => agents.find(({ proc }) => proc.pid === pid)?.processSample,
    spawnImpl: (_command, _args, launch) => {
      const agent = fakeCodex(childOptions(agents.length));
      if (agent.proc.pid) agent.processSample = { cpuTicks: 7, identity: String(agent.proc.pid), hasLiveChildren: false };
      agent.profileDir = launch?.env?.CODEX_HOME;
      agents.push(agent);
      return agent.proc;
    },
    ...options,
  });
  t.after(() => api.hub.close());
  const lead = retainedLeadId
    ? (await api.get('/api/state')).leads.find(({ id }) => id === retainedLeadId)
    : (await api.post('/api/leads', { name: 'Test lead', provider: 'codex', workspace: dir, mode: 'READ' })).lead;
  const diagnose = () => api.post('/api/doctor/diagnose');
  const advance = (ms) => { now += ms; };
  const start = async () => {
    const index = agents.length;
    const reply = await api.post(`/api/leads/${lead.id}/message`, { text: 'Original build', mode: 'READ' });
    const agent = await until(() => agents[index]?.started() && agents[index]);
    await diagnose();
    return { agent, reply };
  };
  const startWorking = async () => {
    const started = await start();
    started.agent.say('Beginning the requested work');
    await diagnose();
    return started;
  };
  const readLead = async () => (await api.get('/api/state')).leads.find((item) => item.id === lead.id);
  return { ...api, agents, lead, start, startWorking, readLead, diagnose, advance };
}

test('the R25 heartbeat protects CPU growth and sleeping children, and the watchdog pairs parallel tools', async (t) => {
  const tools = new Set();
  trackLeadTools(tools, { type: 'tool_call', callId: 'a' });
  trackLeadTools(tools, { type: 'tool_call', callId: 'b' });
  trackLeadTools(tools, { type: 'tool_result', callId: 'a' });
  trackLeadTools(tools, { type: 'tool_result', callId: 'unrelated' });
  assert.deepEqual([...tools], ['b']);
  trackLeadTools(tools, { type: 'tool_call' });
  trackLeadTools(tools, { type: 'tool_call' });
  trackLeadTools(tools, { type: 'tool_result' });
  assert.equal(tools.size, 2);
  trackLeadTools(tools, { type: 'tool_result' });

  // Only the CPU census scenario needs a PID. Own the OS child whose activity is sampled.
  const observed = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const exited = once(observed, 'exit');
  t.after(async () => { if (observed.exitCode === null && observed.signalCode === null) observed.kill(); await exited; });
  const api = await createCodexHub(t, {}, index => index === 0 ? { activityProcess: observed } : {});
  const { agent } = await api.startWorking();
  api.advance(silentMs);
  const activity = agent.processSample;
  activity.cpuTicks += 1;
  agent.processSample = Promise.resolve(activity);
  await api.diagnose();
  assert.equal(agent.proc.killed, false, 'quiet CPU growth is activity');

  api.advance(silentMs);
  activity.hasLiveChildren = true;
  await api.diagnose();
  assert.equal(agent.proc.killed, false, 'sleeping child still blocks a stall');

  api.advance(silentMs);
  agent.processSample = Promise.resolve(null);
  await api.diagnose();
  assert.equal(agent.proc.killed, false, 'unobserved CPU is not proof of idleness');

  agent.processSample = Promise.resolve({ cpuTicks: 8, identity: 'replacement', hasLiveChildren: false });
  await api.diagnose();
  assert.equal(agent.proc.killed, false, 'a new process incarnation resets the baseline');
  api.advance(899_999);
  await api.diagnose();
  assert.equal(agent.proc.killed, false);
  api.advance(1);
  await api.diagnose();
  await until(() => observed.exitCode !== null || observed.signalCode !== null, 12000);
  assert.equal(agent.proc.killed, true, '900 seconds of proven idleness stops the attempt');
});

test('native watchdog retains a quiet process with a live sleeping descendant', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, async (t) => {
  const observed = spawn('/bin/sh', ['-c', '/bin/sleep 120 & echo ready; wait'], {
    detached: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const closed = once(observed, 'close');
  t.after(async () => {
    try { process.kill(-observed.pid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
    await closed;
  });
  await once(observed.stdout, 'data');
  const sample = await (process.platform === 'darwin' ? createPsActivitySampler() : readProcessTreeActivity)(observed.pid);
  assert.ok(sample?.identity && sample.hasLiveChildren && Number.isFinite(sample.cpuTicks));
  const api = await createCodexHub(t, { readProcessTreeActivity: undefined },
    index => index === 0 ? { activityProcess: observed } : {});
  const { agent } = await api.startWorking();
  api.advance(silentMs);
  await api.diagnose();
  assert.equal(agent.proc.killed, false);
  assert.equal((await api.readLead()).status, 'working');
});

test('Linux process census observes real child relationships and CPU ticks', { skip: process.platform !== 'linux' }, async (t) => {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); process.stdin.once("data", () => { const end = performance.now() + 100; while (performance.now() < end) {} process.stdout.write("done"); }); setInterval(() => {}, 1000);']);
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const closed = once(child, 'close'); child.kill(); await closed; } });
  await once(child.stdout, 'data');
  const parent = readProcessTreeActivity(process.pid);
  assert.equal(parent.hasLiveChildren, true);
  const before = readProcessTreeActivity(child.pid);
  child.stdin.write('burn');
  await once(child.stdout, 'data');
  const after = readProcessTreeActivity(child.pid);
  assert.equal(before.identity, after.identity);
  assert.ok(after.cpuTicks > before.cpuTicks);
  // The child stays alive (its idle timer can still accrue a tick), so bracket the tick reader between two tree reads.
  const ticks = readProcessTreeCpuTicks(child.pid);
  const later = readProcessTreeActivity(child.pid);
  assert.equal(later.identity, after.identity);
  assert.ok(ticks >= after.cpuTicks && ticks <= later.cpuTicks, `tick reader ${ticks} outside tree reads ${after.cpuTicks}..${later.cpuTicks}`);
});

test('the native heartbeat reports no observation for a missing, malformed or exited PID', async () => {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'close');
  for (const pid of [child.pid, 999_999_999, -1, '12partial']) {
    assert.equal(readProcessTreeActivity(pid), null);
    assert.equal(readProcessTreeCpuTicks(pid), null);
  }
});

test('fresh settings and reset use environment defaults, and valid saved choices win on restart', async (t) => {
  const root = temp();
  const plain = await openHub(path.join(root, 'plain'));
  t.after(() => plain.hub.close());
  assert.equal((await plain.get('/api/settings')).turnTimeoutSec, 1800);
  assert.equal((await plain.get('/api/settings')).actPermission, 'accept-edits');
  assert.equal((await plain.get('/api/doctor')).doctor.policy.maxTurnTimeoutContinuations, 2);

  const oldLimit = process.env.TEHARNESS_TURN_TIMEOUT_SEC;
  const oldPermission = process.env.TEHARNESS_ACT_PERMISSION;
  process.env.TEHARNESS_TURN_TIMEOUT_SEC = '2400';
  process.env.TEHARNESS_ACT_PERMISSION = ' ASK ';
  t.after(() => {
    if (oldLimit === undefined) delete process.env.TEHARNESS_TURN_TIMEOUT_SEC;
    else process.env.TEHARNESS_TURN_TIMEOUT_SEC = oldLimit;
    if (oldPermission === undefined) delete process.env.TEHARNESS_ACT_PERMISSION;
    else process.env.TEHARNESS_ACT_PERMISSION = oldPermission;
  });
  const dir = path.join(root, 'configured');
  const configured = await openHub(dir);
  try {
    assert.equal((await configured.get('/api/settings')).turnTimeoutSec, 2400);
    assert.equal((await configured.get('/api/settings')).actPermission, 'ask');
    await configured.post('/api/settings', { turnTimeoutSec: 75, actPermission: 'full' });
    // Any whole number or "unlimited"; invalid input leaves the saved choice.
    assert.equal((await configured.post('/api/doctor/policy', { maxTurnTimeoutContinuations: 8 })).doctor.policy.maxTurnTimeoutContinuations, 8);
    assert.equal((await configured.post('/api/doctor/policy', { maxTurnTimeoutContinuations: -1 })).doctor.policy.maxTurnTimeoutContinuations, 8);
    assert.equal((await configured.post('/api/doctor/policy', { maxTurnTimeoutContinuations: 'unlimited' })).doctor.policy.maxTurnTimeoutContinuations, 'unlimited');
    assert.equal((await configured.post('/api/doctor/policy', { maxTurnTimeoutContinuations: 0 })).doctor.policy.maxTurnTimeoutContinuations, 0);
    const reset = await configured.post('/api/settings', { resetDemo: true });
    assert.equal(reset.state.turnTimeoutSec, 2400);
    assert.equal(reset.state.actPermission, 'ask');
    assert.equal((await configured.get('/api/doctor')).doctor.policy.maxTurnTimeoutContinuations, 0);
    assert.equal((await configured.get('/api/doctor')).doctor.policy.stallThresholdSec, 900);
    // No upper cap: custom limits, durations and unlimited (0) are kept as chosen.
    assert.equal((await configured.post('/api/settings', { turnTimeoutSec: 24_000 })).state.turnTimeoutSec, 24_000);
    assert.equal((await configured.post('/api/settings', { turnTimeoutSec: 36_000 })).state.turnTimeoutSec, 36_000);
    assert.equal((await configured.post('/api/settings', { turnTimeoutSec: '1h30m' })).state.turnTimeoutSec, 5400);
    assert.equal((await configured.post('/api/settings', { turnTimeoutSec: 'unlimited' })).state.turnTimeoutSec, 0);
    assert.equal((await configured.get('/api/settings')).turnTimeoutSec, 0);
    await configured.post('/api/settings', { maxTurnTimeoutContinuations: 'unlimited' });
    assert.equal((await configured.get('/api/settings')).maxTurnTimeoutContinuations, 'unlimited');
    assert.equal((await configured.get('/api/doctor')).doctor.policy.maxTurnTimeoutContinuations, 'unlimited');
    await configured.post('/api/settings', { turnTimeoutSec: 75, actPermission: 'full' });
    await configured.post('/api/doctor/policy', { maxTurnTimeoutContinuations: 1 });
  } finally {
    await configured.hub.close();
  }
  const reopened = await openHub(dir);
  assert.equal((await reopened.get('/api/settings')).turnTimeoutSec, 75);
  assert.equal((await reopened.get('/api/settings')).actPermission, 'full');
  assert.equal((await reopened.get('/api/doctor')).doctor.policy.maxTurnTimeoutContinuations, 1);
  await reopened.post('/api/settings', { turnTimeoutSec: 0, maxTurnTimeoutContinuations: 'unlimited' });
  await reopened.hub.close();
  const third = await openHub(dir);
  t.after(() => third.hub.close());
  assert.equal((await third.get('/api/settings')).turnTimeoutSec, 0, 'unlimited survives a restart');
  assert.equal((await third.get('/api/settings')).maxTurnTimeoutContinuations, 'unlimited');
});

test('board retains the newest 300 notes through ordinary API writes', async (t) => {
  const api = await openHub(temp());
  t.after(() => api.hub.close());
  let snapshot;
  for (let i = 0; i < 303; i += 1) snapshot = await api.post('/api/board', { text: `note-${i}` });
  assert.equal(snapshot.state.board.length, 300);
  assert.equal(snapshot.state.board[0].text, 'note-302');
  assert.equal(snapshot.state.board.at(-1).text, 'note-3');
});

test('native lead path protects open tools and raw CLI output, then continues the same saved session', async (t) => {
  const api = await createCodexHub(t);
  assert.equal((await api.get('/api/doctor')).doctor.policy.resumeStalledLeads, true);
  const { agent, reply } = await api.start();
  agent.say('Partial progress');
  agent.usage(15, 5, 10);
  await api.diagnose();
  agent.notify('item/started', { item: { id: 'build', type: 'commandExecution', command: 'build' } });
  agent.notify('item/started', { item: { id: 'write', type: 'fileChange' } });
  agent.notify('item/completed', { item: { id: 'write', type: 'fileChange' } });
  agent.notify('item/completed', { item: { id: 'unrelated', type: 'commandExecution' } });
  const openTrace = (await api.readLead()).messages.at(-1).toolEvents;
  assert.equal(openTrace.find(({ id }) => id === 'build').status, 'running');
  assert.equal(openTrace.find(({ id }) => id === 'write').status, 'done');
  api.advance(silentMs);
  await api.diagnose();
  assert.equal(agent.proc.killed, false);
  agent.notify('item/completed', { item: { id: 'build', type: 'commandExecution', status: 'completed' } });
  api.advance(silentMs - 20);
  agent.notify('item/commandExecution/outputDelta', { itemId: 'build', delta: 'fixture output' });
  api.advance(25);
  await api.diagnose();
  assert.equal(agent.proc.killed, false);
  api.advance(silentMs - 20);
  agent.proc.stderr.write('native progress\n');
  agent.proc.stdout.write('unstructured output\n');
  api.advance(25);
  await api.diagnose();
  assert.equal(agent.proc.killed, false);
  api.advance(silentMs);
  await api.diagnose();

  const successor = await until(() => api.agents[1]?.started() && api.agents[1]);
  assert.equal(agent.proc.killed, true);
  assert.equal(agent.proc.exitCode, 0);
  assert.equal(successor.calls.find((call) => call.method === 'thread/resume').params.threadId, 'thread-test');
  assert.equal(successor.started().params.threadId, 'thread-test');
  assert.match(successor.started().params.input[0].text, /^Continue from where you left off/);
  assert.doesNotMatch(successor.started().params.input[0].text, /Original build/);
  successor.say('Continuation result');
  successor.usage(12, 6, 9);
  successor.finish();
  const stored = await api.readLead();
  assert.equal(stored.messages.at(-1).id, reply.assistantMsg.id);
  const stallNote = 'Lead Doctor stopped this turn after 15 min without activity.';
  assert.equal(stored.messages.at(-1).text, `Partial progress\n\n${stallNote}\n\nContinuation result`);
  assert.ok((await api.get('/api/state')).board.some(({ tag, text }) => tag === 'STALL' && text === stallNote));
  assert.deepEqual(stored.messages.at(-1).usage, { inputTokens: 27, outputTokens: 11, cachedTokens: 19 });
  assert.equal(stored.tokensUsed, 38);
  const digest = await api.away();
  assert.equal(digest.totals.stallsStopped, 1);
  assert.equal(digest.totals.recoveries, 1);
  assert.equal(digest.totals.turnsFinished, 1);
  assert.equal(digest.totals.turnsInterrupted, 0);
  assert.ok(digest.recent.every((event) => event.turnId === reply.assistantMsg.id));
});

test('stall continuation is attempted once, and opt-out prevents the next turn from retrying', async (t) => {
  const api = await createCodexHub(t);
  const { agent } = await api.startWorking();
  agent.usage(8, 3, 4);
  api.advance(silentMs);
  await api.diagnose();
  await until(() => api.agents[1]?.started());
  api.agents[1].say('Continuation started working');
  api.agents[1].usage(6, 4, 2);
  await api.diagnose();
  api.advance(silentMs);
  await api.diagnose();
  assert.equal(api.agents.length, 2);
  assert.equal((await api.away()).totals.turnsInterrupted, 1);
  assert.equal((await api.readLead()).tokensUsed, 21);

  await api.post('/api/doctor/policy', { resumeStalledLeads: false });
  await api.startWorking();
  api.advance(silentMs);
  await api.diagnose();
  assert.equal(api.agents.length, 3);
  const { totals } = await api.away();
  assert.equal(totals.recoveries, 1);
  assert.equal(totals.turnsInterrupted, 2);
});

test('a mismatched saved session does not receive a continuation prompt', async (t) => {
  const api = await createCodexHub(t, {}, (index) => index ? { resumeId: 'different-thread' } : {});
  await api.startWorking();
  api.advance(silentMs);
  await api.diagnose();
  await until(async () => (await api.readLead()).status === 'ready');
  assert.equal(api.agents.length, 2);
  assert.equal(api.agents[1].started(), undefined);
  const digest = await api.away();
  assert.equal(digest.totals.recoveries, 0);
  assert.equal(digest.totals.turnsFailed, 1);
});

test('a known subscription limit wins over a later silent stop', async (t) => {
  const api = await createCodexHub(t);
  const { agent } = await api.start();
  agent.usage(10, 4, 2);
  agent.notify('error', {
    willRetry: false, error: { message: 'Usage limit reached', codexErrorInfo: 'usageLimitExceeded' },
  });
  api.advance(1_200_000);
  await api.diagnose();
  await api.hub.store.flush();
  const digest = await api.away();
  assert.equal(digest.totals.limitsHit, 1);
  assert.equal(digest.totals.turnsStopped, 0);
  assert.equal(digest.totals.turnsParked, 1);
  assert.equal(digest.totals.stallsStopped, 0);
  assert.equal(digest.totals.recoveries, 0);
  assert.equal(api.agents.length, 1);
  assert.equal((await api.readLead()).tokensUsed, 14);
});

test('a CLI exit is recorded as a failure and does not trigger a stall continuation', async (t) => {
  const api = await createCodexHub(t);
  const { agent } = await api.start();
  agent.usage(12, 6, 4);
  agent.exit();
  const digest = await api.away();
  assert.equal(digest.totals.turnsFailed, 1);
  assert.equal(digest.totals.recoveries, 0);
  assert.equal(digest.recent[0].reason, 'cli_exited');
  assert.equal(api.agents.length, 1);
  assert.equal((await api.readLead()).tokensUsed, 18);
});

test('operator interruption during owned cleanup fences off a scheduled continuation', async (t) => {
  const api = await createCodexHub(t, {}, () => ({ autoClose: false }));
  const { agent } = await api.startWorking();
  api.advance(silentMs);
  const healing = api.diagnose();
  await until(() => agent.proc.killed);
  const interrupted = api.post(`/api/leads/${api.lead.id}/interrupt`);
  await until(async () => (await api.readLead()).messages.at(-1).turnStatus === 'interrupted');
  assert.equal(api.agents.length, 1);
  agent.exit();
  await interrupted;
  await healing;
  assert.equal(api.agents.length, 1);
  assert.equal((await api.away()).totals.turnsInterrupted, 1);
  assert.equal((await api.away()).totals.recoveries, 0);
});

test('the original hard deadline survives a recovery and remains a stop while a tool is open', async (t) => {
  const api = await createCodexHub(t, { turnTimeoutSec: 15 });
  await api.post('/api/doctor/policy', { maxTurnTimeoutContinuations: 0 });
  const tick = mockTurnDeadline(t, 15_000);
  await api.startWorking();
  tick(10_000);
  api.advance(silentMs);
  await api.diagnose();
  const successor = await until(() => api.agents[1]?.started() && api.agents[1]);
  successor.notify('item/started', { item: { id: 'slow', type: 'commandExecution' } });
  tick(4999);
  assert.equal(successor.proc.killed, false);
  tick(1);
  assert.equal(successor.proc.killed, true);
  const digest = await api.away();
  assert.equal(digest.totals.turnsFailed, 1);
  assert.equal(digest.recent[0].reason, 'time_limit');
  assert.equal(api.agents.length, 2);
});

test('the 30-minute limit explains each stop, carries usage and resumes the same conversation twice', async (t) => {
  const api = await createCodexHub(t);
  const tick = mockTurnDeadline(t, 1_800_000);
  const { agent, reply } = await api.startWorking();
  agent.usage(100, 30, 40);

  let attempt = agent;
  for (let i = 1; i <= 2; i += 1) {
    api.advance(1_799_999);
    tick(1_799_999);
    assert.equal(attempt.proc.killed, false);
    api.advance(1);
    tick(1);
    assert.equal(attempt.proc.killed, true);
    const successor = await until(() => api.agents[i]?.started() && api.agents[i]);
    assert.equal(attempt.proc.exitCode, 0);
    assert.equal(successor.calls.find(({ method }) => method === 'thread/resume').params.threadId, 'thread-test');
    assert.equal(successor.started().params.threadId, 'thread-test');
    assert.equal(successor.started().params.input[0].text, 'continue where you stopped; you hit the turn time limit');
    assert.equal((await api.readLead()).messages.at(-1).timeLimit.continuations, i);
    successor.say(`Progress on continuation ${i}`);
    successor.usage(7, 3, 2);
    attempt = successor;
  }
  api.advance(1_800_000);
  tick(1_800_000);
  assert.equal(attempt.proc.killed, true);
  const stored = await api.readLead();
  const message = stored.messages.at(-1);
  assert.equal(stored.messages.filter(({ role }) => role === 'user').length, 1);
  assert.equal(message.id, reply.assistantMsg.id);
  assert.equal(message.streaming, false);
  assert.equal(message.turnStatus, 'stopped: turn time limit');
  assert.deepEqual(message.timeLimit, { limitSec: 1800, stops: 3, continuations: 2, maxContinuations: 2 });
  assert.match(message.text, /Beginning the requested work[\s\S]*Progress on continuation 1[\s\S]*Progress on continuation 2/);
  assert.equal([...message.text.matchAll(/Stopped at the 30-minute turn limit/g)].length, 3);
  assert.deepEqual(message.usage, { inputTokens: 114, outputTokens: 36, cachedTokens: 44 });
  assert.equal(stored.tokensUsed, 150);
  const { board } = await api.get('/api/state');
  assert.equal(board.filter(({ tag }) => tag === 'TIME-LIMIT').length, 3);
  assert.deepEqual(board.filter(({ tag }) => tag === 'TIME-RESUME').map(({ text }) => text), [
    'Automatic continuation 2 of 2 started after the turn limit.',
    'Automatic continuation 1 of 2 started after the turn limit.',
  ]);
  const digest = await api.away();
  assert.equal(digest.totals.timeLimitStops, 3);
  assert.equal(digest.totals.recoveries, 2);
  assert.equal(digest.totals.turnsFailed, 1);
  assert.equal(digest.recent.find(({ type }) => type === 'lead_time_limit_stopped').continuations, 2);
  assert.equal(api.agents.length, 3);
});

test('a completed time-limit continuation preserves the original explanation and records one finished reply', async (t) => {
  const last = { inputTokens: 17, outputTokens: 3, cachedInputTokens: 5 };
  const api = await createCodexHub(t, { turnTimeoutSec: 15 }, () => ({ resumedUsage: { total: last, last } }));
  await api.post('/api/doctor/policy', { maxTurnTimeoutContinuations: 1 });
  const tick = mockTurnDeadline(t, 15_000);
  const { agent, reply } = await api.startWorking();
  agent.usage(12, 3, 5);
  tick(15_000);
  const successor = await until(() => api.agents[1]?.started() && api.agents[1]);
  successor.say('Work finished successfully');
  successor.notify('thread/tokenUsage/updated', { tokenUsage: {
    total: { inputTokens: 36, outputTokens: 6, cachedInputTokens: 7 },
    last: { inputTokens: 8, outputTokens: 2, cachedInputTokens: 1 },
  } });
  successor.finish();
  const message = (await api.readLead()).messages.at(-1);
  assert.equal(message.id, reply.assistantMsg.id);
  assert.deepEqual(message.timeLimit, { limitSec: 15, stops: 1, continuations: 1, maxContinuations: 1 });
  assert.match(message.text, /Stopped at the 15-second turn limit[\s\S]*Work finished successfully/);
  assert.deepEqual(message.usage, { inputTokens: 29, outputTokens: 6, cachedTokens: 7 });
  const digest = await api.away();
  assert.equal(digest.totals.turnsFinished, 1);
  assert.equal(digest.totals.turnsFailed, 0);
});

test('a rejected time-limit resume explains the refusal without dispatching the prompt', async (t) => {
  const api = await createCodexHub(t, { turnTimeoutSec: 15 }, (i) => i ? { resumeId: 'wrong-thread' } : {});
  const tick = mockTurnDeadline(t, 15_000);
  await api.startWorking();
  tick(15_000);
  const stored = await until(async () => {
    const lead = await api.readLead();
    return lead.status === 'ready' && lead;
  });
  assert.equal(api.agents.length, 2);
  assert.equal(api.agents[1].started(), undefined);
  assert.equal(stored.messages.at(-1).timeLimit.continuations, 0);
  assert.match(stored.messages.at(-1).text, /Stopped at the 15-second turn limit[\s\S]*Automatic continuation did not start/);
  assert.equal((await api.away()).totals.recoveries, 0);
});

test('an operator interrupt during time-limit cleanup prevents any continuation and retains late usage', async (t) => {
  const api = await createCodexHub(t, { turnTimeoutSec: 15 }, () => ({ autoClose: false }));
  const tick = mockTurnDeadline(t, 15_000);
  const { agent } = await api.startWorking();
  agent.usage(12, 4, 3);
  tick(15_000);
  assert.equal(agent.proc.killed, true);
  const interrupted = api.post(`/api/leads/${api.lead.id}/interrupt`);
  await until(async () => (await api.readLead()).messages.at(-1).turnStatus === 'interrupted');
  agent.say('Late text from the stopped attempt');
  agent.usage(7, 5, 2);
  agent.finish();
  agent.exit();
  await interrupted;
  const stored = await api.readLead();
  assert.equal(stored.tokensUsed, 28);
  assert.deepEqual(stored.messages.at(-1).usage, { inputTokens: 19, outputTokens: 9, cachedTokens: 5 });
  assert.match(stored.messages.at(-1).text, /Stopped at the 15-second turn limit[\s\S]*Turn interrupted/);
  assert.doesNotMatch(stored.messages.at(-1).text, /Late text/);
  assert.equal(stored.messages.at(-1).timeLimit.continuations, 0);
  assert.equal(api.agents.length, 1);
  assert.equal((await api.away()).totals.turnsInterrupted, 1);
});

test('explicit operator stop persists each cumulative token increment exactly once', async (t) => {
  const api = await createCodexHub(t, {}, () => ({ autoClose: false }));
  const { agent, reply } = await api.startWorking();
  const usage = (total, last) => agent.notify('thread/tokenUsage/updated', { tokenUsage: { total, last } });
  const first = { inputTokens: 125, outputTokens: 30, cachedInputTokens: 45 };
  const last = { inputTokens: 25, outputTokens: 10, cachedInputTokens: 5 };
  usage(first, last);
  const stopping = api.post(`/api/leads/${api.lead.id}/interrupt`);
  await until(() => agent.proc.killed);
  const latest = { inputTokens: 137, outputTokens: 37, cachedInputTokens: 50 };
  usage(latest, { inputTokens: 12, outputTokens: 7, cachedInputTokens: 5 });
  usage(latest, last);
  agent.finish();
  agent.exit();
  await stopping;
  await api.post(`/api/leads/${api.lead.id}/interrupt`);
  await api.hub.store.flush();
  const state = readHarnessState(path.dirname(api.hub.stateFile));
  const lead = state.leads.find(({ id }) => id === api.lead.id);
  assert.equal(lead.messages.at(-1).id, reply.assistantMsg.id);
  assert.deepEqual(lead.messages.at(-1).usage, { inputTokens: 27, outputTokens: 17, cachedTokens: 10 });
  assert.equal(lead.tokensUsed, 44);
  assert.equal(lead.cliTokensIn, 27);
  assert.equal(state.savings.cliTokensOut, 17);
  assert.equal(api.agents.length, 1);
  const digest = await api.away();
  assert.equal(digest.totals.turnsInterrupted, 1);
  assert.equal(digest.totals.turnsFinished, 0);
});

test('a custom API stream preserves reported usage on its deadline and on operator stop', async (t) => {
  let requests = 0;
  const endpoint = createServer((req, res) => {
    requests += 1;
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message: { usage: { input_tokens: 19, cache_read_input_tokens: 6 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Partial custom API answer' } },
      { type: 'message_delta', usage: { output_tokens: 9 } },
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
  });
  await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    endpoint.closeAllConnections();
    return new Promise((resolve) => endpoint.close(resolve));
  });
  const api = await openHub(temp(), { execMode: 'live-cli', turnTimeoutSec: 15 });
  t.after(() => api.hub.close());
  const { result } = await api.post('/api/telogins', {
    action: 'add_custom_provider', kind: 'api-key', protocol: 'anthropic', label: 'Fixture HTTP API',
    baseUrl: `http://127.0.0.1:${endpoint.address().port}`, model: 'fixture-model', apiKey: 'fixture_api_key',
  });
  const { lead } = await api.post('/api/leads', {
    name: 'HTTP lead', provider: 'custom', customProviderId: result.id, mode: 'READ', workspace: temp(),
  });
  const read = async () => (await api.get('/api/state')).leads.find(({ id }) => id === lead.id);
  const send = async () => {
    await api.post(`/api/leads/${lead.id}/message`, { text: 'Run fixture', mode: 'READ' });
    await until(async () => (await read()).messages.at(-1).text === 'Partial custom API answer');
  };
  const tick = mockTurnDeadline(t, 15_000);
  await send();
  tick(15_000);
  await until(async () => (await read()).status === 'ready');
  const stopped = (await read()).messages.at(-1);
  assert.equal(stopped.timeLimit.continuations, 0);
  assert.match(stopped.text, /Partial custom API answer[\s\S]*Stopped at the 15-second turn limit/);
  assert.deepEqual(stopped.usage, { inputTokens: 19, outputTokens: 9, cachedTokens: 6 });
  await send();
  await api.post(`/api/leads/${lead.id}/interrupt`);
  const interrupted = await read();
  assert.match(interrupted.messages.at(-1).text, /Turn interrupted/);
  assert.equal(interrupted.messages.at(-1).timeLimit, undefined);
  assert.deepEqual(interrupted.messages.at(-1).usage, stopped.usage);
  assert.equal(interrupted.tokensUsed, 56);
  assert.equal(requests, 2);
});

test('Codex survives the 312-second silent capacity retry and displays the first-output wait', async (t) => {
  const api = await createCodexHub(t);
  const { agent } = await api.start();
  assert.equal((await api.get('/api/doctor')).doctor.policy.providerWaitTimeoutSec, 1200);
  assert.match((await api.readLead()).messages.at(-1).statusLine, /Waiting for OpenAI.*no reply yet/);
  api.advance(300_001);
  const doctor = await api.diagnose();
  assert.deepEqual(doctor.doctor.checks.stalledLeads, []);
  assert.deepEqual(doctor.doctor.checks.waitingForProvider, [
    { leadId: api.lead.id, provider: 'codex', elapsedSec: 300, timeoutSec: 1200 },
  ]);
  assert.match((await api.readLead()).messages.at(-1).statusLine, /\(5 min\)/);
  api.advance(11_999);
  agent.notify('error', {
    willRetry: true, error: { message: 'Reconnecting... 2/5', additionalDetails: 'Selected model is at capacity.' },
  });
  await api.diagnose();
  const waiting = (await api.readLead()).messages.at(-1).statusLine;
  assert.match(waiting, /Waiting for OpenAI.*\(5 min 12 s\)/);
  assert.ok(ENGINE_EVENT_TYPES.includes('notice'));
  assert.match(waiting, /Reconnecting\.\.\. 2\/5/);
  assert.equal(agent.proc.killed, false);
  agent.say('The first model reply arrived');
  const nowWorking = await api.diagnose();
  assert.deepEqual(nowWorking.doctor.checks.waitingForProvider, []);
  assert.doesNotMatch((await api.readLead()).messages.at(-1).statusLine, /no reply yet/);
  agent.finish();
  assert.equal((await api.away()).totals.turnsFinished, 1);
});

test('protocol status, retry and metering events never count as model output', () => {
  for (const type of ['turn_accepted', 'notice', 'activity', 'usage']) {
    assert.equal(isLeadModelOutput({ type, text: 'Status only', level: 'retry' }), false);
  }
  assert.equal(isLeadModelOutput({ type: 'assistant_text_delta', text: ' ' }), false);
  for (const type of ['thinking', 'assistant_text', 'assistant_text_delta']) {
    assert.equal(isLeadModelOutput({ type, text: 'First output' }), true);
  }
  for (const type of ['tool_call', 'tool_result', 'approval_request']) {
    assert.equal(isLeadModelOutput({ type }), true);
  }
});

test('a delayed turn-start RPC acknowledgement cannot cut short the first-output wait', async (t) => {
  const api = await createCodexHub(t, {}, () => ({ acknowledgeTurn: false }));
  const tick = mockTurnDeadline(t, 1_800_000);
  const { agent } = await api.start();
  tick(312_000);
  api.advance(312_000);
  await api.diagnose();
  assert.equal(agent.proc.killed, false);
  assert.match((await api.readLead()).messages.at(-1).statusLine, /5 min 12 s/);
  agent.say('Reply came through');
  agent.finish();
  assert.equal((await api.away()).totals.turnsFinished, 1);
});

test('a recent retry notice does not extend the first-output deadline and the handoff fires after cleanup', async (t) => {
  const notifications = [];
  const api = await createCodexHub(t, {
    onProviderWaitTimeout: (event) => {
      assert.equal(api.agents[0].proc.exitCode, 0);
      notifications.push(event);
    },
  });
  const { agent, reply } = await api.start();
  agent.usage(9, 1, 2);
  api.advance(1_199_999);
  agent.notify('error', { willRetry: true, error: { message: 'Reconnecting... 4/5' } });
  await api.diagnose();
  assert.equal(agent.proc.killed, false);
  api.advance(1);
  await api.diagnose();
  await api.diagnose();
  assert.equal(api.agents.length, 1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].promptText, 'Original build');
  assert.equal(notifications[0].reason, 'provider_wait_timeout');
  assert.equal(notifications[0].turnId, reply.assistantMsg.id);
  const state = await api.get('/api/state');
  const message = state.leads.find(({ id }) => id === api.lead.id).messages.at(-1);
  assert.equal(message.text, 'OpenAI did not answer for 20 min; stopped.');
  assert.deepEqual(message.usage, { inputTokens: 9, outputTokens: 1, cachedTokens: 2 });
  assert.deepEqual(message.providerWaitTimeout, { provider: 'codex', elapsedSec: 1200, timeoutSec: 1200 });
  assert.ok(state.board.some((entry) => entry.tag === 'WAIT-TIMEOUT' && entry.text === message.text));
  const digest = await api.away();
  assert.equal(digest.totals.stallsStopped, 0);
  assert.equal(digest.totals.turnsFailed, 1);
  assert.equal(digest.recent[0].reason, 'provider_wait_timeout');
});

test('the Doctor honors the configured wait limit and its auto-heal switch', async (t) => {
  const api = await createCodexHub(t);
  await api.post('/api/doctor/policy', { providerWaitTimeoutSec: 720, autoHeal: false });
  const { agent } = await api.start();
  api.advance(720_000);
  assert.equal((await api.diagnose()).doctor.policy.providerWaitTimeoutSec, 720);
  assert.equal(agent.proc.killed, false);
  await api.post('/api/doctor/policy', { autoHeal: true });
  await api.diagnose();
  assert.equal(agent.proc.killed, true);
  assert.equal((await api.readLead()).messages.at(-1).text, 'OpenAI did not answer for 12 min; stopped.');
});

test('the provider-timeout handoff yields to a newer turn while cleanup is in progress', async (t) => {
  const notifications = [];
  const api = await createCodexHub(t, { onProviderWaitTimeout: (event) => notifications.push(event) },
    (index) => ({ autoClose: index !== 0 }));
  const { agent } = await api.start();
  api.advance(1_200_000);
  const expired = api.diagnose();
  await until(() => agent.proc.killed);
  const queued = await api.post(`/api/leads/${api.lead.id}/message`, { text: 'New instruction', mode: 'READ' });
  assert.equal(queued.queued, true);
  assert.equal(api.agents.length, 1);
  agent.exit();
  await expired;
  await until(() => api.agents[1]?.started());
  assert.deepEqual(notifications, []);
  assert.equal((await api.readLead()).status, 'working');
  assert.equal((await api.away()).totals.turnsFailed, 1);
});

test('a shorter overall turn limit still wins before the waiting limit', async (t) => {
  const notifications = [];
  const api = await createCodexHub(t, { turnTimeoutSec: 15, onProviderWaitTimeout: (event) => notifications.push(event) });
  const tick = mockTurnDeadline(t, 15_000);
  const { agent } = await api.start();
  tick(15_000);
  assert.equal(agent.proc.killed, true);
  assert.equal((await api.away()).recent[0].reason, 'time_limit');
  assert.deepEqual(notifications, []);
});

test('the worker default permits 1799 seconds and times out at 1800 seconds', async (t) => {
  const api = await createCodexHub(t);
  const tick = mockTurnDeadline(t, 1_800_000);
  const dispatch = await api.post(`/api/leads/${api.lead.id}/dispatch-worker`, {
    objective: 'Read a fixture', provider: 'codex', folder: api.lead.workspace, mode: 'READ',
  });
  const agent = await until(() => api.agents[0]?.started() && api.agents[0]);
  tick(1_799_999);
  assert.equal(agent.proc.killed, false);
  tick(1);
  assert.equal(agent.proc.killed, true);
  const lead = await api.readLead();
  const worker = lead.workers.find((item) => item.id === dispatch.worker.id);
  assert.equal(worker.status, 'failed');
  assert.match(worker.error, /1800s time limit/);
  assert.equal((await api.away()).totals.workersFailed, 1);
});

test('digest folds rotated audit files, filters times, limits output, and projects only metadata', async () => {
  const store = createSerializedStore({ stateDir: temp(), auditMaxBytes: 600 });
  const start = '2026-01-02T00:00:00.000Z';
  const end = new Date('2026-01-03T00:00:00.000Z');
  await store.appendEvent({ at: '2026-01-01T23:59:59Z', type: 'lead_turn_finished', status: 'finished', leadId: 'old' });
  await store.appendEvent({ at: start, type: 'lead_turn_finished', status: 'failed', leadId: 'a', detail: 'PRIVATE RAW DETAIL' });
  await store.appendEvent({ at: start, type: 'account_limited', leadId: 'a', resetsAt: '2026-01-02T02:00:00+00:00' });
  await store.appendEvent({ at: start, type: 'worker_finished', status: 'done', leadId: 'b' });
  await store.appendEvent({ at: start, type: 'worker_finished', status: 'failed', leadId: 'b' });
  await store.appendEvent({ at: start, type: 'worker_failover', leadId: 'b' });
  for (const type of ['lead_interrupted', 'lead_stall_resumed', 'state_recovered_from_corrupt']) {
    await store.appendEvent({ at: start, type, leadId: 'a' });
  }
  fs.appendFileSync(store.auditFile, '{bad line\n');
  const digest = createAwayDigest(parseAwaySince(start), '3', end);
  const coverage = await store.scanAudit(digest.visit);
  const summary = digest.result(coverage);
  assert.equal(summary.coverage.rotated, true);
  assert.equal(summary.coverage.malformedLines, 1);
  assert.equal(summary.totals.turnsFinished, 0);
  assert.equal(summary.totals.turnsFailed, 1);
  assert.equal(summary.totals.turnsInterrupted, 1);
  assert.equal(summary.totals.limitsHit, 1);
  assert.equal(summary.totals.failovers, 1);
  assert.equal(summary.totals.workersFinished, 1);
  assert.equal(summary.totals.workersFailed, 1);
  assert.equal(summary.totals.recoveries, 2);
  assert.equal(summary.leads.find(({ leadId }) => leadId === 'b').workersFailed, 1);
  assert.equal(summary.recent.length, 3);
  assert.equal(summary.recent[0].type, 'state_recovered_from_corrupt');
  const fullDigest = createAwayDigest(parseAwaySince(start), '50', end);
  const full = fullDigest.result(await store.scanAudit(fullDigest.visit));
  assert.equal(full.recent.find((line) => line.type === 'account_limited').resetsAt, '2026-01-02T02:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(full), /PRIVATE RAW DETAIL/);
});

test('away API validates timestamps and counts preview lead and worker outcomes on the normal routes', async (t) => {
  const dir = temp();
  const api = await openHub(dir);
  t.after(() => api.hub.close());
  assert.equal((await api.request('/api/away')).status, 400);
  assert.equal((await api.request('/api/away?since=2026-02-30T00:00:00Z')).status, 400);
  assert.equal((await api.request('/api/away?since=2026-01-01T00:00:00.123456%2B00:00')).status, 200);
  const { lead } = await api.post('/api/leads', { name: 'Preview lead', provider: 'codex', workspace: dir });
  await api.post(`/api/leads/${lead.id}/dispatch-worker`, { objective: 'Read a fixture', provider: 'codex', folder: dir, mode: 'READ' });
  await api.post(`/api/leads/${lead.id}/message`, { text: 'Review the example', mode: 'READ' });
  const digest = await until(async () => {
    const res = await api.away();
    return res.totals.turnsFinished === 1 && res.totals.workersFinished === 1 && res;
  });
  assert.equal(digest.leads[0].leadId, lead.id);
  assert.ok(digest.recent.every((line) => line.execMode === 'preview'));
  await api.post(`/api/leads/${lead.id}/message`, { text: 'Interrupted example', mode: 'READ' });
  await api.hub.close();
  const store = createSerializedStore({ stateDir: dir });
  assert.equal(store.readRecentEvents().findLast((item) => item.type === 'lead_interrupted').reason, 'shutdown');
});

test('timeout recovery keeps the original FIFO head and runs both saved follow-ups once in order', async (t) => {
  const api = await createCodexHub(t, { turnTimeoutSec: 15 }, (index) => ({ autoClose: index !== 0 }));
  const tick = mockTurnDeadline(t, 15_000);
  const { agent, reply } = await api.startWorking();
  const send = (text) => api.post(`/api/leads/${api.lead.id}/message`, { text, mode: 'READ' });
  const first = await send('First queued instruction');
  tick(15_000);
  assert.equal(agent.proc.killed, true);
  const second = await send('Second queued instruction');
  assert.equal(first.position, 1);
  assert.equal(second.position, 2);
  assert.equal(api.agents.length, 1, 'cleanup owns the original FIFO head');
  agent.exit();

  const continuation = await until(() => api.agents[1]?.started() && api.agents[1]);
  assert.equal(continuation.started().params.threadId, 'thread-test');
  assert.equal(continuation.started().params.input[0].text, 'continue where you stopped; you hit the turn time limit');
  continuation.usage(5, 2, 1);
  continuation.finish();

  for (const [i, text] of ['First queued instruction', 'Second queued instruction'].entries()) {
    const queued = await until(() => api.agents[i + 2]?.started() && api.agents[i + 2]);
    assert.equal(queued.started().params.input[0].text, text);
    queued.finish();
  }
  await until(async () => (await api.readLead()).status === 'ready');
  const lead = await api.readLead();
  assert.deepEqual(lead.messages.filter(({ role }) => role === 'user').map(({ text }) => text),
    ['Original build', 'First queued instruction', 'Second queued instruction']);
  assert.deepEqual(lead.messages.find(({ id }) => id === reply.assistantMsg.id).usage,
    { inputTokens: 5, outputTokens: 2, cachedTokens: 1 });
  assert.equal((await api.away()).totals.turnsFinished, 3);
});

test('restart resumes a saved pending watchdog attempt once and skips one already dispatched', async (t) => {
  const api = await createCodexHub(t, {}, (index) => ({ autoClose: index !== 0 }));
  const { agent } = await api.startWorking();
  agent.usage(8, 4, 1);
  await api.post(`/api/leads/${api.lead.id}/message`, { text: 'Queued across restart', mode: 'READ' });
  api.advance(silentMs);
  const healing = api.diagnose();
  await until(() => agent.proc.killed);
  const pendingDir = temp();
  // Fake providers have no live journaled PID. Copy the durable state at the exact stop boundary.
  await api.hub.store.flush();
  fs.writeFileSync(path.join(pendingDir, 'harness-state.json'), JSON.stringify(readHarnessState(path.dirname(api.hub.stateFile))), { mode: 0o600 });
  agent.exit();
  await healing;
  await until(() => api.agents[1]?.started());
  const claimedDir = temp();
  await api.hub.store.flush();
  fs.writeFileSync(path.join(claimedDir, 'harness-state.json'), JSON.stringify(readHarnessState(path.dirname(api.hub.stateFile))), { mode: 0o600 });

  const pending = await createCodexHub(t, { stateDir: pendingDir }, undefined, api.lead.id);
  const recovered = await until(() => pending.agents[0]?.started() && pending.agents[0]);
  assert.match(recovered.started().params.input[0].text, /^Continue from where you left off/);
  assert.equal(recovered.started().params.threadId, 'thread-test');
  recovered.finish();
  const next = await until(() => pending.agents[1]?.started() && pending.agents[1]);
  assert.equal(next.started().params.input[0].text, 'Queued across restart');
  next.finish();
  assert.equal((await pending.readLead()).tokensUsed, 12);
  assert.equal((await pending.away()).totals.recoveries, 1);

  const claimed = await createCodexHub(t, { stateDir: claimedDir }, undefined, api.lead.id);
  const followUp = await until(() => claimed.agents[0]?.started() && claimed.agents[0]);
  assert.equal(followUp.started().params.input[0].text, 'Queued across restart');
  followUp.finish();
  const lead = await claimed.readLead();
  assert.equal(lead.messages.filter(({ role }) => role === 'user').length, 2);
  assert.equal(lead.messages.some(({ text }) => text?.includes('watchdog continuation had already been claimed')), true);
  assert.equal(lead.tokensUsed, 12);
  assert.equal(lead.messages.some(({ statusLine }) => statusLine?.includes('Waiting for OpenAI')), false);
  assert.equal((await claimed.away()).totals.recoveries, 0);
});

test('a subscription limited during watchdog cleanup parks the original head and resumes through failover', async (t) => {
  const api = await createCodexHub(t, {}, (index) => ({ autoClose: index !== 0 }));
  const primary = temp();
  const backup = temp();
  await api.post('/api/telogins', { action: 'update', id: 'acc-codex-local', profileDir: primary });
  const { agent, reply } = await api.startWorking();
  assert.equal(agent.profileDir, primary);
  agent.usage(9, 4, 2);
  await api.post(`/api/leads/${api.lead.id}/message`, { text: 'Queued behind subscription wait', mode: 'READ' });
  api.advance(silentMs);
  const healing = api.diagnose();
  await until(() => agent.proc.killed);
  api.hub.teloginsStore.markAccountLimited('acc-codex-local', {
    untilIso: new Date(Date.now() + 3_600_000).toISOString(), reason: 'Fixture subscription limit',
  });
  agent.exit();
  await healing;
  const waiting = (await api.readLead()).messages.find(({ id }) => id === reply.assistantMsg.id);
  assert.equal(waiting.turnStatus, 'waiting-for-reset');
  assert.equal(api.agents.length, 1);
  await api.post('/api/telogins', { action: 'add', id: 'acc-codex-backup', provider: 'codex', profileDir: backup });
  const moved = await until(() => api.agents[1]?.started() && api.agents[1]);
  assert.equal(moved.profileDir, backup);
  assert.equal(moved.calls.some(({ method }) => method === 'thread/resume'), false);
  assert.match(moved.started().params.input[0].text, /Original build/);
  moved.usage(6, 3, 1);
  moved.finish();
  const followUp = await until(() => api.agents[2]?.started() && api.agents[2]);
  assert.equal(followUp.profileDir, backup);
  assert.equal(followUp.started().params.input[0].text, 'Queued behind subscription wait');
  followUp.finish();
  const lead = await api.readLead();
  assert.equal(lead.tokensUsed, 22);
  assert.deepEqual(lead.messages.find(({ id }) => id === reply.assistantMsg.id).usage,
    { inputTokens: 15, outputTokens: 7, cachedTokens: 3 });
  const digest = await api.away();
  assert.equal(digest.totals.turnsParked, 1);
  assert.equal(digest.totals.failovers, 1);
  assert.equal(digest.totals.recoveries, 1);
  assert.equal(digest.recent.filter(({ type }) => type === 'lead_stall_resumed').length, 0);
});

test('watchdog rechecks a subscription after reopening the thread and before sending the continuation', async (t) => {
  let acknowledgeResume;
  const api = await createCodexHub(t, {}, (index) => index === 1
    ? { deferResume: (reply) => { acknowledgeResume = reply; } } : {});
  const backup = temp();
  const { reply } = await api.startWorking();
  api.advance(silentMs);
  const healing = api.diagnose();
  await until(() => acknowledgeResume);
  assert.equal(api.agents[1].started(), undefined);
  api.hub.teloginsStore.markAccountLimited('acc-codex-local', {
    untilIso: new Date(Date.now() + 3_600_000).toISOString(), reason: 'Fixture limit during session open',
  });
  await api.post('/api/telogins', { action: 'add', id: 'acc-codex-backup', provider: 'codex', profileDir: backup });
  acknowledgeResume();
  await healing;
  assert.equal(api.agents[1].started(), undefined);
  const alternate = await until(() => api.agents[2]?.started() && api.agents[2]);
  assert.equal(alternate.profileDir, backup);
  assert.match(alternate.started().params.input[0].text, /Original build/);
  alternate.say('Completed via backup');
  alternate.finish();
  const message = (await api.readLead()).messages.find(({ id }) => id === reply.assistantMsg.id);
  assert.match(message.text, /Lead Doctor stopped this turn[\s\S]*Completed via backup/);
  const digest = await api.away();
  assert.equal(digest.totals.failovers, 1);
  assert.equal(digest.recent.filter(({ type }) => type === 'lead_stall_resumed').length, 0);
});
