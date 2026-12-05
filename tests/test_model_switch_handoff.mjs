// Switching a lead's model while a turn runs: the running turn finishes on its model, and
// every saved request behind it (queued messages, steering sent after the switch, a message
// waiting when the operator interrupts) starts on the newly selected model with the finished
// conversation handed off. A workspace change still holds a saved request (test_m23_regressions).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarnessServer } from '../server/teharness-server.mjs';

const VENDORS = ['codex', 'claude', 'grok', 'antigravity'];

async function eventually(read, predicate, timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Expected state was not reached: ${JSON.stringify(value)?.slice(-3000)}`);
}

// Native Codex (JSON-RPC) and Claude (stream-json) stand-ins. A turn stays open until the
// test answers it, so the switch can happen while the previous model is still working.
function fakeClis(attempts) {
  return (bin, args, { env }) => {
    const provider = path.basename(bin).replace(/\.(exe|cmd)$/i, '');
    assert.ok(['codex', 'claude'].includes(provider), `unexpected CLI: ${bin}`);
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => {
      if (proc.exitCode !== null) return;
      proc.exitCode = 0;
      queueMicrotask(() => {
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
    };
    const send = (msg) => proc.stdout.write(`${JSON.stringify(msg)}\n`);
    const attempt = {
      provider, profile: provider === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR, prompt: null, rpc: [],
    };
    const id = `thread-${attempts.push(attempt)}`;
    const turnId = `${id}-turn`;
    attempt.partial = provider === 'claude'
      ? (text) => send({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
      : (text) => send({ method: 'item/agentMessage/delta', params: { itemId: 'reply', delta: text } });
    attempt.answer = provider === 'claude'
      ? (text) => send({ type: 'result', is_error: false, result: text, usage: { input_tokens: 5, output_tokens: 2 } })
      : (text) => {
        send({ method: 'item/agentMessage/delta', params: { itemId: 'reply', delta: text } });
        send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
      };
    proc.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        if (provider === 'claude') {
          attempt.prompt = msg.message.content[0].text;
          send({ type: 'system', subtype: 'init', session_id: id });
          continue;
        }
        attempt.rpc.push(msg);
        if (msg.method === 'initialize') send({ id: msg.id, result: { userAgent: 'switch fixture' } });
        else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
          attempt.threadId = msg.params.threadId || id;
          send({ id: msg.id, result: { thread: { id: attempt.threadId } } });
        } else if (msg.method === 'model/list') send({ id: msg.id, result: { data: [], nextCursor: null } });
        else if (msg.method === 'turn/start') {
          attempt.prompt = msg.params.input[0].text;
          send({ id: msg.id, result: { turn: { id: turnId } } });
          send({ method: 'turn/started', params: { threadId: attempt.threadId, turn: { id: turnId } } });
        } else if (msg.method === 'turn/steer') {
          send({ id: msg.id, result: { turnId } });
        }
      }
    });
    return proc;
  };
}

async function boot(t, { provider = 'codex', ...options } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-switch-'));
  const stateDir = path.join(folder, 'state');
  const attempts = [];
  const createServer = (attemptSink) => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, cores: 8, load1m: 1 }),
    execMode: 'live-cli',
    subscriptionResumeIntervalMs: 25,
    spawnImpl: fakeClis(attemptSink),
    ...options,
    detectCliOnPath: (bin) => ({ bin, installed: VENDORS.includes(bin) || bin === 'agy' }),
  });
  let activeHarness = createServer(attempts);
  const closeActive = async () => {
    if (!activeHarness) return;
    const closing = activeHarness;
    activeHarness = null;
    await closing.close();
  };
  t.after(async () => {
    try {
      await closeActive();
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
  const { url } = await activeHarness.listen();
  const makeRequest = (baseUrl) => async (endpoint, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(baseUrl + endpoint, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const request = makeRequest(url);
  const reopen = async () => {
    await closeActive();
    const nextAttempts = [];
    activeHarness = createServer(nextAttempts);
    const { url: nextUrl } = await activeHarness.listen();
    return { url: nextUrl, attempts: nextAttempts, request: makeRequest(nextUrl) };
  };
  const profiles = {};
  for (const vendor of VENDORS) {
    const enabled = vendor === 'codex' || vendor === 'claude';
    if (enabled) profiles[vendor] = path.join(folder, `${vendor}-profile`);
    if (enabled) fs.mkdirSync(profiles[vendor]);
    const saved = await request('/api/telogins', {
      action: 'update', id: `acc-${vendor}-local`, enabled, ...(enabled ? { profileDir: profiles[vendor] } : {}),
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
  }
  const created = await request('/api/leads', { name: 'Switch fixture', provider, workspace: folder, mode: 'READ' });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const leadId = created.data.lead.id;
  const getLead = async () => (await request('/api/state')).data.leads.find((lead) => lead.id === leadId);
  const send = (text, extra = {}) => request(`/api/leads/${leadId}/message`, { text, ...extra });
  const attemptFor = (text) => eventually(() => attempts.find((attempt) => attempt.prompt?.includes(text)), Boolean);
  return { request, attempts, profiles, folder, leadId, getLead, send, attemptFor, close: closeActive, reopen, stateDir };
}

const skipped = (lead) => lead.messages.filter((message) => /execution settings changed/.test(message.text || ''));

test('a request queued before a model switch starts on the new model after the running turn finishes', async (t) => {
  const f = await boot(t);
  assert.equal((await f.send('First task for the original model')).status, 200);
  const old = await f.attemptFor('First task for the original model');
  assert.equal(old.provider, 'codex');
  const queued = await f.send('Follow-up written before the switch', { busyAction: 'queue' });
  assert.equal(queued.status, 202);

  const switched = await f.request(`/api/leads/${f.leadId}`, { provider: 'claude' }, 'PATCH');
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  assert.equal(switched.data.vendorSwitched, true);
  await delay(150);
  assert.equal(f.attempts.length, 1, 'The switch must not stop or replace the running turn.');

  old.answer('Original model finished: CHECKPOINT-7319');
  const next = await f.attemptFor('Follow-up written before the switch');
  assert.equal(next.provider, 'claude');
  assert.equal(next.profile, f.profiles.claude);
  assert.match(next.prompt, /\[Context handoff from /);
  assert.match(next.prompt, /CHECKPOINT-7319/, 'The handoff must carry the reply the previous model finished.');
  next.answer('New model handled the follow-up');

  const lead = await eventually(f.getLead, (row) => row.status === 'ready'
    && row.messages.at(-1)?.text === 'New model handled the follow-up');
  assert.deepEqual(skipped(lead), []);
  assert.equal(lead.messages.at(-1).provider, 'claude');
  const reply = lead.messages.find((message) => message.text === 'Original model finished: CHECKPOINT-7319');
  assert.equal(reply?.provider, 'codex', 'The running turn finished on its original model.');
  assert.equal(f.attempts.length, 2);
});

test('interrupting the previous model launches the waiting message on the newly selected model', async (t) => {
  const f = await boot(t);
  assert.equal((await f.send('Long task on the original model')).status, 200);
  const old = await f.attemptFor('Long task on the original model');
  assert.equal((await f.send('Message that interrupts the old turn', { busyAction: 'queue' })).status, 202);
  assert.equal((await f.request(`/api/leads/${f.leadId}`, { provider: 'claude' }, 'PATCH')).status, 200);

  const stopped = await f.request(`/api/leads/${f.leadId}/interrupt`, { reason: 'Interrupted from fixture' });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.interrupted, true);
  const next = await f.attemptFor('Message that interrupts the old turn');
  assert.equal(next.provider, 'claude');
  assert.notEqual(next, old);
  next.answer('Started directly on the new model');
  const lead = await eventually(f.getLead, (row) => row.status === 'ready'
    && row.messages.at(-1)?.text === 'Started directly on the new model');
  assert.deepEqual(skipped(lead), []);
  assert.equal(lead.queue.count, 0);
});

test('steering sent after a switch is consumed by the newly selected model, not the finishing one', async (t) => {
  const f = await boot(t);
  const first = await f.send('Task the original model is finishing');
  assert.equal(first.status, 200);
  const old = await f.attemptFor('Task the original model is finishing');
  await eventually(() => old.rpc.some((msg) => msg.method === 'turn/start'), Boolean);
  assert.equal((await f.request(`/api/leads/${f.leadId}`, { provider: 'claude' }, 'PATCH')).status, 200);

  const steer = await f.send('Correction for whichever model runs next', {
    busyAction: 'steer', expectedReplyId: first.data.assistantMsg.id,
  });
  assert.equal(steer.status, 202, JSON.stringify(steer.data));
  assert.equal(steer.data.queued, true);
  assert.equal(old.rpc.some((msg) => msg.method === 'turn/steer'), false);

  old.answer('Original model wrapped up');
  const next = await f.attemptFor('Correction for whichever model runs next');
  assert.equal(next.provider, 'claude');
  assert.match(next.prompt, /Original model wrapped up/);
  next.answer('Correction applied by the new model');
  const lead = await eventually(f.getLead, (row) => row.status === 'ready'
    && row.messages.at(-1)?.text === 'Correction applied by the new model');
  assert.deepEqual(skipped(lead), []);
});

test('a subscription account switch also carries the queued request to the new account', async (t) => {
  const f = await boot(t, { provider: 'claude' });
  const second = path.join(f.folder, 'claude-second-profile');
  fs.mkdirSync(second);
  const added = await f.request('/api/telogins', {
    action: 'add', provider: 'claude', id: 'cl-second', label: 'Claude second', profileDir: second,
  });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal((await f.request(`/api/leads/${f.leadId}`, { accountId: 'acc-claude-local' }, 'PATCH')).status, 200);

  assert.equal((await f.send('Work on the first account')).status, 200);
  const old = await f.attemptFor('Work on the first account');
  assert.equal(old.profile, f.profiles.claude);
  assert.equal((await f.send('Next request after the account switch', { busyAction: 'queue' })).status, 202);
  const moved = await f.request(`/api/leads/${f.leadId}`, { accountId: 'cl-second' }, 'PATCH');
  assert.equal(moved.status, 200, JSON.stringify(moved.data));

  old.answer('First account finished');
  const next = await f.attemptFor('Next request after the account switch');
  assert.equal(next.provider, 'claude');
  assert.equal(next.profile, second);
  next.answer('Second account answered');
  const lead = await eventually(f.getLead, (row) => row.status === 'ready'
    && row.messages.at(-1)?.text === 'Second account answered');
  assert.deepEqual(skipped(lead), []);
});

test('automatic TECI replies alternate with the selected provider in Ask and skip Work', async t => {
  let placements = 0;
  const api = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/health') return res.end(JSON.stringify({ ok: true, status: 'ok', backend_mode: 'live_private_teci' }));
      assert.equal(req.url, '/place-worker');
      let parsed = {};
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      const objStr = String(parsed?.contract?.objective || '');
      if (/teci\.(?:route_effort|localize_context|verify_output|inspect_code|lint_config)\.v1/.test(objStr)) {
        return res.end(JSON.stringify({ ok: true, offload: false, fallback: false, fail_closed: false }));
      }
      placements++;
      res.end(JSON.stringify({ ok: true, offload: true, fallback: false, fail_closed: false,
        decision: 'offload_teci_api', task_class: 'verify-draft', model: 'teci-1',
        preview_output: '2.1.0 < 2.1.10', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => api.close(resolve)));
  const f = await boot(t, { provider: 'claude', apiUrl: 'http://127.0.0.1:' + api.address().port, teciApiEnabled: true });
  assert.equal((await f.request('/api/tx', { preset: 'saver' })).status, 200);
  const question = 'Compare semver 2.1.0 vs 2.1.10';
  for (const [mode, expected] of [['READ', 'teci'], ['READ', 'provider'], ['ACT', 'provider'], ['READ', 'teci']]) {
    const before = placements;
    const attempts = f.attempts.length;
    const messages = (await f.getLead()).messages.length;
    const sent = await f.send(question, { mode });
    assert.ok(sent.status < 300);
    if (expected === 'provider') {
      const attempt = await eventually(() => f.attempts[attempts], a => a?.prompt);
      assert.doesNotMatch(attempt.prompt, /<teci-context-map|<teci-effort-plan/);
      attempt.answer('Frontier answer.');
    }
    const lead = await eventually(f.getLead, value => value.messages.length > messages && value.messages.at(-1)?.contract);
    assert.equal(lead.messages.at(-1).answerSource, expected);
    assert.equal(f.attempts.length - attempts, expected === 'provider' ? 1 : 0);
    assert.equal(placements - before, expected === 'teci' ? 1 : 0);
  }
});

test('idle vendor switch delivers full cleaned conversation handoff (>3500 chars), strips restart noise, and keeps state compact', async (t) => {
  const f = await boot(t, { provider: 'codex' });
  const longDetail = 'Line-A: inspected /srv/app/router.mjs\nLine-B: verified config schema\n' + 'detail-padding '.repeat(120);

  // Build a multi-turn conversation interspersed with restart/error/switch boilerplate.
  assert.equal((await f.send('Turn 1 goal: EARLY-MARKER-1001')).status, 200);
  const a1 = await f.attemptFor('EARLY-MARKER-1001');
  a1.answer(`${longDetail}\nConclusion-1: TAIL-MARKER-1001`);
  await eventually(f.getLead, (row) => row.status === 'ready' && row.messages.some((m) => (m.text || '').includes('TAIL-MARKER-1001')));

  assert.equal((await f.send('Turn 2 follow-up: MID-MARKER-2002')).status, 200);
  const a2 = await f.attemptFor('MID-MARKER-2002');
  a2.answer(`${longDetail}\nConclusion-2: TAIL-MARKER-2002`);
  await eventually(f.getLead, (row) => row.status === 'ready' && row.messages.some((m) => (m.text || '').includes('TAIL-MARKER-2002')));

  // Close and inject realistic restart-noise and error boilerplate messages into saved lead history, then reopen.
  await f.close();
  const histPath = path.join(f.stateDir, 'lead-history', `${f.leadId}.json`);
  const hist = JSON.parse(fs.readFileSync(histPath, 'utf8'));
  hist.messages.push(
    { id: 'm_noise_1', role: 'assistant', at: new Date().toISOString(), text: 'The hub restarted during this turn (not completed). Queued to continue once.' },
    { id: 'm_noise_2', role: 'assistant', at: new Date().toISOString(), text: '> Switched from **Codex** (limit reached) to **Claude Code**.' },
    { id: 'm_real_3', role: 'user', at: new Date().toISOString(), text: 'Turn 3 request: RECENT-USER-3003' },
    { id: 'm_real_4', role: 'assistant', at: new Date().toISOString(), text: `> Switched from **Codex** to **Claude Code**.\n\n${longDetail}\nFinal verdict: FINAL-CONCLUSION-3003\n\nThe hub restarted during this turn (not completed). Queued to continue once.` },
    { id: 'm_noise_3', role: 'assistant', at: new Date().toISOString(), text: 'The saved conversation is unavailable on its original route. Automatic recovery stopped.' },
  );
  fs.writeFileSync(histPath, JSON.stringify(hist));

  const { attempts: attempts2, request: req2 } = await f.reopen();

  // Switch while idle from Codex -> Claude.
  const sw = await req2(`/api/leads/${f.leadId}`, { provider: 'claude' }, 'PATCH');
  assert.equal(sw.status, 200, JSON.stringify(sw.data));
  assert.equal(sw.data.vendorSwitched, true);
  assert.ok(sw.data.lead.pendingHandoffContext.length > 0 && sw.data.lead.pendingHandoffContext.length <= 3500,
    'State preview pendingHandoffContext must stay compact (<= 3500 chars)');

  // Send follow-up on Claude and verify full cleaned conversation handoff was delivered!
  const sent = await req2(`/api/leads/${f.leadId}/message`, { text: 'Continue with the final step' });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.handoffInjected, true);
  const next = await eventually(() => attempts2.find((a) => a.prompt?.includes('Continue with the final step')), Boolean);
  assert.equal(next.provider, 'claude');
  assert.ok(next.prompt.length > 5000, `Expected full handoff > 5000 chars, got ${next.prompt.length}`);
  assert.match(next.prompt, /\[Context handoff from OpenAI Codex/);
  assert.match(next.prompt, /EARLY-MARKER-1001/);
  assert.match(next.prompt, /TAIL-MARKER-1001/);
  assert.match(next.prompt, /TAIL-MARKER-2002/);
  assert.match(next.prompt, /RECENT-USER-3003/);
  assert.match(next.prompt, /FINAL-CONCLUSION-3003/);
  assert.doesNotMatch(next.prompt, /The hub restarted during this turn/);
  assert.doesNotMatch(next.prompt, /The saved conversation is unavailable on its original route/);
  assert.doesNotMatch(next.prompt, /> Switched from/);
  assert.match(next.prompt, /Line-A: inspected \/srv\/app\/router\.mjs\nLine-B: verified config schema/,
    'Multi-line structure must be preserved in delivered handoff');
  next.answer('Continued seamlessly without hand-reading');
  await eventually(async () => (await req2('/api/state')).data.leads.find((l) => l.id === f.leadId),
    (row) => row.status === 'ready' && row.messages.at(-1)?.text === 'Continued seamlessly without hand-reading');
});

test('same-provider account switch hands off the prior conversation to the new account', async (t) => {
  const f = await boot(t, { provider: 'claude' });
  const second = path.join(f.folder, 'claude-second-profile');
  fs.mkdirSync(second);
  assert.equal((await f.request('/api/telogins', {
    action: 'add', provider: 'claude', id: 'cl-second', label: 'Claude second', profileDir: second,
  })).status, 200);
  assert.equal((await f.request(`/api/leads/${f.leadId}`, { accountId: 'acc-claude-local' }, 'PATCH')).status, 200);

  assert.equal((await f.send('Remember ACCT-SWITCH-MARKER-9921')).status, 200);
  const first = await f.attemptFor('ACCT-SWITCH-MARKER-9921');
  first.answer('Stored ACCT-SWITCH-REPLY-9921');
  await eventually(f.getLead, (row) => row.status === 'ready' && row.messages.at(-1)?.text === 'Stored ACCT-SWITCH-REPLY-9921');

  const moved = await f.request(`/api/leads/${f.leadId}`, { accountId: 'cl-second' }, 'PATCH');
  assert.equal(moved.status, 200);
  assert.ok(typeof moved.data.lead.pendingHandoffContext === 'string' && moved.data.lead.pendingHandoffContext.includes('ACCT-SWITCH-REPLY-9921'));

  assert.equal((await f.send('What was the account switch marker?')).status, 200);
  const next = await f.attemptFor('What was the account switch marker?');
  assert.equal(next.profile, second);
  assert.match(next.prompt, /\[Context handoff from Claude Code/);
  assert.match(next.prompt, /ACCT-SWITCH-MARKER-9921/);
  assert.match(next.prompt, /ACCT-SWITCH-REPLY-9921/);
  next.answer('Recalled ACCT-SWITCH-MARKER-9921');
  await eventually(f.getLead, (row) => row.status === 'ready' && row.messages.at(-1)?.text === 'Recalled ACCT-SWITCH-MARKER-9921');
});

test('hub restart after a mid-turn vendor switch hands off to the newly selected provider instead of hijacking or aborting', async (t) => {
  const f = await boot(t, { provider: 'codex' });
  assert.equal((await f.send('Original task before mid-turn switch')).status, 200);
  const old = await f.attemptFor('Original task before mid-turn switch');
  assert.equal(old.provider, 'codex');
  old.partial('Codex completed step 1: RESTART-PARTIAL-4412');
  await eventually(f.getLead, (row) => row.messages.some((m) => (m.text || '').includes('RESTART-PARTIAL-4412')));

  // Switch mid-turn from Codex -> Claude, and also queue an operator follow-up message.
  const switched = await f.request(`/api/leads/${f.leadId}`, { provider: 'claude' }, 'PATCH');
  assert.equal(switched.status, 200);
  const divider = switched.data.lead.messages.findLast((m) => m.kind === 'handoff');
  assert.match(divider.text, /context will hand off once current turn finishes/);
  assert.equal((await f.send('Queued operator message after switch', { busyAction: 'queue' })).status, 202);

  // Simulate hub restart while Codex was still running.
  const { attempts: attempts2, request: req2 } = await f.reopen();

  // Recovery must launch on Claude (NOT hijack back to Codex, and NOT abort with "unavailable on its original route").
  const recovered = await eventually(() => attempts2[0]?.prompt ? attempts2[0] : null, Boolean);
  assert.equal(recovered.provider, 'claude');
  assert.match(recovered.prompt, /\[Context handoff from OpenAI Codex/);
  assert.match(recovered.prompt, /RESTART-PARTIAL-4412/);
  assert.doesNotMatch(recovered.prompt, /The hub restarted during this turn/);
  recovered.answer('Claude finished the recovered turn');

  // The queued follow-up then continues natively on Claude.
  const followUp = await eventually(() => attempts2.find((a) => a.prompt?.includes('Queued operator message after switch')), Boolean);
  assert.equal(followUp.provider, 'claude');
  followUp.answer('Claude answered the queued follow-up');

  const lead = await eventually(async () => (await req2('/api/state')).data.leads.find((l) => l.id === f.leadId),
    (row) => row.status === 'ready' && row.messages.at(-1)?.text === 'Claude answered the queued follow-up');
  assert.equal(lead.messages.some((m) => (m.text || '').includes('unavailable on its original route')), false);
});

test('hub restart when the original subscription account becomes unavailable hands off cleanly to an alternate account', async (t) => {
  const f = await boot(t, { provider: 'claude' });
  const second = path.join(f.folder, 'claude-backup-profile');
  fs.mkdirSync(second);
  assert.equal((await f.request('/api/telogins', {
    action: 'add', provider: 'claude', id: 'cl-backup', label: 'Claude backup', profileDir: second,
  })).status, 200);

  assert.equal((await f.send('Task running before account outage')).status, 200);
  const first = await f.attemptFor('Task running before account outage');
  assert.equal(first.profile, f.profiles.claude);
  first.partial('Saved checkpoint ACCT-RESTART-8831');
  await eventually(f.getLead, (row) => row.messages.some((m) => (m.text || '').includes('ACCT-RESTART-8831')));

  // Simulate hub restart with the original account disabled so only cl-backup is available.
  await f.close();
  const tlPath = path.join(f.stateDir, 'telogins-local.json');
  const tl = JSON.parse(fs.readFileSync(tlPath, 'utf8'));
  for (const acc of tl.accounts || []) {
    if (acc.id === 'acc-claude-local') acc.enabled = false;
  }
  fs.writeFileSync(tlPath, JSON.stringify(tl, null, 2));

  const { attempts: attempts2, request: req2 } = await f.reopen();

  const recovered = await eventually(() => attempts2[0]?.prompt ? attempts2[0] : null, Boolean);
  assert.equal(recovered.provider, 'claude');
  assert.equal(recovered.profile, second);
  assert.match(recovered.prompt, /\[Context handoff from Claude Code/);
  assert.match(recovered.prompt, /ACCT-RESTART-8831/);
  recovered.answer('Backup account completed the task');

  const lead = await eventually(async () => (await req2('/api/state')).data.leads.find((l) => l.id === f.leadId),
    (row) => row.status === 'ready' && row.messages.at(-1)?.text === 'Backup account completed the task');
  assert.equal(lead.messages.some((m) => (m.text || '').includes('unavailable on its original route')), false);
});
