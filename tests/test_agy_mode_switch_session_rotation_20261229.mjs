// Regression suite for Antigravity mode-switch session rotation and TESolo runtime mode deltas.
// Antigravity (`agy --conversation <id>`) caches the Turn-1 `--agent` system prompt inside the
// saved conversation; reusing a conversation created in READ mode after switching to ACT mode
// (or vice versa) replays a stale mode header across turns and compactions.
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
import * as tesoloRuntime from '../server/lib/tesolo-runtime.mjs';

const VENDORS = ['codex', 'claude', 'grok', 'antigravity'];

async function eventually(read, predicate, timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Expected state was not reached: ${JSON.stringify(value)?.slice(-2500)}`);
}

function fakeAgyCli(attempts, prefix = 'agy-conv') {
  let seq = 0;
  return (bin, args, { env }) => {
    const provider = path.basename(bin).replace(/\.(exe|cmd)$/i, '');
    assert.equal(provider, 'agy', `expected agy binary, got ${bin}`);
    const convIdx = args.indexOf('--conversation');
    const convArg = convIdx >= 0 ? args[convIdx + 1] : null;
    const agentIdx = args.indexOf('--agent');
    const agentName = agentIdx >= 0 ? args[agentIdx + 1] : null;
    let agentProfileText = '';
    if (agentName && env?.HOME) {
      const profilePath = path.join(env.HOME, '.gemini', 'config', 'agents', `${agentName}.md`);
      if (fs.existsSync(profilePath)) agentProfileText = fs.readFileSync(profilePath, 'utf8');
    }
    const threadId = convArg || `${prefix}-${++seq}`;
    const record = { args: [...args], convArg, agentName, agentProfileText, threadId, stdinText: '' };
    attempts.push(record);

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

    proc.stdin.on('data', (chunk) => {
      record.stdinText += chunk.toString('utf8');
      if (!record.stdinText.includes('\n') || record.responded) return;
      record.responded = true;
      queueMicrotask(() => {
        proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: threadId, init: { cwd: process.cwd(), tools: [] } })}\n`);
        proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: threadId, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: `Reply on ${threadId}\n` } })}\n`);
        proc.stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: threadId, status: 'SUCCESS', response: `Reply on ${threadId}`, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } } })}\n`);
        proc.exitCode = 0;
        proc.stdout.end();
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
    });
    return proc;
  };
}

async function reqJson(base, method, urlPath, body) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

test('shouldRotateAntigravitySessionForMode handles mode changes, legacy sessions, and non-agy providers', () => {
  assert.equal(typeof tesoloRuntime.shouldRotateAntigravitySessionForMode, 'function',
    'shouldRotateAntigravitySessionForMode must be exported from tesolo-runtime.mjs');
  const fn = tesoloRuntime.shouldRotateAntigravitySessionForMode;

  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1', mode: 'READ' }, mode: 'ACT' }), true);
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1', mode: 'ACT' }, mode: 'READ' }), true);
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1', mode: 'ACT' }, mode: 'ACT' }), false);
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1', modeInvalidated: true }, mode: 'ACT' }), true);
  assert.equal(fn({ provider: 'claude', saved: { threadId: 't1', mode: 'READ' }, mode: 'ACT' }), false);
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1' }, mode: 'ACT', recovery: true }), false);

  const legacyHistory = [
    { role: 'user', mode: 'ACT', text: 'earlier claude turn' },
    { role: 'system', kind: 'handoff', text: 'Switched lead -> Antigravity' },
    { role: 'user', mode: 'READ', text: 'read question that created agy conv' },
    { role: 'assistant', text: 'read reply' },
    { role: 'user', mode: 'ACT', text: 'now work' },
  ];
  assert.equal(fn({
    provider: 'antigravity',
    saved: { threadId: 'legacy-1' },
    mode: 'ACT',
    leadMessages: legacyHistory,
  }), true);

  const legacyActHistory = [
    { role: 'system', kind: 'handoff', text: 'Switched lead -> Antigravity' },
    { role: 'user', mode: 'ACT', text: 'started in act' },
    { role: 'assistant', text: 'ok' },
  ];
  assert.equal(fn({
    provider: 'antigravity',
    saved: { threadId: 'legacy-2' },
    mode: 'ACT',
    leadMessages: legacyActHistory,
  }), false);
});

