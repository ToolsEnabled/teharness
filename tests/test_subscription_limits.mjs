import { healthyResources } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFixtureChild } from './fixture-cli-child.mjs';

import {
  parseResetTime,
  detectClaudeLimit,
  detectCodexLimit,
  detectAgyLimit,
  detectGrokLimit,
} from '../server/lib/subscription-limits.mjs';
import { createCliDriver } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('rejected account settings preserve persisted values and the active route', t => {
  const dir = mkTempDir('teharness-settings-validation-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createLocalTeloginsStore({ stateDir: dir });
  const previous = fs.readFileSync(store.filePath, 'utf8');
  const before = store.getPublicSnapshot();
  const account = before.accounts.find(a => a.provider === 'codex');
  for (const [mutation, status] of [
    [{ action: 'set_teci_api', enabled: true, url: 'not a URL' }, 400],
    [{ action: 'set_connect', enabled: true, mode: 'managed', relayUrl: 'invalid' }, 400],
    [{ action: 'update', id: account.id, enabled: !account.enabled, label: 'proposed change', profileDir: path.join(dir, 'absent') }, 400],
  ]) {
    assert.equal(store.applyMutation(mutation).status, status);
    assert.equal(fs.readFileSync(store.filePath, 'utf8'), previous);
  }
  store.setDriverProbes({ codex: { version: 'previous' } });
  const rejected = store.applyMutation({ action: 'test', id: 'missing-test-account' }, {
    probes: { codex: { version: 'uncommitted' } },
  });
  assert.equal(rejected.status, 404);
  assert.equal(store.getDriverProbes().codex.version, 'previous');
  assert.equal(fs.readFileSync(store.filePath, 'utf8'), previous);
  const after = store.getPublicSnapshot();
  assert.deepEqual(after.teciApi, before.teciApi);
  assert.deepEqual(after.connect, before.connect);
  assert.deepEqual(after.failoverOrder, before.failoverOrder);
  assert.deepEqual(after.accounts.map(a => [a.id, a.label, a.enabled]), before.accounts.map(a => [a.id, a.label, a.enabled]));
  const readOnly = createLocalTeloginsStore({ stateDir: dir, readOnly: true });
  assert.equal(readOnly.applyMutation({ action: 'toggle', id: account.id }).status, 403);
  readOnly.refreshDetection();
  readOnly.getPublicSnapshot();
  assert.equal(fs.readFileSync(store.filePath, 'utf8'), previous);
});

test('storage failures roll back account, connection and local-only HTTP settings, then allow retry', async t => {
  const dir = mkTempDir('teharness-settings-write-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const harness = createHarnessServer({ stateDir: dir, port: 0, host: '127.0.0.1', execMode: 'preview' });
  try {
    const { url } = await harness.listen();
    const post = (route, data) => fetch(url + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    const readStableSettings = async () => {
      const data = await fetch(url + '/api/settings').then(r => r.json());
      const { currentCpuPercent: _topCpu, settings, ...rest } = data;
      if (settings && typeof settings === 'object') {
        const { currentCpuPercent: _nestedCpu, ...stableSettings } = settings;
        return { ...rest, settings: stableSettings };
      }
      return rest;
    };
    const initial = await readStableSettings();
    const store = harness.teloginsStore;
    const account = store.getPublicSnapshot().accounts.find(a => a.provider === 'codex');
    const before = store.getConnectConfig();
    const mutation = { action: 'toggle', id: account.id, enabled: !account.enabled };
    const file = store.filePath, backup = file + '.test-backup';
    fs.renameSync(file, backup);
    fs.mkdirSync(file);
    try {
      for (const [route, data] of [
        ['/api/telogins', mutation],
        ['/api/connect', { enabled: true, mode: 'managed' }],
        ['/api/settings', { uiTheme: initial.uiTheme === 'dark' ? 'light' : 'dark', offloadPolicy: 'local-only' }],
      ]) {
        const response = await post(route, data);
        assert.equal(response.status, 503);
        assert.equal((await response.json()).error, 'account_settings_not_saved');
      }
      assert.equal(store.markAccountLimited(account.id), null);
      assert.equal(store.getPublicSnapshot().accounts.find(a => a.id === account.id).enabled, account.enabled);
      assert.equal(store.getPublicSnapshot().accounts.find(a => a.id === account.id).isLimited, false);
      assert.deepEqual(store.getConnectConfig(), before);
      assert.deepEqual(await readStableSettings(), initial);
      assert.equal(fs.readdirSync(dir).some(n => n.startsWith('telogins-local.json.tmp.')), false);
    } finally {
      fs.rmdirSync(file);
      fs.renameSync(backup, file);
    }
    assert.equal((await post('/api/telogins', mutation)).status, 200);
    const reopened = createLocalTeloginsStore({ stateDir: dir, readOnly: true });
    assert.equal(reopened.getPublicSnapshot().accounts.find(a => a.id === account.id).enabled, !account.enabled);
  } finally {
    await harness.close();
  }
});

test('an unreadable existing account file is preserved until it is repaired', t => {
  const dir = mkTempDir('teharness-settings-repair-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'telogins-local.json');
  // Private (0600) like the file TEHarness writes: this checks an unreadable file, not a loose one.
  fs.writeFileSync(file, '{', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const store = createLocalTeloginsStore({ stateDir: dir });
  const change = { action: 'set_byo_local', enabled: true, url: 'http://127.0.0.1:43210' };
  assert.equal(store.applyMutation(change).status, 503);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  fs.writeFileSync(file, JSON.stringify({ teciApiEnabled: true, apiUrl: 'http://127.0.0.1:43211' }));
  assert.equal(store.applyMutation(change).ok, true);
  assert.equal(store.isTeciApiEnabled(), true);
  assert.equal(store.getApiUrl(), 'http://127.0.0.1:43211');
});

function makeFakeAgent() {
  const proc = createFixtureChild();
  return {
    proc,
    say: (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`),
  };
}

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };

async function pollUntil(fn, timeoutMs = 4000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

test('parseResetTime parses Claude wall-clock TZ, dated TZ, epoch seconds, and relative durations', () => {
  // 2026-12-01T20:00:00-08:00 == 2026-12-02T04:00:00.000Z
  const nowMs = Date.parse('2026-12-02T04:00:00.000Z');

  const fiveHour = parseResetTime("You've hit your 5-hour limit · resets 11:10pm (America/Los_Angeles)", { nowMs });
  assert.equal(fiveHour.resetsAt, '2026-12-02T07:10:00.000Z');
  assert.equal(fiveHour.resetsAtText, '11:10pm (America/Los_Angeles)');

  const weekly = parseResetTime("You've hit your weekly limit · resets Dec 3, 8pm (America/Los_Angeles)", { nowMs });
  assert.equal(weekly.resetsAt, '2026-12-04T04:00:00.000Z');
  assert.equal(weekly.resetsAtText, 'Dec 3, 8pm (America/Los_Angeles)');

  const rel = parseResetTime('⚠️ Individual quota reached. Please upgrade your subscription. Resets in 2h30m15s.', { nowMs });
  assert.equal(rel.resetsAt, new Date(nowMs + (2 * 3600 + 30 * 60 + 15) * 1000).toISOString());
  assert.equal(rel.resetsAtText, 'in 2h30m15s');

  const fromEpoch = parseResetTime('', { nowMs, epoch: 1796195400 });
  assert.equal(fromEpoch.resetsAt, new Date(1796195400 * 1000).toISOString());
});

test('Recorded Claude Code synthetic rate_limit record + benign result is detected as limit_reached, never done', async () => {
  // Ground-truth structure observed in real Claude Code session records
  const resetsAtSec = Math.floor(Date.now() / 1000) + 3600;
  const syntheticAssistant = {
    type: 'assistant',
    error: 'rate_limit',
    isApiErrorMessage: true,
    apiError: 'usage_limit_reached',
    apiErrorStatus: 429,
    apiErrorType: 'rate_limit_error',
    apiErrorParams: {
      rate_limit_info: {
        status: 'rejected',
        resetsAt: resetsAtSec,
        rateLimitType: 'five_hour',
        overageStatus: 'rejected',
      },
      plan_limit_line: "You've hit your 5-hour limit · resets 11:10pm (America/Los_Angeles)",
    },
    quotaLimits: {
      status: 'rejected',
      resetsAt: resetsAtSec,
      rateLimitType: 'five_hour',
      overageStatus: 'rejected',
    },
    message: {
      model: '<synthetic>',
      stop_reason: 'stop_sequence',
      content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 11:10pm (America/Los_Angeles)" }],
    },
  };

  // Normal prose mentioning the phrase must NOT trigger false positive
  const normalProse = {
    type: 'assistant',
    message: {
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: "You've hit your 5-hour limit is an example message in our docs." }],
    },
  };
  assert.equal(detectClaudeLimit(normalProse), null);

  // rate_limit_event with allowed_warning or overageStatus=allowed must NOT trigger
  assert.equal(detectClaudeLimit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: resetsAtSec } }), null);
  assert.equal(detectClaudeLimit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', overageStatus: 'allowed', resetsAt: resetsAtSec } }), null);

  // Full driver stream: synthetic assistant limit record followed by result with is_error: false
  const agent = makeFakeAgent();
  const driver = createCliDriver('claude', { cwd: process.cwd(), spawnImpl: () => agent.proc });
  const events = [];
  driver.onEvent((e) => events.push(e));
  await driver.startThread({});
  await driver.sendTurn('hello');
  agent.say({ type: 'system', subtype: 'init', session_id: 's-1' });
  agent.say(syntheticAssistant);
  agent.say({ type: 'result', is_error: false, stop_reason: 'stop_sequence', result: "You've hit your 5-hour limit · resets 11:10pm (America/Los_Angeles)" });
  await settle();

  const end = events.find((e) => e.type === 'turn_completed');
  assert.ok(end);
  assert.equal(end.status, 'failed');
  assert.equal(end.stopReason, 'subscription_limit_reached');
  assert.equal(end.limitReached, true);
  assert.equal(end.limitInfo.resetsAt, new Date(resetsAtSec * 1000).toISOString());
  assert.equal(end.limitInfo.resetsAtText, '11:10pm (America/Los_Angeles)');
  assert.equal(end.limitInfo.rateLimitType, 'five_hour');
});

test('Recorded Codex, Antigravity, and Grok limit stream records are detected accurately', async () => {
  const resetsAtSec = Math.floor(Date.now() / 1000) + 7200;

  // 1. Codex: account/rateLimits/updated + error(usageLimitExceeded) + turn/completed(failed)
  const codexAgent = makeFakeAgent();
  const codexDriver = createCliDriver('codex', { cwd: process.cwd(), spawnImpl: () => codexAgent.proc });
  const codexEvents = [];
  codexDriver.onEvent((e) => codexEvents.push(e));
  const sent = [];
  codexAgent.proc.stdin.on('data', (chunk) => sent.push(JSON.parse(chunk.toString())));
  const opening = codexDriver.startThread({});
  assert.deepEqual(sent.map((m) => m.method), ['initialize']);
  codexAgent.say({ id: sent[0].id, result: { userAgent: 'fixture' } });
  await settle();
  assert.deepEqual(sent.map((m) => m.method), ['initialize', 'initialized', 'thread/start']);
  codexAgent.say({ id: sent[2].id, result: { thread: { id: 'native-thread-1' } } });
  assert.equal((await opening).threadId, 'native-thread-1');
  const sending = codexDriver.sendTurn('hello');
  assert.equal(sent[3].method, 'turn/start');
  assert.equal(sent[3].params.threadId, 'native-thread-1');
  codexAgent.say({ id: sent[3].id, result: { turn: { id: 't1' } } });
  await sending;
  codexAgent.say({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, resetsAt: resetsAtSec }, rateLimitReachedType: 'five_hour' } } });
  codexAgent.say({ jsonrpc: '2.0', method: 'error', params: { willRetry: false, error: { message: 'Usage limit reached', codexErrorInfo: 'usageLimitExceeded' } } });
  codexAgent.say({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't1', status: 'failed', error: { message: 'Usage limit reached', codexErrorInfo: 'usageLimitExceeded' } } } });
  await settle();
  const codexEnd = codexEvents.find((e) => e.type === 'turn_completed');
  assert.equal(codexEnd.limitReached, true);
  assert.equal(codexEnd.stopReason, 'subscription_limit_reached');
  assert.equal(codexEnd.limitInfo.resetsAt, new Date(resetsAtSec * 1000).toISOString());

  // 2. Antigravity: SUCCESS with standalone quota notice AND ERROR with RESOURCE_EXHAUSTED
  const agySuccessLimit = detectAgyLimit({
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: '⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h45m.',
    },
  });
  assert.ok(agySuccessLimit);
  assert.equal(agySuccessLimit.resetsAtText, 'in 1h45m');

  const agyErrLimit = detectAgyLimit({
    event: 'result',
    result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED: Individual quota reached. Resets in 30m.' },
  });
  assert.ok(agyErrLimit);
  assert.equal(agyErrLimit.resetsAtText, 'in 30m');

  // Normal agy prose discussing quota is NOT falsely flagged
  assert.equal(detectAgyLimit({
    event: 'result',
    result: { status: 'SUCCESS', response: 'Here is how we handle Individual quota reached errors in tests.' },
  }), null);

  // 3. Grok ACP JSON-RPC error
  const grokLimit = detectGrokLimit({ jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'quota exceeded, try again in 20m' } });
  assert.ok(grokLimit);
  assert.equal(grokLimit.resetsAtText, 'in 20m');

  assert.equal(detectCodexLimit({ method: 'turn/completed', params: { turn: { status: 'completed' } } }), null);
});

test('Server E2E: a pinned initial route and Automatic both fail over and skip a limited subscription', async () => {
  const stateDir = mkTempDir('teharness-limit-e2e-');
  const prof1 = mkTempDir('teharness-p1-');
  const prof2 = mkTempDir('teharness-p2-');
  const resetsAtSec = Math.floor(Date.now() / 1000) + 3600;
  const launches = [];

  const spawnImpl = (cmd, args, opts) => {
    const cfgDir = opts?.env?.CLAUDE_CONFIG_DIR || '';
    launches.push({ cmd, cfgDir });
    const agent = makeFakeAgent();
    agent.proc.stdin.on('data', () => {
      agent.say({ type: 'system', subtype: 'init', session_id: `sess-${launches.length}` });
      if (cfgDir === prof1) {
        agent.say({
          type: 'assistant',
          error: 'rate_limit',
          isApiErrorMessage: true,
          apiError: 'usage_limit_reached',
          apiErrorStatus: 429,
          apiErrorType: 'rate_limit_error',
          quotaLimits: { status: 'rejected', resetsAt: resetsAtSec, rateLimitType: 'five_hour', overageStatus: 'rejected' },
          message: {
            model: '<synthetic>',
            stop_reason: 'stop_sequence',
            content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 11:10pm (America/Los_Angeles)" }],
          },
        });
        agent.say({ type: 'result', is_error: false, stop_reason: 'stop_sequence', result: "You've hit your 5-hour limit · resets 11:10pm (America/Los_Angeles)" });
      } else {
        agent.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Answered cleanly on backup subscription #2' }] } });
        agent.say({ type: 'result', is_error: false, result: 'Answered cleanly on backup subscription #2', usage: { input_tokens: 50, output_tokens: 10 } });
      }
    });
    return agent.proc;
  };

  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    readResources: healthyResources,
    spawnImpl,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/usr/local/bin/${bin}` }),
  });
  const { url } = await harness.listen();
  try {
    // Replace default local claude account with two explicit subscriptions (prof1 = primary, prof2 = backup)
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update', id: 'acc-claude-local', label: 'Claude #1', profileDir: prof1 }),
    });
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add', id: 'acc-claude-2', provider: 'claude', label: 'Claude #2', profileDir: prof2 }),
    });

    // 1. A pinned initial route fails over for this turn and keeps the configured pin.
    const pinnedLead = (await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Pinned Claude', provider: 'claude', accountId: 'acc-claude-local', mode: 'READ' }),
    })).json()).lead;

    await fetch(`${url}/api/leads/${pinnedLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Check architecture' }),
    });
    const pinnedMsg = await pollUntil(async () => {
      const s = await (await fetch(`${url}/api/state`)).json();
      const l = s.leads.find((x) => x.id === pinnedLead.id);
      const m = [...(l?.messages || [])].reverse().find((x) => x.role === 'assistant');
      return m && !m.streaming && m.contract ? { lead: l, msg: m } : null;
    });
    assert.ok(pinnedMsg);
    assert.equal(pinnedMsg.msg.failover.fromAccountId, 'acc-claude-local');
    assert.equal(pinnedMsg.msg.failover.toAccountId, 'acc-claude-2');
    assert.equal(pinnedMsg.msg.failover.resetsAtText, '11:10pm (America/Los_Angeles)');
    assert.equal(pinnedMsg.lead.accountId, 'acc-claude-local');
    assert.equal(pinnedMsg.lead.workers[0].status, 'done');
    assert.match(pinnedMsg.msg.text, /Answered cleanly on backup subscription #2/);

    // Confirm Claude #1 is now marked rate-limited in /api/telogins
    const tel1 = await (await fetch(`${url}/api/telogins`)).json();
    const acc1 = tel1.accounts.find((a) => a.id === 'acc-claude-local');
    assert.equal(acc1.isLimited, true);
    assert.equal(acc1.health, 'rate-limited');
    assert.equal(acc1.limitedResetText, '11:10pm (America/Los_Angeles)');

    // 2. Clear limit, then run an Automatic lead -> hits limit on #1, automatically retries on #2, succeeds & reports failover!
    await fetch(`${url}/api/telogins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'clear_limit', id: 'acc-claude-local' }),
    });
    const autoLead = (await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Auto Claude', provider: 'claude', mode: 'READ' }),
    })).json()).lead;
    assert.equal(autoLead.accountId, null);

    launches.length = 0;
    await fetch(`${url}/api/leads/${autoLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Summarize server layout' }),
    });
    const autoDone = await pollUntil(async () => {
      const s = await (await fetch(`${url}/api/state`)).json();
      const l = s.leads.find((x) => x.id === autoLead.id);
      const m = [...(l?.messages || [])].reverse().find((x) => x.role === 'assistant');
      return m && !m.streaming && m.contract ? { lead: l, msg: m } : null;
    });
    assert.ok(autoDone);
    assert.deepEqual(launches.map((x) => x.cfgDir), [prof1, prof2]);
    assert.equal(autoDone.lead.workers[0].status, 'done');
    assert.equal(autoDone.msg.failover.fromAccountId, 'acc-claude-local');
    assert.equal(autoDone.msg.failover.toAccountId, 'acc-claude-2');
    assert.match(autoDone.msg.text, /Switched from \*\*Claude #1\*\*.*to \*\*Claude #2\*\*/);
    assert.match(autoDone.msg.text, /Answered cleanly on backup subscription #2/);

    // 3. Subsequent turn on Automatic lead skips limited Claude #1 directly and launches straight on Claude #2!
    launches.length = 0;
    await fetch(`${url}/api/leads/${autoLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Follow up question' }),
    });
    const nextDone = await pollUntil(async () => {
      const s = await (await fetch(`${url}/api/state`)).json();
      const l = s.leads.find((x) => x.id === autoLead.id);
      return l && l.status === 'ready' && l.totalTurns >= 2 ? l : null;
    });
    assert.ok(nextDone);
    assert.deepEqual(launches.map((x) => x.cfgDir), [prof2]);
    const away = await (await fetch(`${url}/api/away?since=2000-01-01T00:00:00Z`)).json();
    assert.equal(away.totals.limitsHit, 2);
    assert.equal(away.totals.failovers, 2);
    assert.equal(away.totals.turnsStopped, 0);
    assert.equal(away.totals.turnsFinished, 3);
    assert.equal(away.recent.filter((event) => event.type === 'lead_subscription_failover'
      && event.toAccountId === 'acc-claude-2').length, 2);
    assert.equal(away.recent.find((event) => event.type === 'lead_subscription_failover').toAccountId, 'acc-claude-2');
    assert.equal(away.recent.find((event) => event.type === 'account_limited').resetsAtText, '11:10pm (America/Los_Angeles)');
  } finally {
    await harness.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(prof1, { recursive: true, force: true });
    fs.rmSync(prof2, { recursive: true, force: true });
  }
});


