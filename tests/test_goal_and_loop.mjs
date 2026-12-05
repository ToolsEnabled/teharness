import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { loadFunctions, loadTui } from './ui-vm.mjs';

import {
  computeNextLoopFireAt,
  nextCronTimeMs,
  parseCronExpr,
  parseGoalCommand,
  parseGoalOutcome,
  parseLoopCommand,
  parseLoopOutcome,
  resolveGoalExecutionMode,
} from '../server/lib/goal-loop.mjs';
import {
  buildDriverLaunchSpec,
  createCliDriver,
} from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const temporaryStates = [];
after(async () => {
  for (const dir of temporaryStates) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function tempState(prefix = 'teharness-goal-loop-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryStates.push(dir);
  return dir;
}

async function waitFor(read, ready, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    last = await read();
    if (ready(last)) return last;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}. Last value: ${JSON.stringify(last)?.slice(0, 400)}`);
}

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

// ── 1. Unit tests for goal-loop.mjs ──────────────────────────────────────────

test('parseGoalCommand handles all forms, optional #t turn caps, and non-ambiguous numbers', () => {
  assert.deepEqual(parseGoalCommand('/goal'), { ok: true, action: 'status' });
  assert.deepEqual(parseGoalCommand('/goal status'), { ok: true, action: 'status' });
  assert.deepEqual(parseGoalCommand('/goal clear'), { ok: true, action: 'clear' });
  assert.deepEqual(parseGoalCommand('/goal cancel'), { ok: true, action: 'clear' });
  assert.deepEqual(parseGoalCommand('/goal pause'), { ok: true, action: 'pause' });
  assert.deepEqual(parseGoalCommand('/goal resume'), { ok: true, action: 'resume', maxTurns: null });
  assert.deepEqual(parseGoalCommand('/goal resume 3t'), { ok: true, action: 'resume', maxTurns: 3 });

  const plain = parseGoalCommand('/goal Ship all green tests');
  assert.equal(plain.ok, true);
  assert.equal(plain.action, 'set');
  assert.equal(plain.maxTurns, null);
  assert.equal(plain.forceHarness, false);
  assert.equal(plain.objective, 'Ship all green tests');

  for (const raw of [
    '/goal 5t Ship tests',
    '/goal #5 Ship tests',
    '/goal --turns 5 Ship tests',
    '/goal 5 turns Ship tests',
  ]) {
    const p = parseGoalCommand(raw);
    assert.equal(p.ok, true, raw);
    assert.equal(p.action, 'set', raw);
    assert.equal(p.maxTurns, 5, raw);
    assert.equal(p.objective, 'Ship tests', raw);
  }

  const h = parseGoalCommand('/goal --harness Fix flaky check');
  assert.equal(h.ok, true);
  assert.equal(h.forceHarness, true);
  assert.equal(h.maxTurns, null);
  assert.equal(h.objective, 'Fix flaky check');

  // Bare leading digit in normal English sentence must NOT be eaten as a turn cap.
  const sentence = parseGoalCommand('/goal 3 files need refactoring');
  assert.equal(sentence.ok, true);
  assert.equal(sentence.maxTurns, null);
  assert.equal(sentence.objective, '3 files need refactoring');

  assert.equal(parseGoalCommand('/goal 0t bad').ok, false);
});

test('parseLoopCommand handles #m, #t (either order, both optional), every-style, and cron', () => {
  assert.deepEqual(parseLoopCommand('/loop'), { ok: true, action: 'status' });
  assert.deepEqual(parseLoopCommand('/loop pause'), { ok: true, action: 'pause' });
  assert.deepEqual(parseLoopCommand('/loop resume'), { ok: true, action: 'resume' });
  assert.deepEqual(parseLoopCommand('/loop stop'), { ok: true, action: 'stop' });

  const a = parseLoopCommand('/loop 5m 3t check CI');
  assert.equal(a.ok, true);
  assert.equal(a.intervalMs, 5 * 60_000);
  assert.equal(a.maxTurns, 3);
  assert.equal(a.prompt, 'check CI');

  const b = parseLoopCommand('/loop 3t 5m check CI');
  assert.equal(b.ok, true);
  assert.equal(b.intervalMs, 5 * 60_000);
  assert.equal(b.maxTurns, 3);
  assert.equal(b.prompt, 'check CI');

  const c = parseLoopCommand('/loop 5 10 check CI');
  assert.equal(c.ok, true);
  assert.equal(c.intervalMs, 5 * 60_000);
  assert.equal(c.maxTurns, 10);
  assert.equal(c.prompt, 'check CI');

  const d = parseLoopCommand('/loop check CI');
  assert.equal(d.ok, true);
  assert.equal(d.intervalMs, 10 * 60_000);
  assert.equal(d.maxTurns, null);
  assert.equal(d.prompt, 'check CI');

  const e = parseLoopCommand('/loop every 15m check deploys');
  assert.equal(e.ok, true);
  assert.equal(e.intervalMs, 15 * 60_000);
  assert.equal(e.prompt, 'check deploys');

  const f = parseLoopCommand('/loop check deploys every 20m');
  assert.equal(f.ok, true);
  assert.equal(f.intervalMs, 20 * 60_000);
  assert.equal(f.prompt, 'check deploys');

  const g = parseLoopCommand('/loop --cron "*/5 * * * *" 4t audit status');
  assert.equal(g.ok, true);
  assert.equal(g.cronExpr, '*/5 * * * *');
  assert.equal(g.maxTurns, 4);
  assert.equal(g.prompt, 'audit status');

  assert.equal(parseLoopCommand('/loop --cron "bad cron" hi').ok, false);
  assert.equal(parseLoopCommand('/loop 2s too fast', { minIntervalMs: 10_000 }).ok, false);
});

test('cron parser computes next wall-clock fire time accurately', () => {
  const parsed = parseCronExpr('*/15 * * * *');
  assert.ok(parsed);
  const from = new Date(2026, 11, 2, 10, 7, 30, 0).getTime();
  const next = nextCronTimeMs(parsed, from);
  const dt = new Date(next);
  assert.equal(dt.getHours(), 10);
  assert.equal(dt.getMinutes(), 15);
  assert.equal(dt.getSeconds(), 0);

  const sunday = parseCronExpr('0 9 * * 7');
  assert.ok(sunday);
  assert.equal(sunday.dow.has(0), true);

  const fire = computeNextLoopFireAt({ intervalMs: 5000, cronExpr: null }, 1000);
  assert.equal(Date.parse(fire), 6000);
});

test('parseGoalOutcome & parseLoopOutcome ignore markers inside code spans/blocks and strip live markers', () => {
  const quoted = 'Documenting how `<!-- GOAL_ACHIEVED -->` works:\n```html\n<!-- GOAL_COMPLETE -->\n```\nStill working.';
  const qRes = parseGoalOutcome(quoted);
  assert.equal(qRes.outcome, null);
  assert.equal(qRes.cleanedText, quoted);

  const achieved = 'All tests pass.\n<!-- GOAL_ACHIEVED -->';
  const aRes = parseGoalOutcome(achieved);
  assert.equal(aRes.outcome, 'achieved');
  assert.equal(aRes.cleanedText, 'All tests pass.');

  const blocked = 'Waiting on API key.\n<!-- GOAL_BLOCKED: Missing token -->';
  const bRes = parseGoalOutcome(blocked);
  assert.equal(bRes.outcome, 'blocked');
  assert.equal(bRes.reason, 'Missing token');
  assert.equal(bRes.cleanedText, 'Waiting on API key.');

  const loopQuoted = 'Use `<!-- LOOP_STOP -->` to halt.';
  assert.equal(parseLoopOutcome(loopQuoted).stop, false);
  const loopStop = 'Condition met!\n<!-- LOOP_STOP -->';
  const lRes = parseLoopOutcome(loopStop);
  assert.equal(lRes.stop, true);
  assert.equal(lRes.cleanedText, 'Condition met!');
});

test('resolveGoalExecutionMode picks native provider style when offered and unbounded, otherwise standard harness', () => {
  for (const prov of ['claude', 'codex', 'grok', 'antigravity']) {
    const native = resolveGoalExecutionMode({ provider: prov, execMode: 'live-cli', maxTurns: null });
    assert.equal(native.mode, 'provider', prov);
    assert.equal(native.providerStyle, prov, prov);

    const capped = resolveGoalExecutionMode({ provider: prov, execMode: 'live-cli', maxTurns: 3 });
    assert.equal(capped.mode, 'harness', `${prov} with #t`);

    const forced = resolveGoalExecutionMode({ provider: prov, execMode: 'live-cli', maxTurns: null, forceHarness: true });
    assert.equal(forced.mode, 'harness', `${prov} with --harness`);

    const prev = resolveGoalExecutionMode({ provider: prov, execMode: 'preview', maxTurns: null });
    assert.equal(prev.mode, 'harness', `${prov} in preview`);
  }
  for (const prov of ['teci', 'ollama', 'custom']) {
    const std = resolveGoalExecutionMode({ provider: prov, execMode: 'live-cli', maxTurns: null });
    assert.equal(std.mode, 'harness', prov);
  }
});

