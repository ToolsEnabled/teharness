import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { createAwayDigest } from '../server/lib/away-digest.mjs';
import { awayEventLabel } from '../web/away-format.js';
import { classifyDoctorFailure } from '../server/lib/doctor-engine.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import { createHarnessServer, resolveProviderModel } from '../server/teharness-server.mjs';
import { detectClaudeLimit, detectCodexLimit, detectGrokLimit, parseResetTime } from '../server/lib/subscription-limits.mjs';
import { UNKNOWN_RESET_PROBE_MS } from '../server/lib/subscription-continuation.mjs';

const CLI_VENDORS = ['codex', 'claude', 'grok', 'antigravity'];
const NO_REPEAT = /previous attempt may have partly run.*check the folder and git status/i;

const fixtures = new Map();

function fixtureFolder(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-subscription-'));
  fixtures.set(folder, []);
  t.after(async () => {
    try {
      for (const close of fixtures.get(folder).reverse()) await close();
    } finally {
      fixtures.delete(folder);
      fs.rmSync(folder, { force: true, recursive: true });
    }
  });
  return folder;
}

async function eventually(read, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail('The expected state was not published before the timeout: ' + JSON.stringify({ messages: value?.messages, workers: value?.workers, parked: value?.parkedTurns }).slice(-6000));
}

function isWorkerResultTurn(prompt) {
  const request = prompt?.split('\n\nTo delegate distinct Work tasks,')[0];
  return /<\/worker-result>\n\nFull output: teharness worker result w_[\da-f]+(?: · receipt fc_w_[\da-f]+)?\.$/.test(request || '');
}

function fakeNativeCli({ attempts, response, models = [] }) {
  return (bin, args, { env }) => {
    const provider = path.basename(bin).replace(/\.(exe|cmd)$/i, '');
    assert.ok(['codex', 'claude'].includes(provider), `unexpected CLI: ${bin}`);
    const profile = provider === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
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
    const attempt = { provider, profile, args, opened: null, prompt: null };
    const id = `thread-${attempts.push(attempt)}`;
    const send = (msg) => proc.stdout.write(JSON.stringify(msg) + '\n');
    const finish = (text) => {
      attempt.prompt = text;
      const verdict = isWorkerResultTurn(text)
        ? { text: 'Worker result acknowledged' } : response(attempt);
      const answer = verdict?.text || 'Verified fixture reply';
      if (provider === 'codex') send({ method: 'turn/started', params: { threadId: attempt.threadId, turn: { id: `${id}-turn` } } });
      if (provider === 'claude') {
        send({ type: 'system', subtype: 'init', session_id: args.includes('--resume') ? args[args.indexOf('--resume') + 1] : id });
        if (verdict?.hold) return;
        if (verdict?.limit) {
          send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: verdict.reset }, message: answer });
          send({ type: 'result', is_error: true, result: answer });
        } else {
          send({ type: 'result', is_error: false, result: answer, usage: { input_tokens: 5, output_tokens: 2 } });
        }
        return;
      }

      if (verdict?.trace) {
        const secret = verdict.trace.secret;
        for (const delta of [`Thinking about ${secret.slice(0, 20)}`, secret.slice(20)]) {
          send({ method: 'item/reasoning/summaryTextDelta', params: { delta } });
        }
        send({ method: 'item/started', params: {
          item: { id: 'reused-call', type: 'commandExecution', command: verdict.trace.command },
        } });
        if (verdict.trace.output) send({ method: 'item/completed', params: {
          item: { id: 'reused-call', type: 'commandExecution', status: 'completed', aggregatedOutput: verdict.trace.output },
        } });
      }
      if (verdict?.partial) {
        send({ method: 'item/agentMessage/delta', params: { itemId: 'partial', delta: verdict.partial } });
      }
      if (verdict?.hold) return;
      if (verdict?.notice) send({ method: 'error', params: {
        willRetry: false, threadId: attempt.threadId, turnId: `${id}-turn`, error: { message: verdict.notice },
      } });
      if (verdict?.reset) {
        send({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, resetsAt: verdict.reset } } } });
      }
      const error = verdict?.limit ? { message: answer, codexErrorInfo: 'usageLimitExceeded' } : verdict?.error;
      if (!error) send({ method: 'item/agentMessage/delta', params: { itemId: 'reply', delta: answer } });
      send({ method: 'turn/completed', params: { turn: { id: `${id}-turn`, status: error ? 'failed' : 'completed', error } } });
    };

    proc.stdin.on('data', (chunk) => {
      const msg = JSON.parse(String(chunk));
      if (provider === 'claude') {
        queueMicrotask(() => finish(msg.message.content[0].text));
      } else if (msg.method === 'initialize') {
        send({ id: msg.id, result: { userAgent: 'recorded fixture' } });
      } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        attempt.opened = msg.method;
        attempt.threadId = msg.params.threadId || id;
        attempt.model = msg.params.model;
        send({ id: msg.id, result: { thread: { id: msg.params.threadId || id } } });
      } else if (msg.method === 'model/list') {
        send({ id: msg.id, result: { data: models.map((model) => ({ id: model, model })), nextCursor: null } });
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: `${id}-turn` } } });
        queueMicrotask(() => finish(msg.params.input[0].text));
      }
    });
    return proc;
  };
}