test('buildUnifiedTesoloContext emits [Updated Runtime Mode] delta when mode changes between turns', () => {
  const tracker = tesoloRuntime.createTesoloContextTracker();
  const t1 = tesoloRuntime.buildUnifiedTesoloContext({
    tracker,
    leadId: 'lead-mode-delta',
    threadId: 'main',
    cwd: process.cwd(),
    mode: 'READ',
    provider: 'antigravity',
    apiOnly: true,
    userPrompt: 'inspect status',
    isFirstTurn: true,
  });
  assert.match(t1.systemPrompt, /mode=READ/);

  const t2 = tesoloRuntime.buildUnifiedTesoloContext({
    tracker,
    leadId: 'lead-mode-delta',
    threadId: 'main',
    cwd: process.cwd(),
    mode: 'ACT',
    provider: 'antigravity',
    apiOnly: true,
    userPrompt: 'apply the fix',
    isFirstTurn: false,
  });
  assert.match(t2.deltaContext, /\[Updated Runtime Mode\]/);
  assert.match(t2.deltaContext, /ACT \(Work\) mode/);
  assert.match(t2.prompt, /\[Updated Runtime Mode\]/);

  const t3 = tesoloRuntime.buildUnifiedTesoloContext({
    tracker,
    leadId: 'lead-mode-delta',
    threadId: 'main',
    cwd: process.cwd(),
    mode: 'ACT',
    provider: 'antigravity',
    apiOnly: true,
    userPrompt: 'next step',
    isFirstTurn: false,
  });
  assert.doesNotMatch(t3.deltaContext, /\[Updated Runtime Mode\]/);
});

test('Antigravity lead rotates away from stale READ conversation when switched to ACT (and back), preserving warm thread when unchanged', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-mode-'));
  const stateDir = path.join(tmpRoot, 'state');
  const workspaceDir = path.join(tmpRoot, 'work');
  const agyProfile = path.join(tmpRoot, 'antigravity-profile');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(agyProfile, { recursive: true });

  const attempts = [];
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, cores: 8, load1m: 1 }),
    execMode: 'live-cli',
    spawnImpl: fakeAgyCli(attempts),
    detectCliOnPath: (bin) => ({ bin, installed: VENDORS.includes(bin) || bin === 'agy' }),
  });
  t.after(async () => {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const { url: base } = await srv.listen();

  for (const vendor of VENDORS) {
    const enabled = vendor === 'antigravity';
    const saved = await reqJson(base, 'POST', '/api/telogins', {
      action: 'update',
      id: `acc-${vendor}-local`,
      enabled,
      ...(enabled ? { profileDir: agyProfile } : {}),
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
  }

  const created = await reqJson(base, 'POST', '/api/leads', {
    name: 'AgyModeTest',
    workspace: workspaceDir,
    provider: 'antigravity',
    mode: 'READ',
    fleetMode: 'off',
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const leadId = created.data.lead.id;

  const waitReady = (minAttempts) => eventually(
    async () => {
      const st = await reqJson(base, 'GET', '/api/state');
      const lead = st.data.leads.find((l) => l.id === leadId);
      return { lead, attemptCount: attempts.length };
    },
    ({ lead, attemptCount }) => attemptCount >= minAttempts && lead && lead.status === 'ready',
  );

  // Turn 1: READ mode creates agy-conv-1 with mode=READ system prompt
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 1 read inspection' });
  await waitReady(1);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].convArg, null);
  assert.match(attempts[0].agentProfileText, /mode=READ/);
  assert.match(attempts[0].agentProfileText, /Read-only mode active/);

  // Switch to Work (ACT) mode
  const patchAct = await reqJson(base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' });
  assert.equal(patchAct.status, 200);

  // Turn 2: MUST rotate away from agy-conv-1 so agy loads the updated mode=ACT system prompt, with handoff
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 2 execute work' });
  await waitReady(2);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].convArg, null, 'must NOT reuse stale READ conversation after switching to ACT');
  assert.notEqual(attempts[1].threadId, attempts[0].threadId);
  assert.match(attempts[1].agentProfileText, /mode=ACT/);
  assert.doesNotMatch(attempts[1].agentProfileText, /Read-only mode active/);
  assert.match(attempts[1].stdinText, /Context handoff/i);

  // Turn 3: Staying in ACT MUST reuse agy-conv-2 (no needless rotation)
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 3 continue ACT' });
  await waitReady(3);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2].convArg, attempts[1].threadId, 'must reuse warm ACT conversation when mode unchanged');

  // Toggle ACT -> READ -> ACT with no intervening turn: MUST keep agy-conv-2
  await reqJson(base, 'PATCH', `/api/leads/${leadId}`, { mode: 'READ' });
  await reqJson(base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' });
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 4 still ACT' });
  await waitReady(4);
  assert.equal(attempts.length, 4);
  assert.equal(attempts[3].convArg, attempts[1].threadId, 'toggling READ->ACT without sending must preserve ACT session');

  // Switch ACT -> READ and send Turn 5: MUST rotate so Ask mode never replays stale mode=ACT prompt
  await reqJson(base, 'PATCH', `/api/leads/${leadId}`, { mode: 'READ' });
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 5 read-only again' });
  await waitReady(5);
  assert.equal(attempts.length, 5);
  assert.equal(attempts[4].convArg, null, 'must NOT reuse ACT conversation after switching to READ');
  assert.match(attempts[4].agentProfileText, /mode=READ/);
});