// ── 2. Engine driver hooks for native /goal ──────────────────────────────────

test('driver launch specs support Claude --append-system-prompt and Antigravity enableSlashCommands', () => {
  const claude = buildDriverLaunchSpec('claude', { appendSystemPrompt: 'Vault note' });
  const idx = claude.args.indexOf('--append-system-prompt');
  assert.ok(idx >= 0);
  assert.equal(claude.args[idx + 1], 'Vault note');

  const agyDefault = buildDriverLaunchSpec('antigravity', { mode: 'ACT' });
  assert.equal(agyDefault.args.includes('--disable-slash-commands'), true);

  const agyGoal = buildDriverLaunchSpec('antigravity', { mode: 'ACT', enableSlashCommands: true });
  assert.equal(agyGoal.args.includes('--disable-slash-commands'), false);
});

test('Grok ACP forwards _x.ai/session_notification goal_updated as goal_updated event', async () => {
  const proc = createFixtureChild();
  const sent = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      sent.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const say = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
  const driver = createCliDriver('grok', { cwd: process.cwd(), spawnImpl: () => proc });
  const events = [];
  driver.onEvent((e) => events.push(e));
  await driver.startThread({});
  await driver.sendTurn('/goal Ship fix');
  await settle();
  say({ jsonrpc: '2.0', id: sent[0].id, result: { protocolVersion: 1 } });
  await settle();
  say({ jsonrpc: '2.0', id: sent[1].id, result: { sessionId: 'grok-s1' } });
  await settle();
  say({
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: { sessionId: 'grok-s1', update: { sessionUpdate: 'goal_updated', goal: { objective: 'Ship fix', status: 'completed' } } },
  });
  say({ jsonrpc: '2.0', id: sent[2].id, result: { stopReason: 'end_turn' } });
  await settle();
  const gu = events.find((e) => e.type === 'goal_updated');
  assert.ok(gu, 'goal_updated event emitted');
  assert.equal(gu.goal.status, 'completed');
  await driver.close();
});