async function boot(stateDir, script) {
  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    readResources: healthyResources,
    subscriptionResumeIntervalMs: 25,
    nativeCommandsProbe: async () => [],
    spawnImpl: fakeNativeCli(script),
    detectCliOnPath: (bin) => ({ bin, installed: CLI_VENDORS.includes(bin) || bin === 'agy' }),
  });
  fixtures.get(path.dirname(stateDir)).push(() => harness.close());
  const { url } = await harness.listen();
  const request = async (endpoint, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(url + endpoint, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const getLead = async (id) => (await request('/api/state')).data.leads.find((lead) => lead.id === id);
  return {
    harness, url, request, getLead,
    async mutate(body) {
      const result = await request('/api/telogins', body);
      assert.equal(result.status, 200, JSON.stringify(result.data));
      return result.data;
    },
    async addLead(workspace, options = {}) {
      const result = await request('/api/leads', { name: 'Fixture lead', provider: 'codex', workspace, mode: 'READ', ...options });
      assert.equal(result.status, 201, JSON.stringify(result.data));
      return result.data.lead;
    },
  };
}

async function configureAccounts(hub, folder, { claudeEnabled = true, secondCodex = false } = {}) {
  const profiles = {};
  for (const name of ['codex', 'codexBackup', 'claude']) {
    profiles[name] = fs.mkdirSync(path.join(folder, name), { recursive: true }) || path.join(folder, name);
  }
  for (const provider of CLI_VENDORS) {
    await hub.mutate({
      action: 'update', id: `acc-${provider}-local`,
      enabled: provider === 'codex' || (provider === 'claude' && claudeEnabled),
      ...(profiles[provider] ? { profileDir: profiles[provider] } : {}),
    });
  }
  if (secondCodex) await hub.mutate({ action: 'add', provider: 'codex', id: 'cx-backup', label: 'Codex backup', profileDir: profiles.codexBackup });
  return profiles;
}

function taskAttempts(attempts) {
  return attempts.filter(({ prompt }) => !isWorkerResultTurn(prompt));
}

function assistant(lead, id) {
  return lead.messages.find((message) => message.id === id);
}

function worker(lead, id) {
  return lead.workers.find((row) => row.id === id);
}

test('Codex clock-only and dated reset text respects local calendar rollover and the native snapshot', () => {
  const nowMs = new Date(2026, 11, 1, 14).getTime();
  const clock = "You've hit your usage limit. Upgrade to Pro or try again at 3:05 PM.";
  const dated = 'Try again at Dec 4th, 2026 3:05 PM.';
  const recorded = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 2nd, 2026 2:16 AM.';
  assert.equal(parseResetTime(recorded, { nowMs }).resetsAt, new Date(2026, 11, 2, 2, 16).toISOString());
  assert.equal(parseResetTime(clock, { nowMs }).resetsAt, new Date(2026, 11, 1, 15, 5).toISOString());
  assert.equal(parseResetTime(dated, { nowMs }).resetsAt, new Date(2026, 11, 4, 15, 5).toISOString());
  assert.equal(parseResetTime(clock, { nowMs: new Date(2026, 11, 31, 23).getTime() }).resetsAt, new Date(2027, 0, 1, 15, 5).toISOString());
  assert.equal(parseResetTime('Try again at Feb 31st, 2026 3:05 PM.', { nowMs }).resetsAt, null);
  assert.equal(parseResetTime('Try again at 3:75 PM.', { nowMs }).resetsAt, null);
  const epoch = (nowMs / 1000) + 3600;
  const snapshot = { primary: { resetsAt: epoch - 500, usedPercent: 100 }, secondary: { resetsAt: epoch, usedPercent: 100 } };
  const error = { method: 'error', params: { error: { message: clock, codexErrorInfo: 'usageLimitExceeded' } } };
  assert.equal(detectCodexLimit(error, snapshot, { nowMs }).resetsAt, new Date(epoch * 1000).toISOString());
  assert.equal(detectCodexLimit(error, null, { nowMs }).resetsAt, new Date(2026, 11, 1, 15, 5).toISOString());
});

test('bare 429, negated notices, and per-model limits do not mark a subscription exhausted', () => {
  for (const message of ['HTTP 429 rate limit', 'You have not reached your weekly limit', 'Model-specific usage limit reached']) {
    assert.equal(detectCodexLimit({ method: 'error', params: { error: { message, codexErrorInfo: 'rateLimitExceeded' } } }), null);
    assert.equal(detectGrokLimit({ error: { code: 429, message } }), null);
    assert.equal(detectClaudeLimit({ type: 'result', is_error: true, error: 'rate_limit', result: message }), null);
    assert.notEqual(classifyDoctorFailure(message).kind, 'usage-limit');
  }
});

test('TELogins priority keeps fallback-only last, persists strict rotation, and gates unknown reset probes for 30 minutes', (t) => {
  const stateDir = fixtureFolder(t);
  let accounts = createLocalTeloginsStore({ stateDir });
  const set = (body) => assert.equal(accounts.applyMutation(body).ok, true);
  const nowMs = Date.now();
  for (const provider of CLI_VENDORS) set({ action: 'toggle', id: `acc-${provider}-local`, enabled: provider !== 'grok' });
  set({ action: 'add', provider: 'codex', id: 'cx-backup' });
  set({ action: 'update', id: 'acc-antigravity-local', fallbackOnly: true });
  set({ action: 'reorder', order: ['acc-antigravity-local', 'acc-grok-local', 'acc-codex-local', 'cx-backup', 'acc-claude-local'] });
  assert.equal(accounts.getPublicSnapshot().rotation, 'weighted');
  assert.equal(accounts.applyMutation({ action: 'set_rotation', rotation: 'random' }).error, 'invalid_rotation');
  set({ action: 'set_rotation', rotation: 'strict' });
  accounts = createLocalTeloginsStore({ stateDir });
  assert.equal(accounts.getPublicSnapshot().rotation, 'strict');
  const select = () => accounts.pickBalancedCliAccount('local', { nowMs, reserve: true }).account.id;
  for (let i = 0; i < 4; i++) assert.equal(select(), 'acc-codex-local');
  const mark = accounts.markAccountLimited('acc-codex-local', { nowMs, reason: 'Usage limit reached' });
  assert.equal(mark.limitedResetUnknown, true);
  assert.equal(Date.parse(mark.limitedUntil), nowMs + UNKNOWN_RESET_PROBE_MS);
  assert.equal(select(), 'cx-backup');
  const selection = (provider, when = nowMs) => accounts.subscriptionContinuation('local', { provider, providers: CLI_VENDORS, nowMs: when });
  assert.equal(selection('codex', nowMs + UNKNOWN_RESET_PROBE_MS - 1).account.id, 'cx-backup');
  assert.equal(selection('codex', nowMs + UNKNOWN_RESET_PROBE_MS).account.id, 'acc-codex-local');
  set({ action: 'update', id: 'cx-backup', fallbackOnly: true });
  assert.equal(selection('codex').account.id, 'cx-backup');
  accounts.markAccountLimited('cx-backup', { nowMs });
  assert.equal(selection('codex').account.id, 'acc-claude-local');
  set({ action: 'toggle', id: 'acc-claude-local', enabled: false });
  assert.equal(selection('codex').account.id, 'acc-antigravity-local');
});

test('a Codex lead exhausts two ordered subscriptions then switches to Claude in state/sidebar with one bounded handoff', async (t) => {
  const root = fixtureFolder(t);
  const attempts = [];
  const hub = await boot(path.join(root, 'state'), {
    attempts,
    response: ({ prompt, provider }) => provider === 'codex' && prompt.includes('Implement fixture')
      ? { limit: true, text: "You've hit your usage limit. Try again at Dec 4th, 2099 3:05 PM.", partial: 'Validated one local file' }
      : { text: 'Recorded prior decision. ' + 'x'.repeat(60000) },
  });
  const profiles = await configureAccounts(hub, root, { secondCodex: true });
  await hub.mutate({ action: 'set_rotation', rotation: 'strict' });
  await hub.mutate({ action: 'update', id: 'cx-backup', fallbackOnly: true });
  const { id } = await hub.addLead(root, { accountId: 'acc-codex-local' });
  const send = async (text) => (await hub.request(`/api/leads/${id}/message`, { text })).data.assistantMsg.id;
  const prior = await send('Preserve the chosen architecture');
  await eventually(() => hub.getLead(id), (lead) => assistant(lead, prior)?.streaming === false);
  const answer = await send('Implement fixture');
  const result = await eventually(() => hub.getLead(id), (lead) => assistant(lead, answer)?.contract);
  const reply = assistant(result, answer);

  assert.deepEqual(attempts.map((row) => row.profile), [profiles.codex, profiles.codex, profiles.codexBackup, profiles.claude]);
  assert.equal(attempts[1].opened, 'thread/resume');
  assert.equal(attempts[2].opened, 'thread/start');
  for (const { prompt } of attempts.slice(2)) {
    assert.match(prompt, NO_REPEAT);
    assert.match(prompt, /Preserve the chosen architecture/);
    assert.match(prompt, /Recorded prior decision/);
    assert.match(prompt, /Validated one local file/);
    assert.equal(prompt.match(/previous attempt may/gi).length, 1);
    assert.ok(prompt.length > 5000 && prompt.length < 49500);
  }
  assert.equal(result.provider, 'claude');
  assert.equal(result.model, 'claude-opus-5-5');
  assert.equal(result.modelShort, 'Opus 5.5');
  assert.equal(result.accountId, null);
  assert.equal(reply.provider, 'claude');
  assert.equal(reply.failover.fromAccountId, 'cx-backup');
  assert.equal(reply.failover.toProvider, 'claude');
  assert.equal(reply.failover.resetsAt, new Date(2099, 11, 4, 15, 5).toISOString());
  assert.match(reply.text, /Switched from.*Codex backup.*Claude/);
  // Verify TUI sidebar reflects the switched provider & model immediately.
  const terminal = fileURLToPath(new URL('../tui/teharness-tui.mjs', import.meta.url));
  const sidebarSnap = await promisify(execFile)(process.execPath,
    [terminal, '--url', hub.url, '--snapshot-ansi', '132x34'], { timeout: 12000 });
  const sidebarPlain = sidebarSnap.stdout.replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(sidebarPlain, /CLD\s+Opus 5\.5/);
});

test('a lead and worker resume their original records after restart and a new account is enabled', async (t) => {
  const root = fixtureFolder(t);
  const stateDir = path.join(root, 'state');
  const attempts = [];
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const script = { attempts, response: ({ provider }) => provider === 'codex'
    ? { limit: true, text: 'Usage limit reached.', reset }
    : { text: 'Recovered on another subscription' } };
  let hub = await boot(stateDir, script);
  await configureAccounts(hub, root, { claudeEnabled: false });
  const { id } = await hub.addLead(root);
  const dispatched = await hub.request(`/api/leads/${id}/workers`, { provider: 'codex', objective: 'Read existing worker file' });
  assert.equal(dispatched.status, 201, JSON.stringify(dispatched.data));
  const workerId = dispatched.data.worker.id;
  await eventually(() => hub.getLead(id), (lead) => worker(lead, workerId)?.status === 'waiting-for-reset');
  const message = (await hub.request(`/api/leads/${id}/message`, { text: 'Resume the existing lead task' })).data;
  const parked = await eventually(() => hub.getLead(id), (lead) => lead.parkedTurns?.length === 1);
  assert.equal(parked.parkedTurns[0].resetsAt, new Date(reset * 1000).toISOString());
  assert.equal(assistant(parked, message.assistantMsg.id).turnStatus, 'waiting-for-reset');
  assert.equal(assistant(parked, message.assistantMsg.id).contract.limitReached, true);
  const terminal = fileURLToPath(new URL('../tui/teharness-tui.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath,
    [terminal, '--url', hub.url,
      '--snapshot-ansi', '168x46'], { timeout: 12000 });
  assert.ok(stdout.includes('Reset expected ' + parked.parkedTurns[0].resetsAt));
  const workersFrame = await promisify(execFile)(process.execPath,
    [terminal, '--url', hub.url, '--snapshot-ansi', '168x46', '--view', 'workers'], { timeout: 12000 });
  assert.ok(workersFrame.stdout.includes('Reset expected ' + parked.parkedTurns[0].resetsAt));
  const digest = (await hub.request('/api/away?since=2000-01-01T00%3A00%3A00Z')).data;
  assert.equal(digest.totals.turnsParked, 1);
  assert.equal(digest.totals.workersParked, 1);
  assert.equal(digest.totals.turnsStopped, 0);
  assert.ok(digest.recent.some(e => e.type === 'lead_turn_parked' && e.resetsAt === parked.parkedTurns[0].resetsAt));
  const event = digest.recent.find(e => e.type === 'lead_turn_parked');
  assert.ok(awayEventLabel(event).includes(parked.parkedTurns[0].resetsAt));
  assert.equal(assistant(parked, message.assistantMsg.id).contract.checks.some((c) => /verified|✓/i.test(c.name)), false);

  const followUpText = 'Keep this behind the parked turn';
  const followUp = await hub.request(`/api/leads/${id}/message`, { text: followUpText, allowAutoRoute: true });
  assert.equal(followUp.status, 202);
  assert.equal(followUp.data.position, 2);
  assert.equal(followUp.data.leadId, id);
  assert.equal(attempts.filter((row) => row.prompt?.includes(followUpText)).length, 0);
  const stored = JSON.parse(fs.readFileSync(hub.harness.stateFile, 'utf8')).leads.find((lead) => lead.id === id);
  assert.equal(stored.parkedTurns, undefined);
  assert.equal(stored.queue[0].wait.replyId, message.assistantMsg.id);
  assert.equal(stored.queue[1].id, followUp.data.queueId);
  await hub.harness.close();
  hub = await boot(stateDir, script);
  assert.equal((await hub.getLead(id)).parkedTurns[0].replyId, message.assistantMsg.id);
  await hub.mutate({ action: 'toggle', id: 'acc-claude-local', enabled: true });
  const done = await eventually(() => hub.getLead(id), (lead) => assistant(lead, message.assistantMsg.id)?.provider === 'claude'
    && assistant(lead, message.assistantMsg.id)?.streaming === false && worker(lead, workerId)?.status === 'done'
    && lead.queue.count === 0 && lead.status === 'ready');
  assert.equal(done.messages.filter((m) => m.id === message.userMsg.id).length, 1);
  assert.equal(done.messages.filter((m) => m.id === message.assistantMsg.id).length, 1);
  assert.equal(done.workers.filter((w) => w.id === workerId).length, 1);
  assert.equal(done.parkedTurns, undefined);
  assert.equal(worker(done, workerId).subscriptionWait, undefined);
  assert.equal(worker(done, workerId).failover.toProvider, 'claude');
  assert.equal(taskAttempts(attempts).length, 4);
  const leadWake = attempts.findIndex((row) => row.prompt?.includes('Resume the existing lead task') && row.provider === 'claude');
  const queuedLaunch = attempts.findIndex((row) => row.prompt?.split('\n\nTo delegate distinct Work tasks,')[0].endsWith(followUpText));
  assert.ok(leadWake >= 0 && queuedLaunch > leadWake);
  assert.equal(attempts.filter((row) => row.prompt?.split('\n\nTo delegate distinct Work tasks,')[0].endsWith(followUpText)).length, 1);
  assert.equal(done.messages.filter((row) => row.queueId === followUp.data.queueId).length, 1);
  const workerRetry = attempts.slice(1).find((row) => row.prompt.includes('Read existing worker file'));
  assert.ok(workerRetry);
  assert.match(workerRetry.prompt, NO_REPEAT);
  await hub.harness.store.flush();
  const journal = fs.readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8');
  assert.match(journal, /"type":"lead_turn_resumed"/);
  assert.match(journal, /"type":"worker_resumed"/);
});

test('a checked reset admits the same worker once, while operator-stopped waiting work remains stopped', async (t) => {
  const root = fixtureFolder(t);
  const attempts = [];
  const hub = await boot(path.join(root, 'state'), { attempts, response: () => ({ text: 'Reset admitted worker' }) });
  await configureAccounts(hub, root, { claudeEnabled: false });
  const { id } = await hub.addLead(root);
  const reset = new Date(Date.now() + 1600).toISOString();
  await hub.mutate({ action: 'update', id: 'acc-codex-local', catalog: { status: 'limited', resetAt: reset } });
  const send = async (objective) => hub.request(`/api/leads/${id}/workers`, { provider: 'auto', objective });
  const first = await send('Wait for quota');
  assert.equal(first.status, 202, JSON.stringify(first.data));
  assert.equal(first.data.worker.subscriptionWait.resetsAt, reset);
  const second = await send('Do not run this worker');
  assert.equal(second.status, 202);
  const msg = await hub.request(`/api/leads/${id}/message`, { text: 'Do not run this turn' });
  assert.equal(msg.status, 200);
  assert.equal((await hub.request(`/api/leads/${id}/interrupt`, {})).data.interrupted, true);
  const stopped = await hub.request(`/api/leads/${id}/workers/${second.data.worker.id}/stop`, {});
  assert.equal(stopped.data.stopped, true);
  const done = await eventually(() => hub.getLead(id), (lead) => worker(lead, first.data.worker.id)?.status === 'done');
  assert.equal(worker(done, second.data.worker.id).status, 'stopped');
  assert.equal(assistant(done, msg.data.assistantMsg.id).turnStatus, 'interrupted');
  const [admitted, ...unexpected] = taskAttempts(attempts);
  assert.equal(unexpected.length, 0);
  assert.match(admitted.prompt, /Wait for quota$/);
  assert.doesNotMatch(admitted.prompt, NO_REPEAT);
});

test('a live-style worker rotates within the vendor and crosses vendors with the original worker id', async (t) => {
  const root = fixtureFolder(t);
  const attempts = [];
  const hub = await boot(path.join(root, 'state'), { attempts, response: ({ provider }) => provider === 'codex'
    ? { limit: true, text: 'Usage limit reached', partial: 'Worker inspected fixture' }
    : { text: 'Worker completed after failover' } });
  const profiles = await configureAccounts(hub, root, { secondCodex: true });
  await hub.mutate({ action: 'reorder', order: ['acc-codex-local', 'cx-backup', 'acc-claude-local'] });
  await hub.mutate({ action: 'set_rotation', rotation: 'strict' });
  const { id } = await hub.addLead(root, { provider: 'claude' });
  const dispatched = await hub.request(`/api/leads/${id}/dispatch-worker`, { provider: 'auto', objective: 'Review the fixture' });
  assert.equal(dispatched.status, 201, JSON.stringify(dispatched.data));
  const work = dispatched.data.worker.id;
  const lead = await eventually(() => hub.getLead(id), (value) => worker(value, work)?.status === 'done');
  const admitted = taskAttempts(attempts);
  assert.deepEqual(admitted.map((a) => a.profile), [profiles.codex, profiles.codexBackup, profiles.claude]);
  for (const { prompt } of admitted.slice(1)) {
    assert.match(prompt, NO_REPEAT);
    assert.match(prompt, /Worker inspected fixture/);
    assert.match(prompt, /Review the fixture/);
  }
  assert.equal(lead.workers.filter((row) => row.id === work).length, 1);
  assert.equal(worker(lead, work).provider, 'claude');
  assert.equal(worker(lead, work).vendorChoice, 'auto');
  assert.match(worker(lead, work).output, /Worker completed after failover/);
});

const CAPACITY = 'Selected model is at capacity. Please try a different model.';
const AUTH_FAILURE = 'workspace routing discovery unauthorized (401)';

test('Codex lead and worker retry capacity once with the next advertised model and the same subscription', async (t) => {
  const root = fixtureFolder(t);
  const attempts = [];
  const secret = `thrun_${'c'.repeat(43)}`;
  const hub = await boot(path.join(root, 'state'), {
    attempts,
    models: ['gpt-6.2-sol', 'gpt-6.1-sol'],
    response: ({ model, prompt }) => model === 'gpt-6.2-sol' || prompt.includes('Fail twice')
      ? { error: { message: CAPACITY }, partial: 'Previous model placed a checkpoint', notice: CAPACITY,
          trace: { command: 'First attempt', secret } }
      : { text: 'Alternate model replied', trace: { command: 'Second attempt', output: 'Checked output', secret } },
  });
  const profiles = await configureAccounts(hub, root, { secondCodex: true });
  const { id } = await hub.addLead(root, { accountId: 'acc-codex-local' });
  const send = async (text) => (await hub.request(`/api/leads/${id}/message`, { text })).data.assistantMsg.id;
  const replyId = await send('Try the alternative model');
  const lead = await eventually(() => hub.getLead(id), (value) => assistant(value, replyId)?.contract);
  const reply = assistant(lead, replyId);
  assert.equal(reply.modelId, 'gpt-6.1-sol');
  assert.equal(lead.model, 'gpt-6.1-sol');
  assert.equal(lead.modelShort, 'GPT-6.1 Sol');
  assert.equal(reply.failover, undefined);
  assert.equal(reply.modelFailover.toModel, 'gpt-6.1-sol');
  assert.match(reply.text, /Model at capacity.*gpt-6.1-sol/);
  assert.match(attempts[1].prompt, NO_REPEAT);
  assert.match(attempts[1].prompt, /Previous model placed a checkpoint/);
  const calls = reply.toolEvents.filter((entry) => entry.kind === 'tool');
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].id, calls[1].id);
  assert.deepEqual(calls.map(({ status, output }) => [status, output]), [['error', ''], ['done', 'Checked output']]);
  assert.ok(reply.toolEvents.some((entry) => entry.kind === 'notice' && entry.name === 'codex' && entry.input === CAPACITY));
  assert.equal(reply.thinking.includes(secret), false);

  const dispatched = await hub.request(`/api/leads/${id}/workers`, { provider: 'codex', model: 'gpt-6.2-sol', objective: 'Fail twice' });
  assert.equal(dispatched.status, 201);
  const workerId = dispatched.data.worker.id;
  const done = await eventually(() => hub.getLead(id), (value) => worker(value, workerId)?.status === 'failed');
  assert.equal(worker(done, workerId).modelFailover.toModel, 'gpt-6.1-sol');
  assert.equal(worker(done, workerId).subscriptionWait, undefined);
  assert.deepEqual(taskAttempts(attempts).map((a) => [a.model, a.profile]), [
    ['gpt-6.2-sol', profiles.codex], ['gpt-6.1-sol', profiles.codex],
    ['gpt-6.2-sol', profiles.codex], ['gpt-6.1-sol', profiles.codex],
  ]);
  const telogins = (await hub.request('/api/telogins')).data;
  assert.ok(telogins.accounts.every((row) => !row.isLimited && !row.needsSignIn));
});

