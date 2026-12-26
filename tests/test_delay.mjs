import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { localFetch } from './fixture-http.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { loadTui } from './ui-vm.mjs';

import {
  formatDelayStatusText,
  isDelaySlashMessage,
  isOwnerStopDirective,
  parseDelayCommand,
} from '../server/lib/goal-loop.mjs';
import { TEHARNESS_OWNED_COMMANDS } from '../server/lib/native-commands.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const temporaryStates = [];
after(async () => {
  for (const dir of temporaryStates) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function tempState(prefix = 'teharness-delay-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryStates.push(dir);
  return dir;
}

async function waitFor(read, ready, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    last = await read();
    if (ready(last)) return last;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}. Last value: ${JSON.stringify(last)?.slice(0, 500)}`);
}

function extractUserText(msg) {
  const rawContent = msg?.message?.content;
  if (typeof rawContent === 'string') return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
  }
  return JSON.stringify(rawContent || '');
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

function replyClaude(proc, text, sessionId = 'claude-delay-1') {
  proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: text, session_id: sessionId })}\n`);
  setImmediate(() => proc.emit('close', 0, null));
}

async function openDelayHub(t, {
  stateDir,
  execMode = 'live-cli',
  spawnImpl,
  minDelayMs = 40,
  schedulerSweepIntervalMs = 80,
} = {}) {
  stateDir ??= tempState();
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode,
    minDelayMs,
    schedulerSweepIntervalMs,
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

async function spawnClaudeLead(req, name = 'delay-lead') {
  const res = await req('/api/leads', 'POST', { name, provider: 'claude', model: 'claude-opus-5-5', mode: 'ACT' });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.lead;
}

// ── 1. Parser & status unit tests ────────────────────────────────────────────

test('isDelaySlashMessage and parseDelayCommand handle /delay minutes, units, verbatim prompts, status and cancel', () => {
  assert.equal(isDelaySlashMessage('/delay 10 check the build'), true);
  assert.equal(isDelaySlashMessage('/delay'), true);
  assert.equal(isDelaySlashMessage('/delayed later'), false);
  assert.equal(isDelaySlashMessage('/loop 5m hi'), false);

  assert.deepEqual(parseDelayCommand('/delay'), { ok: true, action: 'status' });
  assert.deepEqual(parseDelayCommand('/delay status'), { ok: true, action: 'status' });
  assert.deepEqual(parseDelayCommand('/delay stop'), { ok: true, action: 'stop' });
  assert.deepEqual(parseDelayCommand('/delay cancel'), { ok: true, action: 'stop' });

  // Bare number = minutes (the owner's /delay #m form, with or without the #)
  const bare = parseDelayCommand('/delay 10 Summarize the build log');
  assert.equal(bare.ok, true);
  assert.equal(bare.action, 'start');
  assert.equal(bare.delayMs, 10 * 60_000);
  assert.equal(bare.prompt, 'Summarize the build log');

  const hash = parseDelayCommand('/delay #10 Summarize the build log');
  assert.equal(hash.ok, true);
  assert.equal(hash.delayMs, 10 * 60_000);
  assert.equal(hash.prompt, 'Summarize the build log');

  const hashUnit = parseDelayCommand('/delay #10m Summarize the build log');
  assert.equal(hashUnit.ok, true);
  assert.equal(hashUnit.delayMs, 10 * 60_000);

  // Fractional minutes
  const frac = parseDelayCommand('/delay 0.5 Half a minute check');
  assert.equal(frac.ok, true);
  assert.equal(frac.delayMs, 30_000);

  // Unit tokens honoured as written
  const secs = parseDelayCommand('/delay 30s Quick check');
  assert.equal(secs.ok, true);
  assert.equal(secs.delayMs, 30_000);
  const hrs = parseDelayCommand('/delay 2h Watch the run');
  assert.equal(hrs.ok, true);
  assert.equal(hrs.delayMs, 2 * 3_600_000);

  // Outer-quoted single prompt unwrapped cleanly
  const quoted = parseDelayCommand('/delay 5 "Run the suite and report"');
  assert.equal(quoted.ok, true);
  assert.equal(quoted.prompt, 'Run the suite and report');

  // Multiline prompts, inner quotes, and apostrophes preserved verbatim
  const complexPrompt = 'Check "build.log" and don\'t skip:\n- line 2\n- "step 3"';
  const verbatim = parseDelayCommand(`/delay 5 ${complexPrompt}`);
  assert.equal(verbatim.ok, true);
  assert.equal(verbatim.prompt, complexPrompt);

  // Owner stop directive recognizes delay
  assert.equal(isOwnerStopDirective('please stop the delay'), true);

  // Errors
  assert.equal(parseDelayCommand('/delay abc hi').ok, false);
  assert.equal(parseDelayCommand('/delay abc hi').error, 'invalid_delay');
  assert.equal(parseDelayCommand('/delay "5" hi').error, 'invalid_delay');
  assert.equal(parseDelayCommand('/delay 0 hi').error, 'delay_too_short');
  assert.equal(parseDelayCommand('/delay 1s too short', { minDelayMs: 10_000 }).error, 'delay_too_short');
  assert.equal(parseDelayCommand('/delay 40d too far', { maxDelayMs: 30 * 86_400_000 }).error, 'delay_too_long');
  assert.equal(parseDelayCommand('/delay 10').error, 'missing_prompt');
  assert.equal(parseDelayCommand('/delay').action, 'status');
});

test('formatDelayStatusText renders armed, fired and cancelled states', () => {
  const baseMs = Date.parse('2026-12-20T08:00:00.000Z');
  assert.match(formatDelayStatusText(null), /No delayed prompt is armed/);
  const armed = formatDelayStatusText({
    status: 'armed',
    prompt: 'Check the build',
    fireAt: '2026-12-20T08:10:00.000Z',
  }, baseMs);
  assert.match(armed, /armed/);
  assert.match(armed, /10m/);
  assert.match(armed, /Check the build/);
  assert.match(formatDelayStatusText({ status: 'fired', prompt: 'Check the build', firedAt: '2026-12-20T08:10:00.000Z' }), /fired/);
  assert.match(formatDelayStatusText({ status: 'cancelled', prompt: 'Check the build' }), /cancelled/);
});

// ── 2. End-to-end Hub integration tests ──────────────────────────────────────

test('/delay arms a one-shot send that delivers the prompt verbatim after the delay', async (t) => {
  const seenPrompts = [];
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    seenPrompts.push(extractUserText(msg));
    replyClaude(proc, 'Delayed prompt handled.');
  });

  const hub = await openDelayHub(t, { spawnImpl });
  const lead = await spawnClaudeLead(hub.req, 'delay-fire-lead');

  const start = await hub.req(`/api/leads/${lead.id}/message`, 'POST', { text: '/delay 0.05s Summarize "build.log"\nLine 2' });
  assert.equal(start.status, 200);
  assert.equal(start.data.delay.status, 'armed');
  assert.equal(start.data.delay.prompt, 'Summarize "build.log"\nLine 2');
  assert.equal(start.data.delay.delayMs, 50);

  // Control notice recorded in lead messages on arm.
  const armedMsgs = start.data.lead?.messages || [];
  assert.ok(armedMsgs.some((m) => m.kind === 'delay-status' && /Delayed prompt armed/.test(m.text)));

  // Nothing is sent before the delay elapses.
  await delay(20);
  assert.equal(seenPrompts.length, 0, 'prompt must not be sent before the delay');

  const fired = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/delay`)).data.delay,
    (d) => d?.status === 'fired',
    'delayed prompt fired',
  );
  assert.equal(fired.prompt, 'Summarize "build.log"\nLine 2');
  assert.ok(fired.firedAt, 'firedAt recorded');

  await waitFor(() => seenPrompts.length, (n) => n >= 1, 'prompt delivered to the lead');
  assert.ok(seenPrompts[0].includes('Summarize "build.log"\nLine 2'), 'prompt delivered verbatim with quotes and newline');

  // A fired delay is not sent again.
  await delay(200);
  assert.equal(seenPrompts.length, 1, 'one-shot: no repeat send');
});

test('/delay queues behind a busy running turn without interrupting it and fires right after', async (t) => {
  const seenPrompts = [];
  let holdFirstProc = null;
  let firstCompleted = false;
  let firstKilledBeforeDone = false;

  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    const txt = extractUserText(msg);
    seenPrompts.push(txt);
    if (seenPrompts.length === 1) {
      holdFirstProc = proc;
      proc.kill = () => {
        if (!firstCompleted) firstKilledBeforeDone = true;
        setImmediate(() => proc.emit('close', null, 'SIGTERM'));
        return true;
      };
      return;
    }
    replyClaude(proc, 'Second turn (delayed) handled.');
  });

  // Use a long sweep interval so this test proves immediate FIFO queue drain, not sweep polling.
  const hub = await openDelayHub(t, { spawnImpl, schedulerSweepIntervalMs: 30_000 });
  const lead = await spawnClaudeLead(hub.req, 'delay-busy-lead');

  // Start an active turn and wait until its process has received stdin.
  const firstTurn = await hub.req(`/api/leads/${lead.id}/message`, 'POST', { text: 'Long running turn' });
  assert.equal(firstTurn.status, 200);
  await waitFor(() => Boolean(holdFirstProc), (ok) => ok, 'first turn in flight');

  // Arm a short delay while the first turn is still running.
  const arm = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay 0.05s Queued delayed follow-up' });
  assert.equal(arm.status, 200);
  assert.equal(arm.data.delay.status, 'armed');

  // Wait past the delay expiry: first turn must NOT be interrupted, delayed prompt must be queued.
  await delay(140);
  assert.equal(firstKilledBeforeDone, false, 'delayed send must never interrupt a running turn');
  assert.equal(seenPrompts.length, 1, 'delayed send must wait for the running turn');

  // Complete the first turn; the queued delayed prompt must run immediately.
  firstCompleted = true;
  replyClaude(holdFirstProc, 'First turn complete.');

  await waitFor(() => seenPrompts.length, (n) => n >= 2, 'delayed prompt drained immediately after running turn', 3000);
  assert.match(seenPrompts[1], /Queued delayed follow-up/);
  assert.equal(firstKilledBeforeDone, false);

  // Verify the first turn completed with its reply (was never interrupted) and the second also completed.
  const finalState = await waitFor(
    async () => (await hub.req('/api/state')).data.leads.find((l) => l.id === lead.id),
    (l) => l?.status === 'ready' && (l.messages || []).some((m) => m.role === 'assistant' && /Second turn \(delayed\) handled\./.test(m.text || '')),
    'both turns completed cleanly',
  );
  assert.ok(finalState.messages.some((m) => m.role === 'assistant' && /First turn complete\./.test(m.text || '')), 'first turn completed without interruption');
});

test('/delay stop cancels the armed send and /delay status reports the state', async (t) => {
  const seenPrompts = [];
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    seenPrompts.push(extractUserText(msg));
    replyClaude(proc, 'Done.');
  });

  const hub = await openDelayHub(t, { spawnImpl });
  const lead = await spawnClaudeLead(hub.req, 'delay-cancel-lead');

  const arm = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay 10 Later please' });
  assert.equal(arm.status, 200);
  assert.equal(arm.data.delay.status, 'armed');

  const status = await hub.req(`/api/leads/${lead.id}/delay`);
  assert.equal(status.status, 200);
  assert.equal(status.data.delay.status, 'armed');
  const statusMsg = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay status' });
  assert.equal(statusMsg.status, 200);
  assert.match(statusMsg.data.message, /armed/);

  const stop = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay stop' });
  assert.equal(stop.status, 200);
  assert.equal(stop.data.delay, null);
  assert.match(stop.data.message, /cancelled/i);

  await delay(250);
  assert.equal(seenPrompts.length, 0, 'cancelled delay must never fire');
  const after = await hub.req(`/api/leads/${lead.id}/delay`);
  assert.equal(after.data.delay, null);
});

test('/delay accepts an object payload (delayMs / minutes) and replaces an earlier armed delay', async (t) => {
  const seenPrompts = [];
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    seenPrompts.push(extractUserText(msg));
    replyClaude(proc, 'Noted.');
  });

  const hub = await openDelayHub(t, { spawnImpl });
  const lead = await spawnClaudeLead(hub.req, 'delay-replace-lead');

  const first = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay 10 First never fires' });
  assert.equal(first.status, 200);

  const second = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', {
    action: 'start',
    delayMs: 60,
    prompt: 'Second "wins"\nverbatim',
  });
  assert.equal(second.status, 200);
  assert.equal(second.data.delay.delayMs, 60);
  assert.equal(second.data.delay.prompt, 'Second "wins"\nverbatim');
  assert.match(second.data.message, /replaced the earlier delayed prompt: First never fires/);

  const fired = await waitFor(
    async () => (await hub.req(`/api/leads/${lead.id}/delay`)).data.delay,
    (d) => d?.status === 'fired',
    'replacement delay fired',
  );
  assert.equal(fired.prompt, 'Second "wins"\nverbatim');
  await waitFor(() => seenPrompts.length, (n) => n >= 1, 'replacement prompt delivered');
  assert.ok(seenPrompts[0].includes('Second "wins"\nverbatim'));
  assert.equal(seenPrompts.length, 1, 'replaced delay never fires');
});

test('/delay rejects invalid input cleanly (string and object payloads)', async (t) => {
  const { spawnImpl } = createScriptedSpawner(({ proc }) => replyClaude(proc, 'ok'));
  const hub = await openDelayHub(t, { spawnImpl });
  const lead = await spawnClaudeLead(hub.req, 'delay-invalid-lead');

  const noPrompt = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay 10' });
  assert.equal(noPrompt.status, 400);
  assert.equal(noPrompt.data.error, 'missing_prompt');

  const badDelay = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay soon check' });
  assert.equal(badDelay.status, 400);
  assert.equal(badDelay.data.error, 'invalid_delay');

  const tooShort = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay 0.01s too short' });
  assert.equal(tooShort.status, 400);
  assert.equal(tooShort.data.error, 'delay_too_short');

  const objZero = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { action: 'start', delayMs: 0, prompt: 'Zero rejected' });
  assert.equal(objZero.status, 400);
  assert.equal(objZero.data.error, 'delay_too_short');

  const objNeg = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { action: 'start', delayMs: -50, prompt: 'Neg rejected' });
  assert.equal(objNeg.status, 400);
  assert.equal(objNeg.data.error, 'delay_too_short');

  const objNoPrompt = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { action: 'start', minutes: 1, prompt: '   ' });
  assert.equal(objNoPrompt.status, 400);
  assert.equal(objNoPrompt.data.error, 'missing_prompt');

  const badAction = await hub.req(`/api/leads/${lead.id}/delay`, 'POST', { action: 'frobnicate' });
  assert.equal(badAction.status, 400);
  assert.equal(badAction.data.error, 'invalid_delay_action');
});

test('/delay survives a full hub restart and fires the armed send on boot', async (t) => {
  const stateDir = tempState('teharness-delay-restart-');
  const seenPrompts = [];
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    seenPrompts.push(extractUserText(msg));
    replyClaude(proc, 'Survived the restart.', 'claude-delay-persist-1');
  });

  const hub1 = await openDelayHub(t, { stateDir, spawnImpl });
  const lead = await spawnClaudeLead(hub1.req, 'delay-restart-lead');
  const arm = await hub1.req(`/api/leads/${lead.id}/delay`, 'POST', { command: '/delay 0.05s Survive the restart' });
  assert.equal(arm.status, 200);

  // Shut the hub down before the delay elapses; the send is overdue while it is down.
  await hub1.close();
  await delay(320);

  const hub2 = await openDelayHub(t, { stateDir, spawnImpl });
  const fired = await waitFor(
    async () => (await hub2.req(`/api/leads/${lead.id}/delay`)).data.delay,
    (d) => d?.status === 'fired',
    'overdue delay fired after hub restart',
  );
  assert.equal(fired.prompt, 'Survive the restart');
  await waitFor(() => seenPrompts.length, (n) => n >= 1, 'prompt delivered after restart');
  assert.match(seenPrompts[0], /Survive the restart/);
});

test('/delay is cancelled cleanly by lead deletion and owner stop directive', async (t) => {
  const seenPrompts = [];
  const { spawnImpl } = createScriptedSpawner(({ proc, msg }) => {
    if (msg?.type !== 'user') return;
    seenPrompts.push(extractUserText(msg));
    replyClaude(proc, 'ok');
  });

  const hub = await openDelayHub(t, { spawnImpl });
  const lead1 = await spawnClaudeLead(hub.req, 'delay-stop-directive-lead');
  await hub.req(`/api/leads/${lead1.id}/delay`, 'POST', { command: '/delay 10 Never fire after stop' });
  const stopMsg = await hub.req(`/api/leads/${lead1.id}/message`, 'POST', { text: 'please stop the delay' });
  assert.equal(stopMsg.status, 200);
  const afterStop = await hub.req(`/api/leads/${lead1.id}/delay`);
  assert.equal(afterStop.data.delay.status, 'cancelled');

  const lead2 = await spawnClaudeLead(hub.req, 'delay-delete-lead');
  await hub.req(`/api/leads/${lead2.id}/delay`, 'POST', { command: '/delay 0.06s Never fire after delete' });
  const del = await hub.req(`/api/leads/${lead2.id}`, 'DELETE');
  assert.equal(del.status, 200);
  await delay(150);
  assert.equal(seenPrompts.some((p) => p.includes('Never fire after delete')), false);
});

test('/delay is registered in the native commands and the TUI, with its armed status banner', async () => {
  assert.ok(TEHARNESS_OWNED_COMMANDS.has('/delay'), 'TEHARNESS_OWNED_COMMANDS missing /delay');
  const tuiSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tui/teharness-tui.mjs'), 'utf8');
  assert.match(tuiSrc, /cmd:\s*'\/delay'/);
  assert.match(tuiSrc, /DELAY ARMED/);
  const tuiMod = loadTui();
  assert.ok(tuiMod, 'TUI module loads cleanly in VM');
});