test('Codex driver supports thread/goal/set, get, clear and goal notifications', async () => {
  const proc = createFixtureChild();
  const sent = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) sent.push(JSON.parse(line));
    }
  });
  const say = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
  const driver = createCliDriver('codex', { cwd: process.cwd(), spawnImpl: () => proc });
  const events = [];
  driver.onEvent((e) => events.push(e));

  const opening = driver.startThread({});
  await settle();
  say({ id: sent[0].id, result: {} });
  await settle();
  const startReq = sent.find((m) => m.method === 'thread/start');
  say({ id: startReq.id, result: { thread: { id: 'codex-t1' } } });
  await opening;

  const setP = driver.setThreadGoal({ objective: 'Pass build' });
  await settle();
  const setReq = sent.find((m) => m.method === 'thread/goal/set');
  assert.equal(setReq.params.threadId, 'codex-t1');
  assert.equal(setReq.params.objective, 'Pass build');
  say({ id: setReq.id, result: { goal: { objective: 'Pass build', status: 'active' } } });
  const setRes = await setP;
  assert.equal(setRes.goal.status, 'active');

  say({ method: 'thread/goal/updated', params: { threadId: 'codex-t1', goal: { objective: 'Pass build', status: 'complete' } } });
  await settle();
  assert.equal(events.find((e) => e.type === 'goal_updated')?.goal?.status, 'complete');

  const clearP = driver.clearThreadGoal();
  await settle();
  const clearReq = sent.find((m) => m.method === 'thread/goal/clear');
  assert.equal(clearReq.params.threadId, 'codex-t1');
  say({ id: clearReq.id, result: { cleared: true } });
  await clearP;
  await driver.close();
});

// ── 3. Multi-provider Hub integration tests ──────────────────────────────────