test('Codex 401 switches subscriptions, persists needs-sign-in, and clears only through an explicit recheck', async (t) => {
  const root = fixtureFolder(t);
  const stateDir = path.join(root, 'state');
  const attempts = [];
  let profiles;
  let repaired = false;
  const script = { attempts, response: ({ profile }) => !repaired && profile === profiles.codex
    ? { notice: AUTH_FAILURE, error: { message: 'Connection closed' } }
    : { text: 'Healthy subscription replied' } };
  let hub = await boot(stateDir, script);
  profiles = await configureAccounts(hub, root, { secondCodex: true, claudeEnabled: false });
  await hub.mutate({ action: 'set_rotation', rotation: 'strict' });
  const { id } = await hub.addLead(root, { accountId: 'acc-codex-local' });

  const result = await hub.request(`/api/leads/${id}/message`, { text: 'Verify a sign-in failure handoff' });
  const replyId = result.data.assistantMsg.id;
  const done = await eventually(() => hub.getLead(id), (value) => assistant(value, replyId)?.contract);
  assert.equal(assistant(done, replyId).failover.reasonKind, 'needs-sign-in');
  assert.match(assistant(done, replyId).text, /sign-in failure/i);
  assert.ok(assistant(done, replyId).toolEvents.some((entry) =>
    entry.kind === 'notice' && entry.name === 'codex' && entry.input === AUTH_FAILURE && entry.status === 'error'));
  assert.ok(done.workers.some((worker) => worker.logs.some((line) => line.includes(AUTH_FAILURE))));
  assert.deepEqual(attempts.map((row) => row.profile), [profiles.codex, profiles.codexBackup]);
  assert.match(attempts[1].prompt, NO_REPEAT);
  await hub.harness.close();
  hub = await boot(stateDir, script);
  const readAccount = async () => (await hub.request('/api/telogins')).data.accounts.find((row) => row.id === 'acc-codex-local');
  const disabled = await readAccount();
  assert.equal(disabled.health, 'needs-sign-in');
  assert.equal(disabled.isLimited, false);
  await hub.mutate({ action: 'toggle', id: 'cx-backup', enabled: false });
  const waiting = await hub.request(`/api/leads/${id}/workers`, { provider: 'codex', objective: 'Wait for sign-in repair' });
  assert.equal(waiting.status, 202);
  assert.equal(waiting.data.worker.subscriptionWait.reasonKind, 'needs-sign-in');
  assert.equal(waiting.data.worker.receipt.limitReached, undefined);
  repaired = true;
  await hub.mutate({ action: 'clear_sign_in', id: 'acc-codex-local' });
  await eventually(() => hub.getLead(id), (value) => worker(value, waiting.data.worker.id)?.status === 'done');
  assert.equal((await readAccount()).needsSignIn, false);
  assert.equal(attempts.at(-1).profile, profiles.codex);
});

