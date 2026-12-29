// Regression suite for Antigravity mode-switch session rotation and TESolo runtime mode deltas.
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
const GiB = 1024 ** 3;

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
    assert.equal(path.basename(bin).replace(/\.(exe|cmd)$/i, ''), 'agy', `expected agy binary, got ${bin}`);
    const convArg = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null;
    const agentName = args.includes('--agent') ? args[args.indexOf('--agent') + 1] : null;
    const profilePath = agentName && env?.HOME ? path.join(env.HOME, '.gemini', 'config', 'agents', `${agentName}.md`) : '';
    const agentProfileText = profilePath && fs.existsSync(profilePath) ? fs.readFileSync(profilePath, 'utf8') : '';
    const threadId = convArg || `${prefix}-${++seq}`;
    const record = { args: [...args], convArg, agentName, agentProfileText, threadId, stdinText: '' };
    attempts.push(record);

    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
    proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; queueMicrotask(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); }); } };
    proc.stdin.on('data', (chunk) => {
      record.stdinText += chunk.toString('utf8');
      if (!record.stdinText.includes('\n') || record.responded) return;
      record.responded = true;
      queueMicrotask(() => {
        proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: threadId, init: { cwd: process.cwd(), tools: [] } })}\n`);
        proc.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: threadId, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: `Reply on ${threadId}\n` } })}\n`);
        proc.stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: threadId, status: 'SUCCESS', response: `Reply on ${threadId}`, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } } })}\n`);
        proc.exitCode = 0; proc.stdout.end(); proc.emit('exit', 0, null); proc.emit('close', 0, null);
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

async function setupAgyHub(t, tag) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `teharness-agy-${tag}-`));
  const stateDir = path.join(tmpRoot, 'state');
  const workspaceDir = path.join(tmpRoot, 'work');
  const agyProfile = path.join(tmpRoot, 'antigravity-profile');
  for (const d of [stateDir, workspaceDir, agyProfile]) fs.mkdirSync(d, { recursive: true });

  const makeSrv = (sink, prefix = 'agy-conv') => createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir, localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli',
    readResources: () => ({ availableBytes: 8 * GiB, totalBytes: 16 * GiB, cores: 8, load1m: 1 }),
    spawnImpl: fakeAgyCli(sink, prefix),
    detectCliOnPath: (bin) => ({ bin, installed: VENDORS.includes(bin) || bin === 'agy' }),
  });

  let attempts = [];
  let srv = makeSrv(attempts);
  t.after(async () => { try { await srv?.close(); } catch {} fs.rmSync(tmpRoot, { recursive: true, force: true }); });
  let { url: base } = await srv.listen();

  for (const vendor of VENDORS) {
    const enabled = vendor === 'antigravity';
    const saved = await reqJson(base, 'POST', '/api/telogins', { action: 'update', id: `acc-${vendor}-local`, enabled, ...(enabled ? { profileDir: agyProfile } : {}) });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
  }

  return {
    get base() { return base; },
    get attempts() { return attempts; },
    async createLead(name, mode = 'READ') {
      const created = await reqJson(base, 'POST', '/api/leads', { name, workspace: workspaceDir, provider: 'antigravity', mode, fleetMode: 'off' });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      return created.data.lead.id;
    },
    waitReady(leadId, minAttempts) {
      return eventually(
        async () => ({ lead: (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId), count: attempts.length }),
        ({ lead, count }) => count >= minAttempts && lead && lead.status === 'ready',
      );
    },
    async restartWithLegacyStrip(leadId, expectedConv, prefix = 'agy-conv') {
      await srv.close(); srv = null;
      const statePath = fs.readdirSync(stateDir).map((f) => path.join(stateDir, f)).find((p) => p.endsWith('.json') && /"leads"/.test(fs.readFileSync(p, 'utf8')));
      const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const targetLead = persisted.leads.find((l) => l.id === leadId);
      assert.equal(targetLead?.cliSession?.threadId, expectedConv);
      targetLead.mode = 'ACT';
      delete targetLead.cliSession.mode;
      delete targetLead.cliSession.modeInvalidated;
      fs.writeFileSync(statePath, JSON.stringify(persisted, null, 2));
      attempts = []; srv = makeSrv(attempts, prefix); ({ url: base } = await srv.listen());
    },
  };
}

test('shouldRotateAntigravitySessionForMode handles mode changes, legacy sessions, and non-agy providers', () => {
  const fn = tesoloRuntime.shouldRotateAntigravitySessionForMode;
  assert.equal(typeof fn, 'function');
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1', mode: 'READ' }, mode: 'ACT' }), true);
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1', mode: 'ACT' }, mode: 'READ' }), true);
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1', mode: 'ACT' }, mode: 'ACT' }), false);
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1', modeInvalidated: true }, mode: 'ACT' }), true);
  assert.equal(fn({ provider: 'claude', saved: { threadId: 't1', mode: 'READ' }, mode: 'ACT' }), false);
  assert.equal(fn({ provider: 'antigravity', saved: { threadId: 't1' }, mode: 'ACT', recovery: true }), false);
  assert.equal(fn({
    provider: 'antigravity', saved: { threadId: 'legacy-1' }, mode: 'ACT',
    leadMessages: [
      { role: 'user', mode: 'ACT', text: 'earlier claude turn' },
      { role: 'system', kind: 'handoff', text: 'Switched lead -> Antigravity' },
      { role: 'user', mode: 'READ', text: 'read question that created agy conv' },
      { role: 'assistant', text: 'read reply' },
      { role: 'user', mode: 'ACT', text: 'now work' },
    ],
  }), true);
  assert.equal(fn({
    provider: 'antigravity', saved: { threadId: 'legacy-2' }, mode: 'ACT',
    leadMessages: [
      { role: 'system', kind: 'handoff', text: 'Switched lead -> Antigravity' },
      { role: 'user', mode: 'ACT', text: 'started in act' },
      { role: 'assistant', text: 'ok' },
    ],
  }), false);
});

test('buildUnifiedTesoloContext emits [Updated Runtime Mode] delta when mode changes between turns', () => {
  const baseOpts = { tracker: tesoloRuntime.createTesoloContextTracker(), leadId: 'lead-mode-delta', threadId: 'main', cwd: process.cwd(), provider: 'antigravity', apiOnly: true };
  const t1 = tesoloRuntime.buildUnifiedTesoloContext({ ...baseOpts, mode: 'READ', userPrompt: 'inspect status', isFirstTurn: true });
  assert.match(t1.systemPrompt, /mode=READ/);
  const t2 = tesoloRuntime.buildUnifiedTesoloContext({ ...baseOpts, mode: 'ACT', userPrompt: 'apply the fix', isFirstTurn: false });
  assert.match(t2.deltaContext, /\[Updated Runtime Mode\]/);
  assert.match(t2.deltaContext, /ACT \(Work\) mode/);
  assert.match(t2.prompt, /\[Updated Runtime Mode\]/);
  const t3 = tesoloRuntime.buildUnifiedTesoloContext({ ...baseOpts, mode: 'ACT', userPrompt: 'next step', isFirstTurn: false });
  assert.doesNotMatch(t3.deltaContext, /\[Updated Runtime Mode\]/);
});

test('Antigravity lead rotates away from stale READ conversation when switched to ACT (and back), preserving warm thread when unchanged', async (t) => {
  const hub = await setupAgyHub(t, 'mode');
  const leadId = await hub.createLead('AgyModeTest', 'READ');

  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 1 read inspection' });
  await hub.waitReady(leadId, 1);
  assert.equal(hub.attempts[0].convArg, null);
  assert.match(hub.attempts[0].agentProfileText, /mode=READ/);
  assert.match(hub.attempts[0].agentProfileText, /Read-only mode active/);

  assert.equal((await reqJson(hub.base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' })).status, 200);
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 2 execute work' });
  await hub.waitReady(leadId, 2);
  assert.equal(hub.attempts[1].convArg, null, 'must NOT reuse stale READ conversation after switching to ACT');
  assert.notEqual(hub.attempts[1].threadId, hub.attempts[0].threadId);
  assert.match(hub.attempts[1].agentProfileText, /mode=ACT/);
  assert.doesNotMatch(hub.attempts[1].agentProfileText, /Read-only mode active/);
  assert.match(hub.attempts[1].stdinText, /Context handoff/i);

  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 3 continue ACT' });
  await hub.waitReady(leadId, 3);
  assert.equal(hub.attempts[2].convArg, hub.attempts[1].threadId, 'must reuse warm ACT conversation when mode unchanged');

  await reqJson(hub.base, 'PATCH', `/api/leads/${leadId}`, { mode: 'READ' });
  await reqJson(hub.base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' });
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 4 still ACT' });
  await hub.waitReady(leadId, 4);
  assert.equal(hub.attempts[3].convArg, hub.attempts[1].threadId, 'toggling READ->ACT without sending must preserve ACT session');

  await reqJson(hub.base, 'PATCH', `/api/leads/${leadId}`, { mode: 'READ' });
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Turn 5 read-only again' });
  await hub.waitReady(leadId, 5);
  assert.equal(hub.attempts[4].convArg, null, 'must NOT reuse ACT conversation after switching to READ');
  assert.match(hub.attempts[4].agentProfileText, /mode=READ/);
});

test('Legacy Antigravity session without saved mode rotates automatically when history opened in READ and lead is now ACT', async (t) => {
  const hub = await setupAgyHub(t, 'legacy');
  const leadId = await hub.createLead('LegacyAgy', 'READ');
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Initial READ message' });
  await hub.waitReady(leadId, 1);

  await hub.restartWithLegacyStrip(leadId, hub.attempts[0].threadId);
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Follow-up ACT work after upgrade' });
  await hub.waitReady(leadId, 1);
  assert.equal(hub.attempts[0].convArg, null, 'legacy READ-opened conversation must rotate on ACT turn');
  assert.match(hub.attempts[0].agentProfileText, /mode=ACT/);
});

test('B1: closing and resuming an Antigravity lead after switching READ -> ACT rotates away from the stale READ conversation', async (t) => {
  const hub = await setupAgyHub(t, 'b1');
  const leadId = await hub.createLead('ArchiveAgy', 'READ');
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Initial READ check' });
  await hub.waitReady(leadId, 1);
  assert.equal(hub.attempts[0].threadId, 'agy-conv-1');

  assert.equal((await reqJson(hub.base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' })).status, 200);
  assert.equal((await reqJson(hub.base, 'DELETE', `/api/leads/${leadId}`)).status, 200);
  assert.equal((await reqJson(hub.base, 'POST', `/api/archived-leads/${leadId}/resume`, {})).status, 200);

  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Work after archive resume' });
  await hub.waitReady(leadId, 2);
  assert.equal(hub.attempts[1].convArg, null, 'resumed ACT lead must NOT reuse archived READ conversation');
  assert.notEqual(hub.attempts[1].threadId, 'agy-conv-1');
  assert.match(hub.attempts[1].agentProfileText, /mode=ACT/);
  assert.match(hub.attempts[1].stdinText, /Context handoff/i);
});

test('B2: toggling ACT -> READ -> ACT on a legacy READ-opened session without cliSession.mode still rotates on next ACT turn', async (t) => {
  const hub = await setupAgyHub(t, 'b2');
  const leadId = await hub.createLead('LegacyToggleAgy', 'READ');
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Legacy READ opener' });
  await hub.waitReady(leadId, 1);
  const oldConv = hub.attempts[0].threadId;

  await hub.restartWithLegacyStrip(leadId, oldConv, 'agy-conv-r2');
  await reqJson(hub.base, 'PATCH', `/api/leads/${leadId}`, { mode: 'READ' });
  await reqJson(hub.base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' });
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Work after toggle' });
  await hub.waitReady(leadId, 1);
  assert.equal(hub.attempts[0].convArg, null, 'toggling ACT->READ->ACT on unknown-mode legacy session must still rotate');
  assert.notEqual(hub.attempts[0].threadId, oldConv);
  assert.match(hub.attempts[0].agentProfileText, /mode=ACT/);
});

test('N1 & N3: /compact after mode switch resets cleanly without sending literal /compact, and explicit per-message mode respects saved session mode', async (t) => {
  assert.equal(tesoloRuntime.shouldRotateAntigravitySessionForMode({
    provider: 'antigravity', saved: { threadId: 't1', mode: 'READ', modeInvalidated: true }, mode: 'READ',
  }), false);
  assert.equal(tesoloRuntime.shouldRotateAntigravitySessionForMode({
    provider: 'antigravity', saved: { threadId: 't1' }, mode: 'ACT',
    leadMessages: [
      { role: 'user', mode: 'READ', text: 'opened in read' },
      { role: 'assistant', text: 'done' },
      { role: 'system', kind: 'handoff', text: 'Resumed "Lead" -> Antigravity · native session' },
    ],
  }), true);

  const hub = await setupAgyHub(t, 'n1');
  const leadId = await hub.createLead('CompactAgy', 'READ');
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: 'Initial READ' });
  await hub.waitReady(leadId, 1);
  await reqJson(hub.base, 'PATCH', `/api/leads/${leadId}`, { mode: 'ACT' });
  await reqJson(hub.base, 'POST', `/api/leads/${leadId}/message`, { text: '/compact' });
  const afterCompact = await eventually(
    async () => (await reqJson(hub.base, 'GET', '/api/state')).data.leads.find((l) => l.id === leadId),
    (l) => l && l.status === 'ready' && (l.messages || []).some((m) => m.role === 'assistant' && /Mode changed to ACT/i.test(String(m.text || ''))),
  );
  assert.ok(afterCompact);
  assert.equal(hub.attempts.length, 1, '/compact after mode switch must not spawn a literal "/compact" model turn');
});

test('C1: Connect Antigravity leads rotate on READ <-> ACT mode switch (with and without seat telemetry) and preserve missed turns across switch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-agy-c1-'));
  const tokenFile = path.join(dir, 'broker.token');
  fs.writeFileSync(tokenFile, 'test-broker-token\n');
  const seatPair = 'pair-' + 'c'.repeat(32);
  const noSeatPair = 'pair-' + 'd'.repeat(32);
  let seq = 0; let failNextOnce = false; const submitted = [];

  const broker = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({ ok: true, value: { computers: [
          { pairId: seatPair, computerId: 'dev-seat', name: 'Peer-Seat', state: 'connected', folder: '/work/proj', platform: 'linux', allowWorkers: true, workAllowed: true, clis: ['agy'] },
          { pairId: noSeatPair, computerId: 'dev-noseat', name: 'Peer-NoSeat', state: 'connected', folder: '/work/proj', platform: 'linux', allowWorkers: true, workAllowed: true, clis: ['agy'] },
        ] } })); return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({ ok: true, value: {
          platform: 'linux', arch: 'x64', cliCapabilities: { gemini: true }, reverseMcpCapabilities: { gemini: true },
          ...(body.pairId === seatPair ? { providerSeats: { gemini: 'seat-1' } } : {}),
          resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 16 * GiB, availMemBytes: 12 * GiB, freeDiskBytes: 100 * GiB },
        } })); return;
      }
      res.statusCode = 404; res.end('{}');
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
          contracts.set(cid, failRec); return failRec;
        }
        const tid = requestedTid || `remote-conv-${++seq}`;
        const okRec = { contractId: cid, status: 'completed', revision: 1, sessionId: tid, execution: { sessionId: tid, ...(pairId === seatPair ? { seatKey: 'seat-1' } : {}) }, reportedOutcome: { items: [{ text: `REMOTE_OK_${tid}` }] } };
        contracts.set(cid, okRec); return okRec;
      }
      return method === 'inspect' ? (contracts.get(args.contractId) || { contractId: args.contractId, status: 'completed', revision: 1 }) : { ok: true };
    },
    async close() {},
  };

  const srv = createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir: dir, tesiProfile: null, execMode: 'live-cli',
    probeVersionsOnStart: false, enableFleetHub: false, disableExternalPasskeyRelay: true, remoteKnowledgePolicy: 'notice',
    readResources: () => ({ availableBytes: 8 * GiB, totalBytes: 16 * GiB, cores: 8, load1m: 1, cpuBusyPercent: 5 }),
    directConnectWorkTransport: directTransport,
    connectConfig: { workspaceId: 'ws-c1', workspaceIds: ['ws-c1'], brokerUrl: `http://127.0.0.1:${broker.address().port}/`, tokenFile },
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'agy', healthy: true }),
  });
  t.after(async () => { await srv.close(); broker.closeAllConnections?.(); await new Promise((r) => broker.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });
  const { url: base } = await srv.listen();

  await fetch(`${base}/api/computers/resources?refresh=1`);
  assert.equal((await reqJson(base, 'POST', '/api/workspaces', {
    action: 'upsert', id: 'ws-c1', name: 'Connect C1 Workspace', path: dir, computerId: 'local',
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: seatPair, allowWorkers: true }, { computerId: noSeatPair, allowWorkers: true }],
    folders: [{ computerId: 'local', path: dir }, { computerId: seatPair, path: '/work/proj' }, { computerId: noSeatPair, path: '/work/proj' }],
  })).status, 200);

  const waitLeadReady = (id, minSubs) => eventually(
    async () => ({ lead: (await reqJson(base, 'GET', '/api/state')).data.leads.find((l) => l.id === id), count: submitted.length }),
    ({ lead, count }) => count >= minSubs && lead && lead.status === 'ready',
  );

  // Case A: Peer WITH seat telemetry: READ -> failed turn -> switch ACT -> rotates & carries missed turn
  const idSeat = (await reqJson(base, 'POST', '/api/leads', { name: 'ConnectSeatAgy', workspaceId: 'ws-c1', computerId: seatPair, workspace: '/work/proj', provider: 'antigravity', mode: 'READ', fleetMode: 'off' })).data.lead.id;
  await reqJson(base, 'POST', `/api/leads/${idSeat}/message`, { text: 'Seat Turn 1 READ' });
  await waitLeadReady(idSeat, 1); assert.equal(submitted[0].requestedTid, null);
  failNextOnce = true;
  await reqJson(base, 'POST', `/api/leads/${idSeat}/message`, { text: 'MISSED_TURN_TOKEN_XYZ' });
  await waitLeadReady(idSeat, 2); assert.equal(submitted[1].requestedTid, 'remote-conv-1');
  await reqJson(base, 'PATCH', `/api/leads/${idSeat}`, { mode: 'ACT' });
  await reqJson(base, 'POST', `/api/leads/${idSeat}/message`, { text: 'Seat Turn 3 ACT' });
  await waitLeadReady(idSeat, 3);
  assert.equal(submitted[2].requestedTid, null, 'Connect peer with seat must rotate away from READ conversation on switch to ACT');
  assert.match(String(submitted[2].contract.objective || ''), /MISSED_TURN_TOKEN_XYZ/);
  await reqJson(base, 'POST', `/api/leads/${idSeat}/message`, { text: 'Seat Turn 4 ACT' });
  await waitLeadReady(idSeat, 4); assert.equal(submitted[3].requestedTid, 'remote-conv-2');

  // Case B: Peer WITHOUT seat telemetry: ACT -> switch READ -> rotates cleanly
  const idNoSeat = (await reqJson(base, 'POST', '/api/leads', { name: 'ConnectNoSeatAgy', workspaceId: 'ws-c1', computerId: noSeatPair, workspace: '/work/proj', provider: 'antigravity', mode: 'ACT', fleetMode: 'off' })).data.lead.id;
  await reqJson(base, 'POST', `/api/leads/${idNoSeat}/message`, { text: 'NoSeat Turn 1 ACT' });
  await waitLeadReady(idNoSeat, 5); assert.equal(submitted[4].requestedTid, null);
  await reqJson(base, 'PATCH', `/api/leads/${idNoSeat}`, { mode: 'READ' });
  await reqJson(base, 'POST', `/api/leads/${idNoSeat}/message`, { text: 'NoSeat Turn 2 READ' });
  await waitLeadReady(idNoSeat, 6);
  assert.equal(submitted[5].requestedTid, null, 'Connect peer without seat must rotate away from ACT conversation on switch to READ');
  assert.match(String(submitted[5].contract.objective || ''), /NoSeat Turn 1 ACT/);
});
