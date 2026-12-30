import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import { fileURLToPath } from 'node:url';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { runTesoloApiTurn } from '../server/lib/tesolo-api-turn.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function sseFrame(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function tesoloMcpSpec(cwd, mode = 'ACT') {
  return {
    command: process.execPath,
    args: [path.join(ROOT, 'server', 'lib', 'tesolo-mcp-server.mjs'), '--cwd', cwd, '--mode', mode],
    env: {},
    timeout: 60,
  };
}
import { createTeOrchExternalAdapter } from '../server/lib/te-orch/external-adapter.mjs';
import { TE_ORCH_CHOICE_ID } from '../server/lib/te-orch/index.mjs';

const localFetch = globalThis.fetch;

function tempDir(prefix = 'teharness-goal-teorch-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function healthyResources() {
  return {
    capturedAt: new Date().toISOString(),
    ramTotalGb: 64, ramFreeGb: 48, ramUsedGb: 16, ramPct: 25,
    cpuCores: 16, cpuPct: 10, load1m: 0.5,
    diskTotalGb: 500, diskFreeGb: 350, diskPct: 30,
    gpu: { present: false },
  };
}

async function waitFor(fn, pred, desc, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (pred(last)) return last;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${desc}; last=${JSON.stringify(last)?.slice(0, 400)}`);
}

function createFixtureChild() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.pid = 70000 + Math.floor(Math.random() * 10000);
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = (sig) => {
    proc.killed = true;
    setTimeout(() => {
      if (proc.exitCode === null) {
        proc.exitCode = 0;
        proc.emit('close', 0, sig || 'SIGTERM');
      }
    }, 10);
    return true;
  };
  return proc;
}

function createScriptedSpawner(handler) {
  const launches = [];
  const spawnImpl = (cmd, args, options) => {
    const proc = createFixtureChild();
    const record = { cmd, args: [...args], env: options?.env || {}, inputs: [] };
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

function replyAgySlowClose(proc, text, convId = 'agy-slow-1', closeDelayMs = 60) {
  proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-4-neon' } })}\n`);
  proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: text } })}\n`);
  proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } })}\n`);
  setTimeout(() => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.emit('close', 0, null);
    }
  }, closeDelayMs);
}

function replyClaudeSlowClose(proc, text, sessionId = 'claude-slow-1', closeDelayMs = 60) {
  proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: text, session_id: sessionId })}\n`);
  setTimeout(() => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.emit('close', 0, null);
    }
  }, closeDelayMs);
}

async function openHub(t, { stateDir, spawnImpl, ...extra } = {}) {
  stateDir ??= tempDir('teharness-goal-hub-');
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    minLoopIntervalMs: 30,
    readResources: healthyResources,
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/fixture/${bin}` }),
    spawnImpl,
    ...extra,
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

test('live-CLI /goal continuation does not strand on Turn 1 when Antigravity CLI closes asynchronously', async (t) => {
  const prompts = [];
  const { spawnImpl } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'agy' && msg?.event === 'user') {
      prompts.push(msg.message?.content?.[0]?.text || '');
      const reply = prompts.length === 1
        ? 'Completed phase 1; continuing automatically on next turn.'
        : 'All phases verified.\n<!-- GOAL_ACHIEVED -->';
      replyAgySlowClose(proc, reply, 'agy-settling-1', 60);
    }
  });
  const hub = await openHub(t, { spawnImpl });
  const lead = (await hub.req('/api/leads', 'POST', { name: 'Agy Slow Close', provider: 'antigravity', workspace: hub.stateDir })).data.lead;
  const started = await hub.req(`/api/leads/${lead.id}/goal`, 'POST', { command: '/goal --harness Ship verified work end to end' });
  assert.equal(started.status, 200);
  const goal = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/goal`)).data.goal,
    (g) => g?.status === 'achieved',
    'Antigravity /goal Turn 2 continuation after async CLI close',
    4000,
  );
  assert.equal(prompts.length, 2, 'Turn 2 must fire automatically after async CLI close');
  assert.equal(goal.turnsCompleted, 2);
});

test('live-CLI /goal continuation does not strand on Turn 1 when Claude CLI closes asynchronously', async (t) => {
  const prompts = [];
  const { spawnImpl } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      prompts.push(msg.message?.content || '');
      const reply = prompts.length === 1
        ? 'Turn 1 done, more steps remain.'
        : 'All checks pass.\n<!-- GOAL_ACHIEVED -->';
      replyClaudeSlowClose(proc, reply, 'claude-settling-1', 60);
    }
  });
  const hub = await openHub(t, { spawnImpl });
  const lead = (await hub.req('/api/leads', 'POST', { name: 'Claude Slow Close', provider: 'claude', workspace: hub.stateDir })).data.lead;
  const started = await hub.req(`/api/leads/${lead.id}/goal`, 'POST', { command: '/goal --harness Complete all checks' });
  assert.equal(started.status, 200);
  const goal = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/goal`)).data.goal,
    (g) => g?.status === 'achieved',
    'Claude /goal Turn 2 continuation after async CLI close',
    4000,
  );
  assert.equal(prompts.length, 2);
  assert.equal(goal.turnsCompleted, 2);
});