test('a restart retry that switches vendors sends one caution and one copy of the request', async (t) => {
  const root = fixtureFolder(t);
  const dir = path.join(root, 'state');
  const attempts = [];
  const text = 'Inspect a unique retained result';
  const reset = Math.floor(Date.now() / 1000) + 3600;
  let started = false;
  const script = { attempts, response: ({ provider }) => !started
    ? { hold: true, partial: 'Previous files might exist' }
    : (provider === 'codex' ? { limit: true, text: 'Usage limit reached.', reset } : { text: 'Checked result' }) };
  let hub = await boot(dir, script);
  await configureAccounts(hub, root);
  const { id } = await hub.addLead(root);
  const result = await hub.request(`/api/leads/${id}/message`, { text });
  await eventually(() => hub.getLead(id), (lead) => assistant(lead, result.data.assistantMsg.id)?.text === 'Previous files might exist');
  await hub.harness.close();
  started = true;
  hub = await boot(dir, script);
  const done = await eventually(() => hub.getLead(id), (lead) => lead.messages.some((msg) =>
    msg.resumedFromMessageId === result.data.assistantMsg.id && msg.contract && msg.provider === 'claude'));
  assert.deepEqual(attempts.map(({ provider }) => provider), ['codex', 'codex', 'claude']);
  assert.equal(attempts[1].opened, 'thread/resume');
  assert.match(attempts[1].prompt, /Check the current state of the folder first/);
  assert.match(attempts[2].prompt, NO_REPEAT);
  assert.doesNotMatch(attempts[2].prompt, /Check the current state of the folder first/);
  assert.equal(attempts[2].prompt.split(text).length - 1, 1);
  assert.equal(done.messages.filter((msg) => msg.role === 'user' && msg.text === text).length, 1);
});