function createScriptedSpawner(handler) {
  const launches = [];
  const spawnImpl = (cmd, args, options) => {
    const proc = createFixtureChild();
    const record = { cmd, args: [...args], env: options?.env || {}, inputs: [], rpcSent: [] };
    launches.push(record);
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const raw = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!raw) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { msg = raw; }
        record.inputs.push(msg);
        handler({ cmd, args: record.args, proc, msg, record, launches });
      }
    });
    return proc;
  };
  return { spawnImpl, launches };
}

async function openGoalLoopHub(t, { stateDir, execMode = 'live-cli', spawnImpl, minLoopIntervalMs = 50 } = {}) {
  stateDir ??= tempState();
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode,
    minLoopIntervalMs,
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/fixture/${bin}` }),
    spawnImpl,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await srv.close();
  };
  t.after(close);
  const { url: base } = await srv.listen();
  const req = async (p, method = 'GET', body = null) => {
    const r = await localFetch(`${base}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  };
  return { srv, base, stateDir, req, close };
}

function replyClaude(proc, text, sessionId = 'claude-s1') {
  proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: text, session_id: sessionId })}\n`);
  setImmediate(() => proc.emit('close', 0, null));
}

function replyAgy(proc, text, convId = 'agy-c1') {
  proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-4-neon' } })}\n`);
  proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: text } })}\n`);
  proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } })}\n`);
  setImmediate(() => proc.emit('close', 0, null));
}

test('standard /goal (--harness) loops until GOAL_ACHIEVED and strips marker; /goal 2t caps at 2 turns', async (t) => {
  let turnCount = 0;
  const { spawnImpl } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      turnCount += 1;
      const text = turnCount === 1
        ? 'Step 1 done, verifying next.'
        : 'All verified.\n<!-- GOAL_ACHIEVED -->';
      replyClaude(proc, text);
    }
  });
  const hub = await openGoalLoopHub(t, { spawnImpl });
  const spawned = await hub.req('/api/leads', 'POST', { name: 'Std Goal Lead', provider: 'claude', workspace: hub.stateDir });
  assert.equal(spawned.status, 201);
  const leadId = spawned.data.lead.id;

  // 1) Unbounded standard goal via --harness runs 2 turns until GOAL_ACHIEVED
  const setRes = await hub.req(`/api/leads/${leadId}/message`, 'POST', { text: '/goal --harness Ship feature X' });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.data.action, 'set');
  assert.equal(setRes.data.goal.mode, 'harness');

  const doneState = await waitFor(
    async () => (await hub.req(`/api/leads/${leadId}/goal`)).data.goal,
    (g) => g?.status === 'achieved',
    'standard goal achieved',
  );
  assert.equal(doneState.turnsCompleted, 2);
  const st = (await hub.req('/api/state')).data;
  const lead = st.leads.find((l) => l.id === leadId);
  const lastAssistant = [...lead.messages].reverse().find((m) => m.role === 'assistant');
  assert.equal(lastAssistant.text.includes('GOAL_ACHIEVED'), false, 'marker stripped from visible reply');
  assert.match(lastAssistant.text, /All verified\./);

  // 2) Turn-capped /goal 2t stops at limit_reached after exactly 2 turns, then /goal resume 1t runs 1 more
  let capTurns = 0;
  const { spawnImpl: capSpawn } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      capTurns += 1;
      replyClaude(proc, `Progress turn ${capTurns}`);
    }
  });
  const hub2 = await openGoalLoopHub(t, { spawnImpl: capSpawn });
  const s2 = await hub2.req('/api/leads', 'POST', { name: 'Cap Goal Lead', provider: 'claude', workspace: hub2.stateDir });
  const id2 = s2.data.lead.id;

  const r2 = await hub2.req(`/api/leads/${id2}/goal`, 'POST', { command: '/goal 2t Audit everything' });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.goal.mode, 'harness');
  assert.equal(r2.data.goal.maxTurns, 2);

  const capped = await waitFor(
    async () => (await hub2.req(`/api/leads/${id2}/goal`)).data.goal,
    (g) => g?.status === 'limit_reached',
    'goal limit_reached at 2/2',
  );
  assert.equal(capped.turnsCompleted, 2);
  assert.equal(capTurns, 2);

  const resu = await hub2.req(`/api/leads/${id2}/goal`, 'POST', { command: '/goal resume 1t' });
  assert.equal(resu.status, 200);
  const capped2 = await waitFor(
    async () => (await hub2.req(`/api/leads/${id2}/goal`)).data.goal,
    (g) => g?.status === 'limit_reached' && g?.turnsCompleted === 3,
    'goal resumed for 1 more turn',
  );
  assert.equal(capped2.maxTurns, 3);
  assert.equal(capTurns, 3);
});