test('Legacy Antigravity session without saved mode rotates automatically when history opened in READ and lead is now ACT', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-legacy-'));
  const stateDir = path.join(tmpRoot, 'state');
  const workspaceDir = path.join(tmpRoot, 'work');
  const agyProfile = path.join(tmpRoot, 'antigravity-profile');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(agyProfile, { recursive: true });

  const makeSrv = (attemptsSink, prefix = 'agy-conv') => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, cores: 8, load1m: 1 }),
    execMode: 'live-cli',
    spawnImpl: fakeAgyCli(attemptsSink, prefix),
    detectCliOnPath: (bin) => ({ bin, installed: VENDORS.includes(bin) || bin === 'agy' }),
  });

  const attempts1 = [];
  let srv = makeSrv(attempts1);
  t.after(async () => {
    try { await srv?.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  let { url: base } = await srv.listen();

  for (const vendor of VENDORS) {
    const enabled = vendor === 'antigravity';
    await reqJson(base, 'POST', '/api/telogins', {
      action: 'update',
      id: `acc-${vendor}-local`,
      enabled,
      ...(enabled ? { profileDir: agyProfile } : {}),
    });
  }

  const created = await reqJson(base, 'POST', '/api/leads', {
    name: 'LegacyAgy',
    workspace: workspaceDir,
    provider: 'antigravity',
    mode: 'READ',
    fleetMode: 'off',
  });
  assert.equal(created.status, 201);
  const leadId = created.data.lead.id;

  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Initial READ message' });
  await eventually(
    async () => (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => attempts1.length >= 1 && l && l.status === 'ready',
  );
  const oldConv = attempts1[0].threadId;

  // Close server and simulate a pre-upgrade state.json where lead.mode is ACT but cliSession lacks .mode/.modeInvalidated
  await srv.close();
  srv = null;
  const statePath = fs.readdirSync(stateDir).map((f) => path.join(stateDir, f)).find((p) => p.endsWith('.json') && /"leads"/.test(fs.readFileSync(p, 'utf8')));
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const targetLead = persisted.leads.find((l) => l.id === leadId);
  assert.ok(targetLead?.cliSession?.threadId === oldConv);
  targetLead.mode = 'ACT';
  delete targetLead.cliSession.mode;
  delete targetLead.cliSession.modeInvalidated;
  fs.writeFileSync(statePath, JSON.stringify(persisted, null, 2));

  // Reopen server and send an ACT turn: must detect legacy READ-opened history and rotate away from oldConv
  const attempts2 = [];
  srv = makeSrv(attempts2);
  ({ url: base } = await srv.listen());
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Follow-up ACT work after upgrade' });
  await eventually(
    async () => (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => attempts2.length >= 1 && l && l.status === 'ready',
  );
  assert.equal(attempts2[0].convArg, null, 'legacy READ-opened conversation must rotate on ACT turn');
  assert.match(attempts2[0].agentProfileText, /mode=ACT/);
});

test('B1: closing and resuming an Antigravity lead after switching READ -> ACT rotates away from the stale READ conversation', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-b1-'));
  const stateDir = path.join(tmpRoot, 'state');
  const workspaceDir = path.join(tmpRoot, 'work');
  const agyProfile = path.join(tmpRoot, 'antigravity-profile');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(agyProfile, { recursive: true });

  const attempts = [];
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, cores: 8, load1m: 1 }),
    execMode: 'live-cli',
    spawnImpl: fakeAgyCli(attempts),
    detectCliOnPath: (bin) => ({ bin, installed: VENDORS.includes(bin) || bin === 'agy' }),
  });
  t.after(async () => {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const { url: base } = await srv.listen();

  for (const vendor of VENDORS) {
    const enabled = vendor === 'antigravity';
    await reqJson(base, 'POST', '/api/telogins', {
      action: 'update', id: `acc-${vendor}-local`, enabled, ...(enabled ? { profileDir: agyProfile } : {}),
    });
  }

  const created = await reqJson(base, 'POST', '/api/leads', {
    name: 'ArchiveResumeAgy', workspace: workspaceDir, provider: 'antigravity', mode: 'READ', fleetMode: 'off',
  });
  assert.equal(created.status, 201);
  const leadId = created.data.lead.id;

  const waitReady = (n) => eventually(
    async () => (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => attempts.length >= n && l && l.status === 'ready',
  );

  // Turn 1 in READ mode -> agy-conv-1
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Initial READ check' });
  await waitReady(1);
  assert.equal(attempts[0].threadId, 'agy-conv-1');

  // Switch to ACT, close lead, then resume via /api/archived-leads/:id/resume
  assert.equal((await reqJson(base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' })).status, 200);
  const closed = await reqJson(base, 'DELETE', `/api/leads/${leadId}`);
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  const resumed = await reqJson(base, 'POST', `/api/archived-leads/${leadId}/resume`, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.data));

  // Turn 2 after resume MUST NOT reuse agy-conv-1 and MUST load mode=ACT with handoff
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Work after archive resume' });
  await waitReady(2);
  assert.equal(attempts[1].convArg, null, 'resumed ACT lead must NOT reuse archived READ conversation');
  assert.notEqual(attempts[1].threadId, 'agy-conv-1');
  assert.match(attempts[1].agentProfileText, /mode=ACT/);
  assert.match(attempts[1].stdinText, /Context handoff/i);
});

test('B2: toggling ACT -> READ -> ACT on a legacy READ-opened session without cliSession.mode still rotates on next ACT turn', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-b2-'));
  const stateDir = path.join(tmpRoot, 'state');
  const workspaceDir = path.join(tmpRoot, 'work');
  const agyProfile = path.join(tmpRoot, 'antigravity-profile');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(agyProfile, { recursive: true });

  const makeSrv = (attemptsSink, prefix = 'agy-conv') => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, cores: 8, load1m: 1 }),
    execMode: 'live-cli',
    spawnImpl: fakeAgyCli(attemptsSink, prefix),
    detectCliOnPath: (bin) => ({ bin, installed: VENDORS.includes(bin) || bin === 'agy' }),
  });

  const attempts1 = [];
  let srv = makeSrv(attempts1);
  t.after(async () => {
    try { await srv?.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  let { url: base } = await srv.listen();

  for (const vendor of VENDORS) {
    const enabled = vendor === 'antigravity';
    await reqJson(base, 'POST', '/api/telogins', {
      action: 'update', id: `acc-${vendor}-local`, enabled, ...(enabled ? { profileDir: agyProfile } : {}),
    });
  }

  const created = await reqJson(base, 'POST', '/api/leads', {
    name: 'LegacyToggleAgy', workspace: workspaceDir, provider: 'antigravity', mode: 'READ', fleetMode: 'off',
  });
  const leadId = created.data.lead.id;
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Legacy READ opener' });
  await eventually(
    async () => (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => attempts1.length >= 1 && l && l.status === 'ready',
  );
  const oldConv = attempts1[0].threadId;

  await srv.close();
  srv = null;
  const statePath = fs.readdirSync(stateDir).map((f) => path.join(stateDir, f)).find((p) => p.endsWith('.json') && /"leads"/.test(fs.readFileSync(p, 'utf8')));
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const targetLead = persisted.leads.find((l) => l.id === leadId);
  targetLead.mode = 'ACT';
  delete targetLead.cliSession.mode;
  delete targetLead.cliSession.modeInvalidated;
  fs.writeFileSync(statePath, JSON.stringify(persisted, null, 2));

  const attempts2 = [];
  srv = makeSrv(attempts2, 'agy-conv-r2');
  ({ url: base } = await srv.listen());
  // Toggle ACT -> READ -> ACT before sending
  await reqJson(base, 'PATCH', `/api/leads/${leadId}`, { mode: 'READ' });
  await reqJson(base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' });
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Work after toggle' });
  await eventually(
    async () => (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => attempts2.length >= 1 && l && l.status === 'ready',
  );
  assert.equal(attempts2[0].convArg, null, 'toggling ACT->READ->ACT on unknown-mode legacy session must still rotate');
  assert.notEqual(attempts2[0].threadId, oldConv);
  assert.match(attempts2[0].agentProfileText, /mode=ACT/);
});

test('N1 & N3: /compact after mode switch resets cleanly without sending literal /compact, and explicit per-message mode respects saved session mode', async (t) => {
  // N3 unit check: savedMode takes precedence over modeInvalidated when explicit turn mode matches savedMode
  assert.equal(
    tesoloRuntime.shouldRotateAntigravitySessionForMode({
      provider: 'antigravity',
      saved: { threadId: 't1', mode: 'READ', modeInvalidated: true },
      mode: 'READ',
    }),
    false,
  );
  // B1 unit check: native-session resume divider does not mask earlier READ opener
  assert.equal(
    tesoloRuntime.shouldRotateAntigravitySessionForMode({
      provider: 'antigravity',
      saved: { threadId: 't1' },
      mode: 'ACT',
      leadMessages: [
        { role: 'user', mode: 'READ', text: 'opened in read' },
        { role: 'assistant', text: 'done' },
        { role: 'system', kind: 'handoff', text: 'Resumed "Lead" -> Antigravity · native session' },
      ],
    }),
    true,
  );

  // N1 end-to-end check: /compact right after switching READ -> ACT does not spawn agy with literal "/compact"
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-n1-'));
  const stateDir = path.join(tmpRoot, 'state');
  const workspaceDir = path.join(tmpRoot, 'work');
  const agyProfile = path.join(tmpRoot, 'antigravity-profile');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(agyProfile, { recursive: true });

  const attempts = [];
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, cores: 8, load1m: 1 }),
    execMode: 'live-cli',
    spawnImpl: fakeAgyCli(attempts),
    detectCliOnPath: (bin) => ({ bin, installed: VENDORS.includes(bin) || bin === 'agy' }),
  });
  t.after(async () => {
    await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const { url: base } = await srv.listen();

  for (const vendor of VENDORS) {
    const enabled = vendor === 'antigravity';
    await reqJson(base, 'POST', '/api/telogins', {
      action: 'update', id: `acc-${vendor}-local`, enabled, ...(enabled ? { profileDir: agyProfile } : {}),
    });
  }
  const created = await reqJson(base, 'POST', '/api/leads', {
    name: 'CompactAgy', workspace: workspaceDir, provider: 'antigravity', mode: 'READ', fleetMode: 'off',
  });
  const leadId = created.data.lead.id;
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: 'Initial READ' });
  await eventually(
    async () => (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => attempts.length >= 1 && l && l.status === 'ready',
  );
  await reqJson(base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' });
  await reqJson(base, 'POST', `/api/leads/${leadId}/message`, { text: '/compact' });
  const afterCompact = await eventually(
    async () => (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => l && l.status === 'ready' && (l.messages || []).some((m) => m.role === 'assistant' && /Mode changed to ACT/i.test(String(m.text || ''))),
  );
  assert.ok(afterCompact);
  assert.equal(attempts.length, 1, '/compact after mode switch must not spawn a literal "/compact" model turn');
});

test('C1: Connect Antigravity leads rotate on READ <-> ACT mode switch (with and without seat telemetry) and preserve missed turns across switch', async (t) => {
  const GiB = 1024 ** 3;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-c1-')));
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'c1-token\n', { mode: 0o600 });

  const seatPair = 'pair-' + 'c'.repeat(32);
  const noSeatPair = 'pair-' + 'd'.repeat(32);
  let seq = 0;
  let failNextOnce = false;
  const submitted = [];

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/device/call') {
        const body = raw ? JSON.parse(raw) : {};
        if (body.op === 'status') {
          res.end(JSON.stringify({
            ok: true,
            value: {
              computers: [
                { pairId: seatPair, computerId: 'dev-seat', name: 'Peer-Seat', state: 'connected', folder: '/work/proj', platform: 'linux', allowWorkers: true, workAllowed: true, clis: ['agy'] },
                { pairId: noSeatPair, computerId: 'dev-noseat', name: 'Peer-NoSeat', state: 'connected', folder: '/work/proj', platform: 'linux', allowWorkers: true, workAllowed: true, clis: ['agy'] },
              ],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          const withSeat = body.pairId === seatPair;
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'linux',
              arch: 'x64',
              cliCapabilities: { gemini: true },
              reverseMcpCapabilities: { gemini: true },
              ...(withSeat ? { providerSeats: { gemini: 'seat-1' } } : {}),
              resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 16 * GiB, availMemBytes: 12 * GiB, freeDiskBytes: 100 * GiB },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const contracts = new Map();
  const directTransport = {
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        const contract = structuredClone(args.contract || {});
        const requestedTid = contract.session?.threadId || null;
        submitted.push({ pairId, requestedTid, contract });
        const cid = `fc_c1_${submitted.length}`;
        if (failNextOnce) {
          failNextOnce = false;
          const failRec = { contractId: cid, status: 'failed', revision: 1, failure: { code: 'PEER_TRANSIENT', message: 'transient peer drop' } };
          contracts.set(cid, failRec);
          return failRec;
        }
        const tid = requestedTid || `remote-conv-${++seq}`;
        const okRec = {
          contractId: cid,
          status: 'completed',
          revision: 1,
          sessionId: tid,
          execution: { sessionId: tid, ...(pairId === seatPair ? { seatKey: 'seat-1' } : {}) },
          reportedOutcome: { items: [{ text: `REMOTE_OK_${tid}` }] },
        };
        contracts.set(cid, okRec);
        return okRec;
      }
      if (method === 'inspect') {
        return contracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 };
      }
      return { ok: true };
    },
    async close() {},
  };

  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    readResources: () => ({ availableBytes: 8 * GiB, totalBytes: 16 * GiB, cores: 8, load1m: 1, cpuBusyPercent: 5 }),
    directConnectWorkTransport: directTransport,
    connectConfig: {
      workspaceId: 'ws-c1',
      workspaceIds: ['ws-c1'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
  });
  t.after(async () => {
    await srv.close();
    broker.closeAllConnections?.(); await new Promise((resolve) => broker.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { url: base } = await srv.listen();

  await fetch(`${base}/api/computers/resources?refresh=1`);
  const wsRes = await reqJson(base, 'POST', '/api/workspaces', {
    action: 'upsert',
    id: 'ws-c1',
    name: 'Connect C1 Workspace',
    path: dir,
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: seatPair, allowWorkers: true },
      { computerId: noSeatPair, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: dir },
      { computerId: seatPair, path: '/work/proj' },
      { computerId: noSeatPair, path: '/work/proj' },
    ],
  });
  assert.equal(wsRes.status, 200, JSON.stringify(wsRes.data));


  const waitLeadReady = (id, minSubs) => eventually(
    async () => {
      const st = await reqJson(base, 'GET', '/api/state');
      return { lead: st.data.leads.find((l) => l.id === id), count: submitted.length };
    },
    ({ lead, count }) => count >= minSubs && lead && lead.status === 'ready',
  );

  // Case A: Peer WITH seat telemetry: READ -> missed failed turn -> switch ACT -> next turn rotates AND carries missed turn
  const c1 = await reqJson(base, 'POST', '/api/leads', {
    name: 'ConnectSeatAgy', workspaceId: 'ws-c1', computerId: seatPair, workspace: '/work/proj', provider: 'antigravity', mode: 'READ', fleetMode: 'off',
  });
  assert.equal(c1.status, 201, JSON.stringify(c1.data));
  const idSeat = c1.data.lead.id;

  await reqJson(base, 'POST', `/api/leads/${idSeat}/message`, { text: 'Seat Turn 1 READ' });
  await waitLeadReady(idSeat, 1);
  assert.equal(submitted[0].requestedTid, null);

  failNextOnce = true;
  await reqJson(base, 'POST', `/api/leads/${idSeat}/message`, { text: 'MISSED_TURN_TOKEN_XYZ' });
  await waitLeadReady(idSeat, 2);
  assert.equal(submitted[1].requestedTid, 'remote-conv-1');

  await reqJson(base, 'PATCH', `/api/leads/${idSeat}`, { mode: 'ACT' });
  await reqJson(base, 'POST', `/api/leads/${idSeat}/message`, { text: 'Seat Turn 3 ACT' });
  await waitLeadReady(idSeat, 3);
  assert.equal(submitted[2].requestedTid, null, 'Connect peer with seat must rotate away from READ conversation on switch to ACT');
  assert.match(String(submitted[2].contract.objective || ''), /MISSED_TURN_TOKEN_XYZ/, 'Rotated Connect ACT turn must preserve missed turn in handoff');

  // Staying in ACT must reuse the new ACT remote conversation
  await reqJson(base, 'POST', `/api/leads/${idSeat}/message`, { text: 'Seat Turn 4 ACT' });
  await waitLeadReady(idSeat, 4);
  assert.equal(submitted[3].requestedTid, 'remote-conv-2');

  // Case B: Peer WITHOUT seat telemetry: ACT -> switch READ -> rotates cleanly
  const c2 = await reqJson(base, 'POST', '/api/leads', {
    name: 'ConnectNoSeatAgy', workspaceId: 'ws-c1', computerId: noSeatPair, workspace: '/work/proj', provider: 'antigravity', mode: 'ACT', fleetMode: 'off',
  });
  assert.equal(c2.status, 201, JSON.stringify(c2.data));
  const idNoSeat = c2.data.lead.id;
  await reqJson(base, 'POST', `/api/leads/${idNoSeat}/message`, { text: 'NoSeat Turn 1 ACT' });
  await waitLeadReady(idNoSeat, 5);
  assert.equal(submitted[4].requestedTid, null);

  await reqJson(base, 'PATCH', `/api/leads/${idNoSeat}`, { mode: 'READ' });
  await reqJson(base, 'POST', `/api/leads/${idNoSeat}/message`, { text: 'NoSeat Turn 2 READ' });
  await waitLeadReady(idNoSeat, 6);
  assert.equal(submitted[5].requestedTid, null, 'Connect peer without seat must rotate away from ACT conversation on switch to READ');
  assert.match(String(submitted[5].contract.objective || ''), /NoSeat Turn 1 ACT/);
});