test('restart resumes the verified native session of an in-flight cross-vendor attempt', async (t) => {
  const root = fixtureFolder(t);
  const dir = path.join(root, 'state');
  const attempts = [];
  const text = 'Inspect an interrupted fallback run';
  const reset = Math.floor(Date.now() / 1000) + 3600;
  let restarted = false;
  const script = { attempts, response: ({ provider }) => provider === 'codex'
    ? { limit: true, text: 'Usage limit reached.', reset }
    : (restarted ? { text: 'Recovered fallback session' } : { hold: true }) };
  let hub = await boot(dir, script);
  await configureAccounts(hub, root);
  const { id } = await hub.addLead(root);
  const original = await hub.request(`/api/leads/${id}/message`, { text });
  await eventually(() => {
    try {
      return JSON.parse(fs.readFileSync(hub.harness.stateFile, 'utf8')).leads.find((lead) => lead.id === id)?.inflight?.session;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return null;
    }
  }, (session) => session?.provider === 'claude');
  await hub.harness.close();
  restarted = true;
  hub = await boot(dir, script);
  const done = await eventually(() => hub.getLead(id), (lead) => lead.messages.some((msg) =>
    msg.resumedFromMessageId === original.data.assistantMsg.id && msg.contract && msg.provider === 'claude'));
  assert.deepEqual(attempts.map(({ provider }) => provider), ['codex', 'claude', 'claude']);
  assert.ok(attempts[2].args.includes('--resume'));
  assert.equal(attempts[2].args[attempts[2].args.indexOf('--resume') + 1], 'thread-2');
  assert.equal(done.provider, 'claude');
  assert.equal(done.model, 'claude-opus-5-5');
  assert.equal(done.messages.filter((msg) => msg.role === 'user' && msg.text === text).length, 1);
});