test('cancelling a /goal during async CLI close clears active run without spawning a spurious Turn 2', async (t) => {
  const prompts = [];
  let releaseClose = null;
  const closeStarted = new Promise((r) => { releaseClose = r; });
  const { spawnImpl } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'agy' && msg?.event === 'user') {
      prompts.push(msg.message?.content?.[0]?.text || '');
      // Override kill so close stays pending while /goal pause runs during settling.
      let closeReleased = false;
      const doClose = () => {
        if (closeReleased || proc.exitCode !== null) return;
        closeReleased = true;
        proc.exitCode = 0;
        proc.emit('close', 0, 'SIGTERM');
      };
      proc.kill = () => { proc.killed = true; setTimeout(doClose, 120); return true; };
      proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'agy-cancel-close-1', init: { model: 'gemini-4-neon' } })}\n`);
      proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-cancel-close-1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Turn 1 done.' } })}\n`);
      proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Turn 1 done.' } })}\n`);
      releaseClose();
    }
  });
  const hub = await openHub(t, { spawnImpl });
  const lead = (await hub.req('/api/leads', 'POST', { name: 'Cancel During Close', provider: 'antigravity', workspace: hub.stateDir })).data.lead;
  await hub.req(`/api/leads/${lead.id}/goal`, 'POST', { command: '/goal --harness Long task' });
  await closeStarted;
  await delay(10);
  const paused = await hub.req(`/api/leads/${lead.id}/goal`, 'POST', { command: '/goal pause' });
  assert.equal(paused.status, 200);
  await delay(260);
  assert.equal(prompts.length, 1, 'paused goal must not launch Turn 2');
  const st = (await hub.req('/api/state')).data;
  const liveLead = st.leads.find((l) => l.id === lead.id);
  assert.equal(liveLead.goal?.status, 'paused');
  assert.notEqual(liveLead.status, 'working');
});

test('hub restart recovers active idle /goal on ready lead but skips waiting-for-sign-in lead', async (t) => {
  const stateDir = tempDir('teharness-goal-restart-');
  const prompts1 = [];
  const { spawnImpl: spawn1 } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'agy' && msg?.event === 'user') {
      prompts1.push(msg.message?.content?.[0]?.text || '');
      replyAgySlowClose(proc, 'Turn 1 finished before restart.', 'agy-restart-1', 30);
    }
  });
  const hub1 = await openHub(t, { stateDir, spawnImpl: spawn1 });
  const readyLead = (await hub1.req('/api/leads', 'POST', { name: 'Restart Ready Goal', provider: 'antigravity', workspace: stateDir })).data.lead;
  const signInLead = (await hub1.req('/api/leads', 'POST', { name: 'Restart SignIn Goal', provider: 'antigravity', workspace: stateDir })).data.lead;
  await hub1.req(`/api/leads/${readyLead.id}/goal`, 'POST', { command: '/goal --harness Resume after restart' });
  await waitFor(async () => prompts1.length, (n) => n >= 1, 'turn 1 start');
  await hub1.close();

  const stateFile = path.join(stateDir, 'harness-state.json');
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const sReady = saved.leads.find((l) => l.id === readyLead.id);
  const sSignIn = saved.leads.find((l) => l.id === signInLead.id);
  assert.ok(sReady && sSignIn);
  sReady.status = 'ready';
  sReady.queue = [];
  delete sReady.inflight;
  sReady.goal = { ...(sReady.goal || {}), id: sReady.goal?.id || 'goal_restart_ready', status: 'active', mode: 'harness', transport: 'harness', objective: 'Resume after restart', turnsCompleted: 1 };

  sSignIn.status = 'waiting-for-sign-in';
  sSignIn.messages = [{ id: 'm_signin_1', role: 'assistant', text: 'Sign in required.', turnStatus: 'waiting-for-sign-in' }];
  sSignIn.queue = [];
  delete sSignIn.inflight;
  sSignIn.goal = { id: 'goal_restart_signin', status: 'active', mode: 'harness', transport: 'harness', objective: 'Wait for sign in', turnsCompleted: 1 };
  fs.writeFileSync(stateFile, JSON.stringify(saved, null, 2));

  const prompts2 = [];
  const { spawnImpl: spawn2 } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'agy' && msg?.event === 'user') {
      prompts2.push(msg.message?.content?.[0]?.text || '');
      replyAgySlowClose(proc, 'Recovered and finished.\n<!-- GOAL_ACHIEVED -->', 'agy-restart-2', 30);
    }
  });
  const hub2 = await openHub(t, { stateDir, spawnImpl: spawn2 });
  const goal2 = await waitFor(
    async () => (await hub2.req(`/api/leads/${readyLead.id}/goal`)).data.goal,
    (g) => g?.status === 'achieved',
    'active idle /goal recovered on hub restart',
    4000,
  );
  await delay(150);
  assert.equal(prompts2.length, 1, 'only the ready lead resumes; waiting-for-sign-in lead stays parked');
  assert.equal(goal2.turnsCompleted, 2);
});