test('native provider /goal works for Claude, Antigravity, Grok, and Codex', async (t) => {
  const seen = { claude: [], agy: [], grok: [], codex: [] };
  let codexTurnNum = 0;
  const { spawnImpl, launches } = createScriptedSpawner(({ cmd, args, proc, msg, record }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      const prompt = msg.message?.content?.[0]?.text || '';
      seen.claude.push({ prompt, args });
      replyClaude(proc, 'Claude native goal achieved');
      return;
    }
    if (cmd === 'agy' && msg?.event === 'user') {
      const prompt = msg.message?.content?.[0]?.text || '';
      seen.agy.push({ prompt, args });
      replyAgy(proc, 'Agy native done\n<!-- GOAL_COMPLETE -->');
      return;
    }
    if (cmd === 'grok' && msg?.jsonrpc === '2.0') {
      if (msg.method === 'initialize') {
        proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
      } else if (msg.method === 'session/new' || msg.method === 'session/load') {
        proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'grok-goal-1' } })}\n`);
      } else if (msg.method === 'session/prompt') {
        const prompt = msg.params?.prompt?.[0]?.text || '';
        seen.grok.push({ prompt });
        proc.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          method: '_x.ai/session_notification',
          params: { sessionId: 'grok-goal-1', update: { sessionUpdate: 'goal_updated', goal: { objective: 'Grok obj', status: 'completed' } } },
        })}\n`);
        proc.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Grok goal finished' } } },
        })}\n`);
        proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
        setImmediate(() => proc.emit('close', 0, null));
      }
      return;
    }
    if (cmd === 'codex' && msg?.method) {
      seen.codex.push(msg);
      if (msg.method === 'initialize') {
        proc.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
      } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: 'codex-goal-t1' } } })}\n`);
      } else if (msg.method === 'thread/goal/set') {
        proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { goal: { objective: msg.params.objective, status: 'active' } } })}\n`);
      } else if (msg.method === 'thread/goal/clear') {
        proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { cleared: true } })}\n`);
      } else if (msg.method === 'turn/start') {
        codexTurnNum += 1;
        proc.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: `ct-${codexTurnNum}`, status: 'inProgress' } } })}\n`);
        const isDone = codexTurnNum >= 2;
        if (isDone) {
          proc.stdout.write(`${JSON.stringify({
            method: 'thread/goal/updated',
            params: { threadId: 'codex-goal-t1', goal: { objective: 'Codex native obj', status: 'complete' } },
          })}\n`);
        }
        proc.stdout.write(`${JSON.stringify({
          method: 'item/agentMessage/delta',
          params: { delta: isDone ? 'Codex finished goal.' : 'Codex working on step 1.' },
        })}\n`);
        proc.stdout.write(`${JSON.stringify({
          method: 'turn/completed',
          params: { turn: { id: `ct-${codexTurnNum}`, status: 'completed' } },
        })}\n`);
        setImmediate(() => proc.emit('close', 0, null));
      }
    }
  });

  const hub = await openGoalLoopHub(t, { spawnImpl });

  // Claude native /goal
  const cLead = (await hub.req('/api/leads', 'POST', { name: 'Claude Native', provider: 'claude', workspace: hub.stateDir })).data.lead;
  await hub.req(`/api/leads/${cLead.id}/goal`, 'POST', { command: '/goal Claude native obj' });
  const cGoal = await waitFor(
    async () => (await hub.req(`/api/leads/${cLead.id}/goal`)).data.goal,
    (g) => g?.status === 'achieved',
    'claude native goal achieved',
  );
  assert.equal(cGoal.mode, 'provider');
  assert.equal(cGoal.providerStyle, 'claude');
  assert.ok(seen.claude[0].prompt.startsWith('/goal Claude native obj'), 'Claude receives /goal at char 0');
  assert.ok(seen.claude[0].args.includes('--append-system-prompt'), 'Claude puts vault/delegation in --append-system-prompt');

  // Antigravity native /goal
  const aLead = (await hub.req('/api/leads', 'POST', { name: 'Agy Native', provider: 'antigravity', workspace: hub.stateDir })).data.lead;
  await hub.req(`/api/leads/${aLead.id}/goal`, 'POST', { command: '/goal Agy native obj' });
  const aGoal = await waitFor(
    async () => (await hub.req(`/api/leads/${aLead.id}/goal`)).data.goal,
    (g) => g?.status === 'achieved',
    'agy native goal achieved',
  );
  assert.equal(aGoal.mode, 'provider');
  assert.equal(aGoal.providerStyle, 'antigravity');
  assert.ok(seen.agy[0].prompt.startsWith('/goal Agy native obj'), 'Agy receives /goal at char 0');
  assert.equal(seen.agy[0].args.includes('--disable-slash-commands'), false, 'Agy omits --disable-slash-commands for /goal');

  // Grok native /goal
  const gLead = (await hub.req('/api/leads', 'POST', { name: 'Grok Native', provider: 'grok', workspace: hub.stateDir })).data.lead;
  await hub.req(`/api/leads/${gLead.id}/goal`, 'POST', { command: '/goal Grok obj' });
  const gGoal = await waitFor(
    async () => (await hub.req(`/api/leads/${gLead.id}/goal`)).data.goal,
    (g) => g?.status === 'achieved',
    'grok native goal achieved',
  );
  assert.equal(gGoal.mode, 'provider');
  assert.equal(gGoal.providerStyle, 'grok');
  assert.ok(seen.grok[0].prompt.startsWith('/goal Grok obj'), 'Grok receives /goal at char 0');

  // Codex native /goal via thread/goal/set + auto-continue while active + thread/goal/updated complete
  const xLead = (await hub.req('/api/leads', 'POST', { name: 'Codex Native', provider: 'codex', workspace: hub.stateDir })).data.lead;
  await hub.req(`/api/leads/${xLead.id}/goal`, 'POST', { command: '/goal Codex native obj' });
  const xGoal = await waitFor(
    async () => (await hub.req(`/api/leads/${xLead.id}/goal`)).data.goal,
    (g) => g?.status === 'achieved',
    'codex native goal achieved',
  );
  assert.equal(xGoal.mode, 'provider');
  assert.equal(xGoal.providerStyle, 'codex');
  assert.equal(xGoal.turnsCompleted, 2);
  assert.ok(seen.codex.some((m) => m.method === 'thread/goal/set' && m.params?.objective === 'Codex native obj'));
  assert.ok(launches.length >= 5);
});

test('durable /loop #m #t executes turn 1 immediately, schedules subsequent turns, and survives hub restart', async (t) => {
  let runs = 0;
  const makeSpawner = () => createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      runs += 1;
      replyClaude(proc, `Loop ping #${runs}`);
    }
  });

  const stateDir = tempState('teharness-loop-persist-');
  const hub1 = await openGoalLoopHub(t, { stateDir, spawnImpl: makeSpawner().spawnImpl, minLoopIntervalMs: 50 });
  const lead = (await hub1.req('/api/leads', 'POST', { name: 'Loop Lead', provider: 'claude', workspace: stateDir })).data.lead;

  // Start a 2-turn loop with a 0.25s interval (minLoopIntervalMs=50)
  const startRes = await hub1.req(`/api/leads/${lead.id}/message`, 'POST', { text: '/loop 0.25s 2t Check deploy health' });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.data.action, 'start');
  assert.equal(startRes.data.loop.maxTurns, 2);

  // Wait for turn 1 to finish, then immediately restart the hub before turn 2 fires
  await waitFor(
    async () => (await hub1.req(`/api/leads/${lead.id}/loop`)).data.loop,
    (lp) => lp?.turnsCompleted === 1 && lp?.status === 'active',
    'loop turn 1 complete before restart',
  );
  await hub1.close();

  // Reopen hub on same stateDir; recoverOnListen must re-arm the durable loop timer and complete turn 2!
  const hub2 = await openGoalLoopHub(t, { stateDir, spawnImpl: makeSpawner().spawnImpl, minLoopIntervalMs: 50 });
  const doneLoop = await waitFor(
    async () => (await hub2.req(`/api/leads/${lead.id}/loop`)).data.loop,
    (lp) => lp?.status === 'completed' && lp?.turnsCompleted === 2,
    'loop turn 2 completed after hub restart',
  );
  assert.equal(doneLoop.turnsCompleted, 2);
  assert.equal(runs, 2);

  // Forking a lead with an active goal/loop must NOT inherit goal or loop
  await hub2.req(`/api/leads/${lead.id}/loop`, 'POST', { command: '/loop 10m 5t Background check' });
  const forked = await hub2.req(`/api/leads/${lead.id}/fork`, 'POST', { name: 'Forked Child' });
  assert.equal(forked.status, 201);
  assert.equal(forked.data.lead.loop, undefined);
  assert.equal(forked.data.lead.goal, undefined);
  await hub2.req(`/api/leads/${lead.id}/loop`, 'POST', { action: 'stop' });
});