test('a quota-parked reply retains its scrubbed traces when it wakes after restart', async (t) => {
  const root = fixtureFolder(t);
  const stateDir = path.join(root, 'state');
  const secret = `thrun_${'p'.repeat(43)}`;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const script = { attempts: [], response: ({ provider }) => provider === 'codex'
    ? { limit: true, text: 'Usage limit reached.', reset, trace: { command: 'Inspect retained evidence', secret } }
    : { text: 'Recovered on another subscription' } };
  let hub = await boot(stateDir, script);
  await configureAccounts(hub, root, { claudeEnabled: false });
  const { id } = await hub.addLead(root);
  const started = await hub.request(`/api/leads/${id}/message`, { text: 'Retain this trace across parking' });
  const replyId = started.data.assistantMsg.id;
  const parked = await eventually(() => hub.getLead(id), (lead) => lead.parkedTurns?.length === 1);
  const original = assistant(parked, replyId);
  assert.ok(original.toolEvents.some((entry) => entry.id === 'reused-call' && entry.status === 'error'));
  assert.equal(original.thinking.includes(secret), false);
  await hub.harness.close();

  hub = await boot(stateDir, script);
  await hub.mutate({ action: 'toggle', id: 'acc-claude-local', enabled: true });
  const ready = await eventually(() => hub.getLead(id), (lead) => lead.status === 'ready'
    && assistant(lead, replyId)?.provider === 'claude');
  const reply = assistant(ready, replyId);
  assert.deepEqual(reply.toolEvents, original.toolEvents);
  assert.equal(reply.thinking, original.thinking);
  assert.equal(ready.messages.filter((message) => message.id === replyId).length, 1);
  assert.deepEqual(script.attempts.map(({ provider }) => provider), ['codex', 'claude']);
});

