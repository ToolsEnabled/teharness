// 2026-12-20: (1) Antigravity ended turns with "invalid model selection ... is not recognized as a known model" when
// the account did not offer the model (its "Available models:" list printed) or could not load its model list; the
// hub treated it as final. It now retries on an account that offers the model, or once on the same account.
// (2) A lead marked busy with no live run never drained its queue and the Doctor could not see it; the hub now
// recovers that turn after a grace period, and the Doctor raises QUEUE_STALLED for an idle lead with a stuck queue.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { agyModelNotOfferedFailure, agyModelCapacityFailure } from '../server/lib/subscription-continuation.mjs';
import { leadLooksOrphaned, recoverOrphanedLeadTurn } from '../server/lib/orphaned-lead-turns.mjs';
import { MAX_TOTAL_RECOVERY_ATTEMPTS } from '../server/lib/restart-recovery.mjs';
import { createDoctorEngine } from '../server/lib/doctor-engine.mjs';

const tempDirs = [];
after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
function temp(prefix = 'th-qs-') {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
}
async function until(check, { timeoutMs = 8000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const v = await check(); if (v) return v; } catch {}
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const MODEL_ERR = 'error: invalid model selection (--model "gemini-4-neon-high" --effort ""): model gemini-4-neon-high is not recognized as a known model or custom model in settings';
const MODEL_LIST = ['Available models:', '  Gemini Hydrogen (High)', '  Gemini Hydrogen (XHigh)', '  Gemini Hydrogen (Medium)', '  Gemini Hydrogen (Low)'];

test('classifier: model not offered (list printed) vs model list unavailable; unrelated errors untouched', () => {
  const listed = agyModelNotOfferedFailure({ status: 'failed', text: `Live CLI exited. ${MODEL_ERR.slice(7)}\nAvailable models: Gemini Hydrogen (High), Gemini Hydrogen (Low)` });
  assert.equal(listed?.kind, 'not-offered');
  const bare = agyModelNotOfferedFailure({ status: 'failed', text: MODEL_ERR });
  assert.equal(bare?.kind, 'list-unavailable');
  assert.equal(agyModelNotOfferedFailure({ status: 'failed', text: 'UNAVAILABLE (code 503)' }), null);
  assert.equal(agyModelNotOfferedFailure({ status: 'completed', text: MODEL_ERR }), null);
  assert.equal(agyModelNotOfferedFailure({ status: 'failed', limitReached: true, text: MODEL_ERR }), null);
  assert.equal(agyModelCapacityFailure({ status: 'failed', text: MODEL_ERR }), null, 'not a capacity failure');
});

// Antigravity stand-in: per launch, either the model error on stderr (exit 1, no result) or a successful answer.
function agySpawner(plan, launches) {
  return (_command, args, opts = {}) => {
    const proc = Object.assign(new EventEmitter(), {
      killed: false, exitCode: null, signalCode: null, pid: undefined,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const home = opts.env?.HOME || null;
    const step = plan(launches.length, home);
    launches.push({ args: [...args], home, step: step.kind });
    const exit = (code) => {
      if (proc.exitCode !== null) return;
      proc.exitCode = code;
      proc.emit('exit', code, null);
      proc.emit('close', code, null);
    };
    proc.kill = () => { proc.killed = true; setImmediate(() => exit(0)); return true; };
    proc.stdin.on('data', () => {
      if (step.kind === 'ok') {
        proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'conv-ok', init: { model: 'gemini-4-neon-high' } })}\n`);
        proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: step.text, usage: { input_tokens: 5, output_tokens: 2, cache_read_tokens: 0 } } })}\n`);
        setImmediate(() => exit(0));
      } else {
        proc.stderr.write(`${MODEL_ERR}\n${step.kind === 'listed' ? `${MODEL_LIST.join('\n')}\n` : ''}`);
        setTimeout(() => exit(1), 5);
      }
    });
    return proc;
  };
}