test('Codex resumes with the selected native thread, forwards the tier/effort, and surfaces RPC errors', async () => {
  const agent = makeFakeAgent();
  const sent = [];
  agent.proc.stdin.on('data', (chunk) => sent.push(JSON.parse(chunk.toString())));
  const driver = createCliDriver('codex', {
    cwd: process.cwd(), mode: 'READ', model: 'chosen', effort: 'high', speedTier: 'fast',
    threadId: 'saved-native-id', spawnImpl: () => agent.proc,
  });
  const opening = driver.startThread({});
  agent.say({ id: sent[0].id + 20, result: { unexpected: true } });
  await settle();
  assert.equal(sent.length, 1, 'a mismatched reply cannot unlock session creation');
  agent.say({ id: sent[0].id, result: {} });
  await settle();
  const request = sent.at(-1);
  assert.equal(request.method, 'thread/resume');
  assert.equal(request.params.threadId, 'saved-native-id');
  assert.equal(request.params.model, 'chosen');
  assert.equal(request.params.sandbox, 'read-only');
  assert.equal(request.params.approvalPolicy, 'never');
  assert.equal(request.params.serviceTier, 'priority');
  agent.say({ id: request.id, result: { thread: { id: 'saved-native-id' } } });
  assert.equal((await opening).threadId, 'saved-native-id');
  const sending = driver.sendTurn('test');
  const turn = sent.at(-1);
  assert.equal(turn.method, 'turn/start');
  assert.equal(turn.params.threadId, 'saved-native-id');
  assert.equal(turn.params.effort, 'high');
  assert.equal(turn.params.serviceTier, 'priority');
  agent.say({ id: turn.id, error: { code: -32602, message: 'invalid turn' } });
  await assert.rejects(sending, /invalid turn/);
});