test('restart continues an in-flight attempt on the second subscription of the same vendor before touching another vendor', async (t) => {
  const root = fixtureFolder(t);
  const dir = path.join(root, 'state');
  const attempts = [];
  const text = 'Inspect an interrupted second-seat run';
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const backupProfile = path.join(root, 'codexBackup');
  let restarted = false;
  const script = { attempts, response: ({ profile }) => profile !== backupProfile
    ? { limit: true, text: 'Usage limit reached.', reset }
    : (restarted ? { text: 'Recovered second-seat session' } : { hold: true }) };
  let hub = await boot(dir, script);
  const profiles = await configureAccounts(hub, root, { secondCodex: true });
  await hub.mutate({ action: 'set_rotation', rotation: 'strict' });
  await hub.mutate({ action: 'update', id: 'cx-backup', fallbackOnly: true });
  const { id } = await hub.addLead(root, { accountId: 'acc-codex-local' });
  const original = await hub.request(`/api/leads/${id}/message`, { text });
  await eventually(() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8')).leads[0]?.inflight?.session;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return null;
    }
  }, (session) => attempts.length === 2 && JSON.stringify(session || {}).includes('thread-2'));
  await hub.harness.close();
  restarted = true;
  hub = await boot(dir, script);
  const done = await eventually(() => hub.getLead(id), (lead) => lead.messages.some((msg) =>
    msg.resumedFromMessageId === original.data.assistantMsg.id && msg.contract && /Recovered second-seat session/.test(msg.text || '')));
  assert.deepEqual(attempts.map(({ provider }) => provider), ['codex', 'codex', 'codex']);
  assert.deepEqual(attempts.map(({ profile }) => profile), [profiles.codex, profiles.codexBackup, profiles.codexBackup]);
  const continued = attempts[2];
  assert.equal(continued.opened, 'thread/resume', JSON.stringify([continued.opened, continued.threadId, String(continued.prompt).slice(0, 300)]));
  assert.equal(continued.threadId, 'thread-2');
  assert.equal(done.provider, 'codex');
  assert.equal(done.messages.filter((msg) => msg.role === 'user' && msg.text === text).length, 1);
});