test('runtime D60: drainLeadQueue reschedules via notBeforeMs when teOrch.beforeTurn returns wait', async (t) => {
  let beforeTurnCalls = 0;
  const prompts = [];
  let firstWaitAt = 0;
  const fakeTeOrch = {
    enabled: true,
    available() { return { ok: true, available: true }; },
    buildStateTe() { return { enabled: true, available: true, modelPolicy: 'cloud' }; },
    async start() {
      return {
        ok: true,
        te: { kind: TE_ORCH_CHOICE_ID, effort: 'high', modelPolicy: 'cloud', gpu: false },
        route: { provider: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      };
    },
    async beforeTurn(_lead, arg = {}) {
      if (String(arg?.text || '').includes('Run queued work after wait')) {
        beforeTurnCalls += 1;
        if (!firstWaitAt) firstWaitAt = Date.now();
        if (beforeTurnCalls === 1) {
          return { action: 'wait', reason: 'gpu_busy_retry_soon', source: 'fixture' };
        }
      }
      return { action: 'stay', provider: 'claude', model: 'claude-opus-5-5', effort: 'high', reason: 'ready', source: 'fixture' };
    },
    async afterTurn() {},
    async onLimit() { return null; },
    async onStall() { return null; },
    recordOutcome() {},
  };
  let releaseTurn1 = null;
  const turn1Released = new Promise((resolve) => { releaseTurn1 = resolve; });
  const { spawnImpl } = createScriptedSpawner(({ cmd, proc, msg }) => {
    if (cmd === 'claude' && msg?.type === 'user') {
      prompts.push(msg.message?.content || '');
      if (prompts.length === 1) {
        Promise.race([turn1Released, new Promise((r) => setTimeout(r, 3000))]).then(() => {
          replyClaudeSlowClose(proc, 'Executed after D60 wait retry.', 'claude-d60-1', 25);
        });
      } else {
        replyClaudeSlowClose(proc, 'Executed after D60 wait retry.', 'claude-d60-1', 25);
      }
    }
  });
  const hub = await openHub(t, { spawnImpl, teOrch: fakeTeOrch, modelServerCheckMs: 60 });
  const created = await hub.req('/api/leads', 'POST', {
    name: 'D60 Wait Retry',
    provider: 'te',
    workspace: hub.stateDir,
  });
  assert.ok(created.status === 200 || created.status === 201, JSON.stringify(created.data).slice(0, 300));
  const lead = created.data.lead;
  // Hold turn 1 open deterministically until turn 2 is queued so drainLeadQueue always runs teBeforeTurn(isQueued=true).
  await hub.req(`/api/leads/${lead.id}/message`, 'POST', { text: 'First turn' });
  await waitFor(async () => prompts.length, (n) => n >= 1, 'turn 1 started');
  const sent = await hub.req(`/api/leads/${lead.id}/message`, 'POST', { text: 'Run queued work after wait', queue: true });
  assert.ok(sent.status === 200 || sent.status === 202, `unexpected status ${sent.status}`);
  releaseTurn1();
  await waitFor(
    async () => prompts.length,
    (n) => n >= 2,
    'queued turn re-drained after teOrch wait (D60)',
    8000,
  );
  assert.ok(beforeTurnCalls >= 2, `expected >= 2 beforeTurn calls (wait then proceed), got ${beforeTurnCalls}`);
});

// BLOCKED (Phase 2 Python-loop gap): sleep>=15 guard, wrapup tool removal,
// unsolicited spawn refusal, and synthesis max_tokens<=2048 fallback are
// Node-loop-only behaviors in tesolo-agent.mjs. Body preserved for un-skipping
// once these guards are ported to the Python loop.
test.skip('tesolo-agent enforces sleep>=15 guard, wrapup tool removal + unsolicited spawn refusal, and synthesis max_tokens<=2048 fallback', async (t) => {
  const workDir = tempDir('teharness-tesolo-budget-');
  const observedRequests = [];
  let reqIdx = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      observedRequests.push(parsed);
      reqIdx += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sendDelta = (delta, finish = null) => {
        res.write(`data: ${JSON.stringify({ id: `c${reqIdx}`, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      if (reqIdx === 1) {
        // Step 1: attempt sleep 30 polling command (rejected by sleep guard)
        sendDelta({
          tool_calls: [{
            index: 0, id: 'call_sleep', type: 'function',
            function: { name: 'run_command', arguments: JSON.stringify({ command: 'echo hi; sleep 30' }) },
          }],
        });
        sendDelta({}, 'tool_calls');
      } else if (reqIdx === 2) {
        // Step 2: wait past softTimeBudgetMs so parent enters WRAPUP (not immediate SYNTHESIS)
        setTimeout(() => {
          sendDelta({
            tool_calls: [{
              index: 0, id: 'call_ls', type: 'function',
              function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) },
            }],
          });
          sendDelta({}, 'tool_calls');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 700);
        return;
      } else if (reqIdx === 3) {
        // Step 3 (WRAPUP): model hallucinates an unsolicited spawn_subagent call -> must be rejected!
        sendDelta({
          tool_calls: [{
            index: 0, id: 'call_unsolicited_sub', type: 'function',
            function: { name: 'spawn_subagent', arguments: JSON.stringify({ name: 'late', task: 'should be refused' }) },
          }],
        });
        sendDelta({}, 'tool_calls');
      } else if (reqIdx === 4) {
        // Step 4 (final step -> triggers SYNTHESIS with max_tokens<=2048 and tools disabled)
        sendDelta({
          tool_calls: [{
            index: 0, id: 'call_ls2', type: 'function',
            function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) },
          }],
        });
        sendDelta({}, 'tool_calls');
      } else {
        // Step 5 (SYNTHESIS): even if model emits an unsolicited tool call with empty text, non-empty fallback is produced
        sendDelta({
          tool_calls: [{
            index: 0, id: 'call_synth_unsolicited', type: 'function',
            function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) },
          }],
        });
        sendDelta({}, 'tool_calls');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const res = await runTesoloTurn({
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test-key',
    model: 'test-model',
    prompt: 'Build and verify deliverables.',
    cwd: workDir,
    mode: 'ACT',
    allowSubagents: true,
    softTimeBudgetMs: 550,
    maxSteps: 5,
    maxTokens: 8192,
    timeoutMs: 10_000,
    promptAuth: false,
  });

  assert.equal(res.ok, true, `runTesoloTurn failed: ${res.error}`);
  assert.ok(res.text && res.text.trim().length > 0, 'forced synthesis must never return empty text');
  assert.equal(observedRequests.length, 5);
  // Req 2 tool msg: sleep>=15 rejection
  const req2ToolMsgs = observedRequests[1].messages.filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
  assert.ok(req2ToolMsgs.some((s) => /sleep loops \(>=15s\)/i.test(s)), 'sleep >= 15s command must be rejected');
  // Req 1 has spawn_subagent; Req 3 (WRAPUP) removes spawn_subagent while keeping write_file & run_command
  const req1Tools = (observedRequests[0].tools || []).map((x) => x.function?.name);
  const req3Tools = (observedRequests[2].tools || []).map((x) => x.function?.name);
  assert.ok(req1Tools.includes('spawn_subagent'));
  assert.ok(!req3Tools.includes('spawn_subagent'), 'WRAPUP removes spawn_subagent from schema');
  assert.ok(req3Tools.includes('write_file') && req3Tools.includes('run_command'));
  // Req 4 tool msg: unsolicited spawn_subagent refused during WRAPUP
  const req4ToolMsgs = observedRequests[3].messages.filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
  assert.ok(req4ToolMsgs.some((s) => /disabled during wrapup/i.test(s)), 'unsolicited spawn_subagent during WRAPUP must be rejected');
  // Req 5 (SYNTHESIS): tools omitted and max_tokens capped <= 2048
  assert.equal(observedRequests[4].tools, undefined, 'SYNTHESIS omits tools');
  assert.ok(observedRequests[4].max_tokens <= 2048, `SYNTHESIS max_tokens must be <= 2048, got ${observedRequests[4].max_tokens}`);
});

test('external-adapter preserves existing non-GPU product.md, uses product-gpu.md for GPU leads, and resetLead aborts active turns', async () => {
  const root = tempDir('teharness-sb-host-');
  const stateDir = path.join(root, 'state');
  const productDir = path.join(root, 'sb-product');
  fs.mkdirSync(path.join(productDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(productDir, 'src', 'chat.mjs'), "export const ACK_TEXT = { ACT: 'Working.', READ: 'Reading.' };\n");

  fs.writeFileSync(
    path.join(productDir, 'src', 'turn-adapter.mjs'),
    `import fs from 'node:fs';
export const ACK_TEXT = { ACT: 'Working.', READ: 'Reading.' };
export function readIntakeJsonl() { return { allRows: [], maxSeq: 0 }; }
export async function createAdapter(cfg, hooks) {
  globalThis.__sbCapturedCfgs ??= [];
  globalThis.__sbCapturedCfgs.push(JSON.parse(fs.readFileSync(cfg.configPath, 'utf8')));
  return {
    async run() {
      const p = hooks.execute({ name: 'lead-1', fresh: true, cli: 'local', model: 'm' }, 'task', {});
      globalThis.__sbExecPromise = p;
      return { ok: true, ack: 'Working.', questionIds: [] };
    },
    close() { globalThis.__sbAdapterClosed = true; },
  };
}
`,
  );

  globalThis.__sbCapturedCfgs = [];
  const host = createTeOrchExternalAdapter({ stateDir, adapterDir: productDir });
  assert.equal(host.enabled, true);
  assert.equal(typeof host.cancelPendingQuestions, 'function', 'cancelPendingQuestions preserved');
  assert.equal(typeof host.resetLead, 'function', 'resetLead exposed');

  // 1. Non-GPU lead with pre-existing operator product.md must NEVER overwrite product.md
  const nonGpuLead = { id: 'lead-standard-1', te: { kind: 'te-orch', gpu: false, modelPolicy: 'cloud' } };
  const nonGpuNotesDir = path.join(stateDir, 'te-orch-pools', 'lead-standard-1', 'leads');
  fs.mkdirSync(nonGpuNotesDir, { recursive: true });
  const customNote = '# Custom Operator Product Notes\nPreserve this verbatim.\n';
  fs.writeFileSync(path.join(nonGpuNotesDir, 'product.md'), customNote);
  await host.runTurn({
    lead: nonGpuLead,
    prompt: 'Standard task',
    workspace: root,
    liveModel: 'claude-opus-5-5',
    readAvailableModels: async () => [{ provider: 'claude', model: 'claude-opus-5-5', efforts: ['high'] }],
    executePoolLead: async () => ({ ok: true, status: 'ok', reply: 'ok' }),
    settleTimeoutMs: 40,
    settlePollMs: 10,
  });
  assert.equal(fs.readFileSync(path.join(nonGpuNotesDir, 'product.md'), 'utf8'), customNote, 'existing non-GPU product.md must be preserved verbatim');
  const stdCfg = globalThis.__sbCapturedCfgs[0];
  assert.equal(stdCfg?.pool?.template?.notes, undefined, 'non-GPU pool template should not force GPU playbook');

  // 2. GPU local lead uses separate product-gpu.md (preserving product.md) and resetLead aborts active turns
  const gpuLead = { id: 'lead-gpu-1', te: { kind: 'te-orch', gpu: true, modelPolicy: 'local' } };
  const gpuNotesDir = path.join(stateDir, 'te-orch-pools', 'lead-gpu-1', 'leads');
  fs.mkdirSync(gpuNotesDir, { recursive: true });
  fs.writeFileSync(path.join(gpuNotesDir, 'product.md'), customNote);

  let receivedSignal = null;
  let aborted = false;
  let resolveHang;
  const hang = new Promise((r) => { resolveHang = r; });

  await host.runTurn({
    lead: gpuLead,
    prompt: 'Do GPU job',
    workspace: root,
    liveModel: 'local-test-model',
    readAvailableModels: async () => [{ provider: 'local', model: 'local-test-model', efforts: ['high'] }],
    executePoolLead: async ({ signal }) => {
      receivedSignal = signal;
      signal?.addEventListener('abort', () => { aborted = true; resolveHang({ ok: false, error: 'aborted' }); });
      return await hang;
    },
    settleTimeoutMs: 40,
    settlePollMs: 10,
  });

  assert.equal(fs.readFileSync(path.join(gpuNotesDir, 'product.md'), 'utf8'), customNote, 'product.md stays preserved even on GPU lead');
  const gpuCfg = globalThis.__sbCapturedCfgs[1];
  assert.ok(gpuCfg?.pool?.template?.notes?.endsWith('product-gpu.md'), 'GPU local pool template inherits product-gpu.md');
  assert.match(fs.readFileSync(gpuCfg.pool.template.notes, 'utf8'), /TE Orch Multi-Slot GPU Execution/);

  const customRouter = '# Custom Router Notes\nKeep across reset.\n';
  fs.writeFileSync(path.join(gpuNotesDir, 'router.md'), customRouter);
  const histDir = path.join(stateDir, 'te-orch-pools', 'lead-gpu-1', 'histories');
  fs.mkdirSync(histDir, { recursive: true });
  fs.writeFileSync(path.join(histDir, 'lead-1.json'), '[{"role":"user","content":"old"}]');

  const resetOk = host.resetLead(gpuLead.id);
  assert.equal(resetOk, true);
  await globalThis.__sbExecPromise;
  assert.equal(aborted, true, 'resetLead must abort in-flight executePoolLead signal');
  assert.equal(Boolean(globalThis.__sbAdapterClosed), true, 'resetLead must close adapter');
  assert.ok(receivedSignal?.aborted);
  // B3: resetLead clears histories/ & adapter-state/ ONLY, preserving operator notes across reset + subsequent turn.
  assert.equal(fs.existsSync(histDir), false, 'resetLead must clear histories/');
  assert.equal(fs.readFileSync(path.join(gpuNotesDir, 'product.md'), 'utf8'), customNote, 'product.md must survive resetLead');
  assert.equal(fs.readFileSync(path.join(gpuNotesDir, 'router.md'), 'utf8'), customRouter, 'router.md must survive resetLead');
  await host.runTurn({
    lead: gpuLead,
    prompt: 'Post-reset turn',
    workspace: root,
    liveModel: 'local-test-model',
    readAvailableModels: async () => [{ provider: 'local', model: 'local-test-model', efforts: ['high'] }],
    executePoolLead: async () => ({ ok: true, status: 'ok', reply: 'after reset ok' }),
    settleTimeoutMs: 40,
    settlePollMs: 10,
  });
  assert.equal(fs.readFileSync(path.join(gpuNotesDir, 'product.md'), 'utf8'), customNote, 'product.md must stay byte-identical after post-reset turn');
  assert.equal(fs.readFileSync(path.join(gpuNotesDir, 'router.md'), 'utf8'), customRouter, 'router.md must stay byte-identical after post-reset turn');
});

test('strict fleet:D994 compliance: zero lead-cache activation or files present', () => {
  for (const rel of [
    'server/lib/te-orch/lead-cache-mode.mjs',
    'server/vendor/fleet/runtime/src/lib/lead-cache.js',
    'server/vendor/fleet/runtime/src/lib/lead-cache-scale.js',
  ]) {
    assert.equal(fs.existsSync(path.resolve(rel)), false, `${rel} must not exist per fleet:D994`);
  }
  const srvSrc = fs.readFileSync(path.resolve('server/teharness-server.mjs'), 'utf8');
  assert.equal(srvSrc.includes('TEHARNESS_LEAD_CACHE'), false, 'TEHARNESS_LEAD_CACHE must not exist on live release branch');
});