test('/loop supports early agent stop via LOOP_STOP marker and /goal clear & pause controls', async (t) => {
  const { spawnImpl } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      replyClaude(proc, 'Issue resolved early.\n<!-- LOOP_STOP -->');
    }
  });
  const hub = await openGoalLoopHub(t, { spawnImpl, minLoopIntervalMs: 50 });
  const lead = (await hub.req('/api/leads', 'POST', { name: 'Loop Stop Lead', provider: 'claude', workspace: hub.stateDir })).data.lead;

  const rStop = await hub.req(`/api/leads/${lead.id}/loop`, 'POST', { command: '/loop 0.1s 5t Watch error rate' });
  assert.equal(rStop.status, 200);
  const stopped = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/loop`)).data.loop,
    (lp) => lp?.status === 'completed',
    'loop completed early via LOOP_STOP',
  );
  assert.equal(stopped.turnsCompleted, 1);
  const st = (await hub.req('/api/state')).data;
  const lastMsg = [...st.leads.find((l) => l.id === lead.id).messages].reverse().find((m) => m.role === 'assistant');
  assert.equal(lastMsg.text.includes('LOOP_STOP'), false);
  assert.match(lastMsg.text, /Issue resolved early\./);

  // Explicit pause/resume/clear & stop controls
  const lpStart = await hub.req(`/api/leads/${lead.id}/loop`, 'POST', { command: '/loop 10m 3t Control check' });
  assert.ok([200, 202].includes(lpStart.status));
  const lpPause = await hub.req(`/api/leads/${lead.id}/loop`, 'POST', { command: '/loop pause' });
  assert.equal(lpPause.status, 200);
  assert.equal(lpPause.data.loop.status, 'paused');
  const lpStop = await hub.req(`/api/leads/${lead.id}/loop`, 'POST', { command: '/loop stop' });
  assert.equal(lpStop.status, 200);
  assert.equal(lpStop.data.loop, null);

  const gSet = await hub.req(`/api/leads/${lead.id}/goal`, 'POST', { command: '/goal 2t Control goal' });
  assert.ok([200, 202].includes(gSet.status));
  const gPause = await hub.req(`/api/leads/${lead.id}/goal`, 'POST', { command: '/goal pause' });
  assert.equal(gPause.status, 200);
  assert.equal(gPause.data.goal.status, 'paused');
  const gClear = await hub.req(`/api/leads/${lead.id}/goal`, 'POST', { command: '/goal clear' });
  assert.equal(gClear.status, 200);
  assert.equal(gClear.data.goal, null);
});

// ── 4. Workers-page provider attribution regressions ─────────────────────────

test('Workers page: server normalizes stale failover frontier names & fills modelLabel', async (t) => {
  const stateDir = tempState('teharness-workers-prov-');
  const hub = await openGoalLoopHub(t, { stateDir, execMode: 'preview' });
  const lead = (await hub.req('/api/leads', 'POST', { name: 'Codex Failover Lead', provider: 'codex', workspace: stateDir })).data.lead;
  await hub.close();

  // Inject a legacy persisted failover worker with stale frontier-codex name + provider=claude + missing modelLabel
  const stateFile = hub.srv.stateFile;
  const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const target = raw.leads.find((l) => l.id === lead.id);
  target.workers = [{
    id: 'w_fail1',
    name: 'frontier-codex',
    role: 'Direct Frontier Worker',
    placement: 'frontier',
    provider: 'claude',
    model: 'claude-opus-5-5',
    status: 'done',
    elapsedSec: 4,
    checks: ['preflight-0-open'],
    logs: ['[handoff] Retrying on Claude Code'],
    failover: { fromProvider: 'codex', toProvider: 'claude' },
  }];
  fs.writeFileSync(stateFile, JSON.stringify(raw, null, 2));

  const hub2 = await openGoalLoopHub(t, { stateDir, execMode: 'preview' });
  const snap = (await hub2.req('/api/state')).data;
  const w = snap.leads.find((l) => l.id === lead.id).workers[0];
  assert.equal(w.provider, 'claude');
  assert.equal(w.name, 'frontier-claude', 'stale frontier-codex normalized to frontier-claude');
  assert.equal(w.modelLabel, 'Claude Opus 5.5', 'missing modelLabel derived from provider+model');
});

test('Workers page: Web UI fingerprints invalidate on worker provider/model & goal/loop changes', () => {
  const { workerPlacementFingerprint, computeStateFingerprint } = loadFunctions('web/app.js', [
    'workerPlacementFingerprint', 'transcriptKey', 'computeStateFingerprint',
  ], {
    diffPaneFingerprint: () => '',
    computerChoicesKey: () => '',
    activeLead: (st) => (st?.leads || [])[0] || null,
  });

  const w1 = { id: 'w1', name: 'frontier-codex', provider: 'codex', model: 'gpt-6.2-sol', modelLabel: 'GPT-6.2 Sol', status: 'running', placement: 'frontier', nodes: 1 };
  const w2 = { ...w1, name: 'frontier-claude', provider: 'claude', model: 'claude-opus-5-5', modelLabel: 'Claude Opus 5.5' };
  assert.notEqual(workerPlacementFingerprint(w1), workerPlacementFingerprint(w2));

  const baseState = {
    activeLeadId: 'l1',
    leads: [{ id: 'l1', name: 'Goals', provider: 'antigravity', model: 'gemini-4-neon', messages: [], workers: [w1] }],
  };
  const fp0 = computeStateFingerprint(baseState);
  const fpGoal = computeStateFingerprint({
    ...baseState,
    leads: [{ ...baseState.leads[0], goal: { objective: 'Ship', status: 'active', turnsCompleted: 1 } }],
  });
  const fpLoop = computeStateFingerprint({
    ...baseState,
    leads: [{ ...baseState.leads[0], loop: { prompt: 'Ping', status: 'active', turnsCompleted: 1 } }],
  });
  assert.notEqual(fp0, fpGoal, 'goal update invalidates state fingerprint');
  assert.notEqual(fp0, fpLoop, 'loop update invalidates state fingerprint');
});

test('Workers page: TUI inspects focused Side Chat lead instead of masking it with Main Chat Claude lead', () => {
  const tui = loadTui({ fetch: async () => new Response('{}', { status: 200 }) });
  const mainLead = {
    id: 'lead-main',
    name: 'Main Claude Lead',
    provider: 'claude',
    model: 'claude-opus-5-5',
    branch: 'main',
    workspace: '/tmp',
    messages: [],
    workers: [{ id: 'w-cld', name: 'frontier-claude', provider: 'claude', model: 'claude-opus-5-5', placement: 'frontier', status: 'running', nodes: 1, checks: [], logs: [] }],
  };
  const sideLead = {
    id: 'lead-side',
    name: 'goals worker',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    branch: 'main',
    workspace: '/tmp',
    messages: [],
    workers: [{ id: 'w-agy', name: 'frontier-antigravity', provider: 'antigravity', model: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon', placement: 'frontier', status: 'running', nodes: 1, checks: [], logs: [] }],
  };
  tui.ui.connected = true;
  tui.ui.view = 'workers';
  tui.ui.composerTarget = 'lead-side';
  tui.ui.server = {
    activeLeadId: 'lead-main',
    sideLeadIds: ['lead-side'],
    execMode: 'live-cli',
    providers: {
      claude: { id: 'claude', name: 'Claude Code', short: 'CLD' },
      antigravity: { id: 'antigravity', name: 'Antigravity', short: 'AGY' },
    },
    leads: [mainLead, sideLead],
  };

  const frame = tui.buildFrame(110, 32);
  const plain = tui.stripAnsi(frame);
  assert.match(plain, /GOALS WORKER/i, 'Workers DAG title reflects focused Side Chat lead');
  assert.match(plain, /frontier-antigravity/, 'Shows Antigravity worker, not Main Chat Claude worker');
  assert.match(plain, /AGY CLI/, 'Shows worker actual AGY provider badge');
});