test('a TE Orch lead moves to another vendor on a usage limit', async (t) => {
  const root = fixtureFolder(t);
  const attempts = [];
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const hub = await boot(path.join(root, 'state'), { attempts, response: ({ provider }) => provider === taskAttempts(attempts)[0]?.provider
    ? { limit: true, text: 'Usage limit reached.', reset }
    : { text: 'Finished on the other vendor' } });
  await configureAccounts(hub, root);
  const lead = await hub.addLead(root, { provider: 'te', model: 'orch', effort: 'auto', fleetMode: 'off' });
  assert.equal(lead.te?.kind, 'orch', JSON.stringify(lead.te));
  const sent = await hub.request(`/api/leads/${lead.id}/message`, { text: 'Cross vendors when the first is at its limit' });
  assert.ok(sent.status === 200 || sent.status === 202, JSON.stringify(sent.data).slice(0, 300));
  const done = await eventually(() => hub.getLead(lead.id), (value) => value.status === 'ready'
    && value.messages.some((msg) => msg.role === 'assistant' && !msg.streaming && /Finished on the other vendor/.test(msg.text || '')));
  const vendors = [...new Set(taskAttempts(attempts).map((row) => row.provider))];
  assert.equal(vendors.length, 2, `the limit on ${vendors[0]} moved the turn to another vendor: ${JSON.stringify(taskAttempts(attempts).map((row) => row.provider))}`);
  assert.equal(done.te?.kind, 'orch');
  assert.equal(done.messages.filter((msg) => msg.role === 'user' && /Cross vendors when the first/.test(msg.text || '')).length, 1);
});

test('away suppresses the legacy stopped duplicate for a parked turn and retains a subsequent real stop', () => {
  const digest = createAwayDigest(new Date(1000), '20', new Date(3000));
  digest.visit({ type: 'lead_turn_parked', leadId: 'lead', replyId: 'turn' }, 999);
  digest.visit({ type: 'lead_turn_finished', leadId: 'lead', turnId: 'turn', status: 'stopped', reason: 'subscription_limit' }, 1001);
  digest.visit({ type: 'lead_turn_resumed', leadId: 'lead', replyId: 'turn' }, 2000);
  digest.visit({ type: 'lead_turn_finished', leadId: 'lead', turnId: 'turn', status: 'stopped', reason: 'subscription_limit' }, 2001);
  assert.equal(digest.result({ oldestAt: null }).totals.turnsStopped, 1);
});

test('continuation checks the Claude launch model before ranking subscriptions', t => {
  const accounts = createLocalTeloginsStore({ stateDir: fixtureFolder(t) });
  for (const provider of CLI_VENDORS) {
    assert.ok(accounts.applyMutation({action:'toggle', id:`acc-${provider}-local`, enabled:true}).ok);
  }
  const opts = { provider:'claude', providers:['claude','codex'], claudeModel:'claude-opus-4-6' };
  const pick = overrides => accounts.subscriptionContinuation('local', {...opts,...overrides});
  const original = pick().account;
  assert.equal(pick().provider, 'claude');
  assert.ok(accounts.markModelCreditRequired(original, opts.claudeModel, 'local'));
  assert.equal(pick().provider, 'codex');
  assert.equal(pick({probeUnknown:true, claudeModel:opts.claudeModel+'[1m]'}).provider, 'codex');
  assert.equal(pick({allowedAccountIds:new Set([original.id])}).account, null);
  assert.equal(pick({claudeModel:'claude-sonnet-4-6'}).account.id, original.id);
  assert.equal(pick({nowMs: Date.now() + 16 * 60_000}).account.id, original.id);
});


for (const role of ['lead', 'worker']) {
  test(`a ${role} waits for a real subscription reset when fallback needs model credits`, async t => {
    const root = fixtureFolder(t);
    const stateDir = path.join(root, 'state');
    const attempts = [];
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const script = { attempts, response: () => ({ limit: true, text: 'Usage limit reached.', reset }) };
    const setup = await boot(stateDir, script);
    const profiles = await configureAccounts(setup, root);
    await setup.harness.close();
    const store = createLocalTeloginsStore({ stateDir });
    const model = resolveProviderModel('claude', null).id;
    assert.ok(store.markModelCreditRequired({ id:'acc-claude-local', profileDir:profiles.claude }, model, 'local'));
    const hub = await boot(stateDir, script);
    const { id } = await hub.addLead(root);
    if (role === 'worker') {
      const dispatched = await hub.request(`/api/leads/${id}/workers`, { provider:'codex', objective:'Read the test file' });
      assert.equal(dispatched.status, 201);
      const getWorker = lead => worker(lead, dispatched.data.worker.id);
      const result = await eventually(() => hub.getLead(id), lead => ['waiting-for-reset', 'failed'].includes(getWorker(lead)?.status));
      assert.equal(getWorker(result).status, 'waiting-for-reset');
    } else {
      const sent = await hub.request(`/api/leads/${id}/message`, { text:'Read the test file' });
      const replyId = sent.data.assistantMsg.id;
      const result = await eventually(() => hub.getLead(id), lead => assistant(lead, replyId)?.streaming === false);
      assert.equal(assistant(result, replyId).turnStatus, 'waiting-for-reset');
      assert.equal(result.parkedTurns[0].resetsAt, new Date(reset * 1000).toISOString());
    }
    assert.deepEqual(taskAttempts(attempts).map(row => row.provider), ['codex']);
  });
}