test('Codex startup fails cleanly when the child exits or returns an empty thread result', async () => {
  for (const outcome of ['exit', 'missing-id']) {
    const agent = makeFakeAgent();
    const sent = [];
    agent.proc.stdin.on('data', (chunk) => sent.push(JSON.parse(chunk.toString())));
    const driver = createCliDriver('codex', { cwd: process.cwd(), spawnImpl: () => agent.proc });
    const opening = driver.startThread({});
    if (outcome === 'exit') {
      agent.proc.emit('close', 1);
      await assert.rejects(opening, /exited/);
    } else {
      agent.say({ id: sent[0].id, result: {} });
      await settle();
      agent.say({ id: sent.at(-1).id, result: {} });
      await assert.rejects(opening, /no thread ID/);
    }
    assert.ok(!sent.some((msg) => msg.method === 'turn/start'));
  }
});

test('a managed CLI catalog separates membership, dispatch and measured usage across restart', async () => {
  const stateDir = mkTempDir('teharness-catalog-');
  try {
    const store = createLocalTeloginsStore({ stateDir });
    const set = (body) => assert.equal(store.applyMutation(body).ok, true);
    set({ action: 'update', id: 'acc-codex-local', enabled: false, catalog: { status: 'unavailable', placeholder: true } });
    const base = { action: 'upsert', provider: 'codex', authKind: 'local-cli' };
    set({ ...base, id: 'member-ready', catalog: { status: 'ready', remainingPct: 63 } });
    set({ ...base, id: 'member-limited', catalog: { status: 'limited', resetAt: '2099-01-01T00:00:00Z' } });
    set({ ...base, id: 'member-offline', catalog: { status: 'unavailable' } });
    const reopened = createLocalTeloginsStore({ stateDir });
    const visible = reopened.getPublicSnapshot().accounts.filter((a) => a.provider === 'codex');
    assert.deepEqual(visible.map((a) => a.id), ['member-ready', 'member-limited', 'member-offline']);
    assert.equal(visible[0].quotaRemainingPct, 63);
    assert.equal(visible[1].quotaRemainingPct, null);
    assert.equal(visible[1].isLimited, true);
    assert.equal(visible[1].limitedUntil, '2099-01-01T00:00:00Z');
    assert.equal(reopened.pickCliAccount('codex').account.id, 'member-ready');
    assert.equal(reopened.pickCliAccount('codex', 'member-offline').pinnedUnavailable, true);
    assert.equal(reopened.pickCliAccount('codex', 'member-limited').account, null);
    for (const { id } of visible) assert.equal(reopened.applyMutation({ action: 'remove', id }).ok, true);
    assert.equal(reopened.listCliAccounts('codex').length, 0);
    assert.equal(reopened.pickCliAccount('codex').known, true);
    assert.equal(reopened.pickCliAccount('codex').account, null);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a catalog reading keeps 5-hour and weekly usage separately for /accounts, without changing dispatch', () => {
  const stateDir = mkTempDir('teharness-windows-');
  try {
    const store = createLocalTeloginsStore({ stateDir });
    const set = (body) => assert.equal(store.applyMutation(body).ok, true);
    for (const id of ['acc-antigravity-local', 'acc-claude-local']) set({ action: 'update', id, enabled: false, catalog: { status: 'unavailable', placeholder: true } });
    const base = { action: 'upsert', authKind: 'local-cli' };
    set({ ...base, provider: 'claude', id: 'two-windows', catalog: { status: 'ready', remainingPct: 19,
      windows: { fiveHour: { remainingPct: 19, resetAt: '2099-01-01T00:00:00Z' }, sevenDay: { remainingPct: 91, resetAt: '2099-01-07T00:00:00Z' } } } });
    // A provider with only a weekly model allowance (Antigravity "Gemini Models"); junk is dropped.
    set({ ...base, provider: 'antigravity', id: 'weekly-only', catalog: { status: 'ready', remainingPct: 87.2,
      windows: { sevenDay: { remainingPct: 87.2, resetAt: '2099-01-08T00:00:00Z', label: 'Gemini Models' },
        fiveHour: { remainingPct: 'x' }, monthly: { remainingPct: 5 } } } });
    set({ ...base, provider: 'antigravity', id: 'out-of-range', catalog: { status: 'ready', windows: { sevenDay: { remainingPct: 140 } } } });
    const reopened = createLocalTeloginsStore({ stateDir });
    const byId = Object.fromEntries(reopened.getPublicSnapshot().accounts.map((a) => [a.id, a]));
    assert.deepEqual(byId['two-windows'].catalog.windows, {
      fiveHour: { remainingPct: 19, resetAt: '2099-01-01T00:00:00Z', label: null },
      sevenDay: { remainingPct: 91, resetAt: '2099-01-07T00:00:00Z', label: null },
    });
    assert.deepEqual(byId['weekly-only'].catalog.windows, { sevenDay: { remainingPct: 87.2, resetAt: '2099-01-08T00:00:00Z', label: 'Gemini Models' } });
    assert.equal(byId['weekly-only'].quotaRemainingPct, 87.2);
    assert.deepEqual(byId['out-of-range'].catalog.windows, { sevenDay: { remainingPct: 100, resetAt: null, label: null } });
    assert.equal(reopened.pickCliAccount('claude').account.id, 'two-windows');
    assert.equal(reopened.pickCliAccount('antigravity').account.id, 'weekly-only');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