async function agyHub(t, plan, { accounts = [] } = {}) {
  const stateDir = temp('th-agy-model-');
  const launches = [];
  const hub = createHarnessServer({
    port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli', enableFleetHub: false,
    detectCliOnPath: (bin) => ({ installed: bin === 'agy' }),
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 8 }),
    spawnImpl: agySpawner(plan, launches),
    agyModelRetryDelayMs: 10,
  });
  await hub.listen();
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const call = async (suffix, body) => {
    const res = await fetch(url + suffix, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const json = await res.json();
    assert.ok(res.status < 400, `${suffix}: ${JSON.stringify(json).slice(0, 300)}`);
    return json;
  };
  for (const acc of accounts) {
    fs.mkdirSync(acc.profileDir, { recursive: true, mode: 0o700 });
    await call('/api/telogins', { action: 'add', provider: 'antigravity', id: acc.id, label: acc.id, profileDir: acc.profileDir });
  }
  if (accounts.length) await call('/api/telogins', { action: 'update', id: 'acc-antigravity-local', enabled: false });
  const { lead } = await call('/api/leads', { name: 'Gemini lead', provider: 'antigravity', workspace: stateDir, mode: 'READ' });
  const readLead = async () => (await call('/api/state')).leads.find((l) => l.id === lead.id);
  const send = (text) => call(`/api/leads/${lead.id}/message`, { text, mode: 'READ' });
  const settled = () => until(async () => {
    const l = await readLead();
    const last = l.messages.filter((m) => m.role === 'assistant' && !m.streaming).at(-1);
    return l.status !== 'working' && last ? last : null;
  }, { label: 'turn settled' });
  const events = () => {
    const f = path.join(stateDir, 'events.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x)) : [];
  };
  return { launches, send, settled, events, stateDir };
}

test('model list could not load: the same account is retried once and the turn succeeds', async (t) => {
  const { launches, send, settled, events } = await agyHub(t, (n) => (n === 0 ? { kind: 'bare' } : { kind: 'ok', text: 'Done after retry.' }));
  await send('Do the work');
  const reply = await settled();
  assert.equal(launches.length, 2, JSON.stringify(launches));
  assert.match(reply.text, /Done after retry\./);
  assert.doesNotMatch(reply.text, /Live CLI \(Antigravity\) failed/);
  assert.ok(events().some((e) => e.type === 'lead_agy_model_retry' && e.kind === 'list-unavailable'));
});

test('account does not offer the model: the turn moves to an account that does, and the first is skipped for that model', async (t) => {
  const root = temp('th-agy-accts-');
  const profA = path.join(root, 'agy-a');
  const profB = path.join(root, 'agy-b');
  const { launches, send, settled, events } = await agyHub(t,
    (_n, home) => (home === profA ? { kind: 'listed' } : { kind: 'ok', text: `Answered from ${home === profB ? 'B' : home}` }),
    { accounts: [{ id: 'agy-a', profileDir: profA }, { id: 'agy-b', profileDir: profB }] });
  await send('First task');
  const reply = await settled();
  assert.match(reply.text, /Answered from B/, `launches: ${JSON.stringify(launches.map((l) => [l.home, l.step]))}`);
  assert.doesNotMatch(reply.text, /Live CLI \(Antigravity\) failed/);
  assert.ok(events().some((e) => e.type === 'lead_agy_model_retry' && e.kind === 'not-offered' && e.fromAccountId === 'agy-a'));
  // The next turn does not try account A for this model again.
  const before = launches.length;
  await send('Second task');
  await until(() => launches.length > before, { label: 'second launch' });
  await settled();
  assert.ok(launches.slice(before).every((l) => l.home !== profA), `account A used again: ${JSON.stringify(launches.slice(before))}`);
});

test('orphaned lead: busy flag with no live run is detected; its turn is queued to continue once and the lead freed', () => {
  assert.equal(leadLooksOrphaned({ status: 'working' }, { hasLiveRun: true }), false);
  assert.equal(leadLooksOrphaned({ status: 'working' }, { hasLiveRun: false, routing: true }), false);
  assert.equal(leadLooksOrphaned({ status: 'ready' }, { hasLiveRun: false }), false);
  assert.equal(leadLooksOrphaned({ status: 'ready', inflight: { id: 'q1' } }, { hasLiveRun: false }), true);
  assert.equal(leadLooksOrphaned({ status: 'working' }, { hasLiveRun: false, available: false }), false);

  const lead = {
    status: 'working',
    inflight: { id: 'q_turn', prompt: 'keep working', execMode: 'live-cli', assistantId: 'm_a', attempt: 0, at: '2026-12-20T00:00:00.000Z' },
    messages: [{ id: 'm_u', role: 'user', text: 'keep working' }, { id: 'm_a', role: 'assistant', streaming: true, text: 'partial' }],
    queue: [{ id: 'q_steer', forcedSteer: true, text: 'steer' }, { id: 'q_next', text: 'next message' }],
  };
  const out = recoverOrphanedLeadTurn(lead, { execMode: 'live-cli', newId: () => 'x' });
  assert.equal(out.requeued, true);
  assert.equal(lead.status, 'ready');
  assert.equal(lead.inflight, undefined);
  assert.deepEqual(lead.queue.map((q) => q.id), ['q_steer', 'q_turn', 'q_next'], 'steer stays first; lost turn before later messages');
  assert.equal(lead.queue[1].text, 'keep working');
  assert.equal(lead.queue[1].attempt, 1);
  assert.equal(lead.queue[1].resumeFromMessageId, 'm_a');
  assert.equal(lead.messages[1].streaming, false);
  assert.match(lead.messages[1].text, /Queued to continue once/);

  const spent = { status: 'working', inflight: { id: 'q2', prompt: 'p', execMode: 'live-cli', attempt: MAX_TOTAL_RECOVERY_ATTEMPTS, totalAttempts: MAX_TOTAL_RECOVERY_ATTEMPTS }, messages: [], queue: [{ id: 'q_after', text: 'after' }] };
  const spentOut = recoverOrphanedLeadTurn(spent, { execMode: 'live-cli', newId: () => 'y' });
  assert.equal(spentOut.requeued, true, 'orphaned turns continue with bounded backoff instead of permanently dropping');
  assert.ok(spentOut.backoffMs > 0);
  assert.equal(spent.status, 'ready');
  assert.deepEqual(spent.queue.map((q) => q.id), ['q2', 'q_after']);

  const disabled = { status: 'working', inflight: { id: 'q3', prompt: 'p', execMode: 'live-cli' }, messages: [], queue: [{ id: 'q_after', text: 'after' }] };
  assert.equal(recoverOrphanedLeadTurn(disabled, { execMode: 'live-cli', resumeOnRestart: false, newId: () => 'z' }).requeued, false);
  assert.equal(disabled.status, 'ready');
  assert.deepEqual(disabled.queue.map((q) => q.id), ['q_after'], 'queue behind it is freed when resumeOnRestart is explicitly off');
});

test('orphan recovery never touches a lead whose turn is genuinely running past the grace period', async (t) => {
  const stateDir = temp('th-orphan-live-');
  let release;
  const hub = createHarnessServer({
    port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli', enableFleetHub: false,
    detectCliOnPath: (bin) => ({ installed: bin === 'agy' }),
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, load1m: 0, cores: 8 }),
    resourceCheckIntervalMs: 20, orphanedLeadGraceMs: 40,
    spawnImpl: () => {
      const proc = Object.assign(new EventEmitter(), { killed: false, exitCode: null, signalCode: null, pid: undefined,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const exit = () => { if (proc.exitCode !== null) return; proc.exitCode = 0; proc.emit('exit', 0, null); proc.emit('close', 0, null); };
      proc.kill = () => { setImmediate(exit); return true; };
      proc.stdin.on('data', () => {
        proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'c1', init: { model: 'gemini-4-neon-high' } })}\n`);
        release = () => {
          proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'finished', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 } } })}\n`);
          setImmediate(exit);
        };
      });
      return proc;
    },
  });
  await hub.listen();
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const post = async (p, b) => (await fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
  const { lead } = await post('/api/leads', { name: 'Long lead', provider: 'antigravity', workspace: stateDir, mode: 'READ' });
  await post(`/api/leads/${lead.id}/message`, { text: 'long job', mode: 'READ' });
  await until(() => typeof release === 'function', { label: 'turn running' });
  await new Promise((r) => setTimeout(r, 400)); // ten times the grace period
  const mid = (await (await fetch(url + '/api/state')).json()).leads.find((l) => l.id === lead.id);
  assert.equal(mid.status, 'working');
  const evFile = path.join(stateDir, 'events.jsonl');
  const evs = fs.existsSync(evFile) ? fs.readFileSync(evFile, 'utf8') : '';
  assert.doesNotMatch(evs, /lead_orphaned_turn_recovered/);
  release();
  await until(async () => (await (await fetch(url + '/api/state')).json()).leads.find((l) => l.id === lead.id)?.status === 'ready', { label: 'finished' });
});

test('Doctor raises QUEUE_STALLED for an idle lead with an old queued message, but not for parked or running ones', async () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const old = new Date(now - 3600_000).toISOString();
  const state = {
    execMode: 'live-cli',
    doctorPolicy: { stallThresholdSec: 900 },
    leads: [
      { id: 'lead_stuck', status: 'working', inflight: { id: 'q0' }, queue: [{ id: 'q1', at: old, text: 'hi' }], messages: [], workers: [] },
      { id: 'lead_parked', status: 'ready', queue: [{ id: 'q2', at: old, text: 'hi', wait: { replyId: 'r' } }], messages: [], workers: [] },
      { id: 'lead_running', status: 'working', queue: [{ id: 'q3', at: old, text: 'hi' }], messages: [], workers: [] },
      { id: 'lead_fresh', status: 'ready', queue: [{ id: 'q4', at: new Date(now - 10_000).toISOString(), text: 'hi' }], messages: [], workers: [] },
    ],
  };
  const runs = new Map([['lead_running', { startedAt: now - 1000, lastActivityAt: now - 500, cancel: () => {} }]]);
  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore: { getPublicSnapshot: () => ({ detectedClis: { claude: { installed: true, healthy: true } }, accounts: [{ provider: 'claude', enabled: true, health: 'healthy' }] }) },
    store: { getHealth: () => ({ healthy: true }) },
    getActiveRuns: () => runs,
    nowMsFn: () => now,
  });
  const snap = await engine.runDiagnostics({ trigger: 'diagnose', forceJournal: true });
  const text = JSON.stringify(snap);
  assert.match(text, /QUEUE_STALLED:lead_stuck@3600s_busy_without_run/);
  assert.doesNotMatch(text, /QUEUE_STALLED:lead_parked/);
  assert.doesNotMatch(text, /QUEUE_STALLED:lead_running/);
  assert.doesNotMatch(text, /QUEUE_STALLED:lead_fresh/);
});
