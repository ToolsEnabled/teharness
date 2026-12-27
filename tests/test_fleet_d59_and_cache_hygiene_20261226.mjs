import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import * as fleetBridge from '../server/lib/fleet-hub-bridge.mjs';
const { createFleetHubBridge } = fleetBridge;
import { createLeadFleetWorkers, fleetRowState } from '../server/lib/lead-fleet-workers.mjs';
import { createTeOrchExternalAdapter } from '../server/lib/te-orch/external-adapter.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');
const { createModelApiTransport, inferSamDomain } = require('../server/vendor/fleet/runtime/src/lib/agent-engine/model-api-transport.js');
const { ModelSessionAdapter } = require('../server/vendor/fleet/runtime/src/lib/agent-engine/local-node-adapter.js');

const mkTmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function makeFakeFleetBridge(t, cliScriptBody) {
  const base = mkTmp(t, 'th-d59-bridge-');
  const stateDir = path.join(base, 'state');
  const treeDir = path.join(stateDir, 'fleet', 'workers', 'openshell-tree', 'teaa');
  fs.mkdirSync(treeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'fleet-owner.json'), '{}', { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'fleet', 'host-mode.json'), '{"mode":"host"}', { mode: 0o600 });
  fs.writeFileSync(path.join(treeDir, 'hub.json'), JSON.stringify({ pid: process.pid, treeKey: 'teaa' }), { mode: 0o600 });
  const fakeCli = path.join(base, 'rt', 'bin', 'fleetV6.js');
  fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
  fs.writeFileSync(path.join(base, 'rt', 'package.json'), '{"version":"0.0.1"}');
  fs.writeFileSync(fakeCli, cliScriptBody);
  const bridge = createFleetHubBridge({
    stateDir,
    enabled: true,
    fleetCli: fakeCli,
    contractWatchIntervalMs: 500,
    onContractCompleted: () => {},
  });
  t.after(() => bridge.stop?.().catch(() => {}));
  return { base, stateDir, bridge };
}

test('D59 #1a: cancelContract inspects expectedRevision, retries stale revision conflict, and handles already-terminal idempotently', async (t) => {
  const logFile = path.join(os.tmpdir(), `th-d59-cancel-log-${process.pid}-${Date.now()}.jsonl`);
  t.after(() => fs.rmSync(logFile, { force: true }));
  const revFile = `${logFile}.rev`;
  fs.writeFileSync(revFile, '2');
  t.after(() => fs.rmSync(revFile, { force: true }));

  const { bridge } = makeFakeFleetBridge(t, `
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === 'hub' && a[1] === 'run') { setInterval(() => {}, 1000); return; }
if (a[0] === 'hub' && a[1] === 'status') {
  console.log(JSON.stringify({ ok: true, hub: { pid: process.pid, treeKey: 'teaa' }, workers: [], orchestratorCounts: { attached: 0, oneShotAttached: 0 } }));
  process.exit(0);
}
if (a[0] === 'call') {
  const toolIdx = a.indexOf('--timeout') >= 0 ? a.indexOf('--timeout') + 2 : a.length - 2;
  const tool = a[toolIdx];
  const rawArg = a[toolIdx + 1];
  const args = JSON.parse(rawArg === '-' ? (fs.readFileSync(0, 'utf8') || '{}') : (rawArg || '{}'));
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ tool, args }) + '\\n');
  const rev = Number(fs.readFileSync(${JSON.stringify(revFile)}, 'utf8'));
  if (tool === 'fleet.contract.inspect') {
    if (args.contractId === 'fc_already_done_00000000000000000001') {
      console.log(JSON.stringify({ ok: true, contract: { contractId: args.contractId, status: 'cancelled', revision: 5 } }));
      process.exit(0);
    }
    console.log(JSON.stringify({ ok: true, contract: { contractId: args.contractId, status: 'in_progress', revision: rev } }));
    process.exit(0);
  }
  if (tool === 'fleet.contract.cancel') {
    if (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 1) {
      console.error(JSON.stringify({ code: 'INVALID_INPUT', message: 'expectedRevision is required' }));
      process.exit(1);
    }
    if (args.expectedRevision === 2) {
      fs.writeFileSync(${JSON.stringify(revFile)}, '3');
      console.error(JSON.stringify({ code: 'FLEET_V5_STALE_REVISION', message: 'The contract changed before cancellation.' }));
      process.exit(1);
    }
    if (args.expectedRevision === 3) {
      console.log(JSON.stringify({ disposition: 'cancelled', contract: { contractId: args.contractId, status: 'cancelled', revision: 4 } }));
      process.exit(0);
    }
  }
}
process.exit(1);
`);

  const res = await bridge.cancelContract({ contractId: 'fc_11111111111111111111111111111111', reason: 'Operator stop' });
  assert.equal(res.ok, true, `cancel should succeed after stale revision retry: ${JSON.stringify(res)}`);
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const cancels = calls.filter((c) => c.tool === 'fleet.contract.cancel');
  assert.deepEqual(cancels.map((c) => c.args.expectedRevision), [2, 3]);

  const term = await bridge.cancelContract({ contractId: 'fc_already_done_00000000000000000001' });
  assert.equal(term.ok, true);
  assert.equal(term.alreadyTerminal, true);
});

test('D59 #1b: cancelContract surfaces real Fleet error text when cancellation is refused', async (t) => {
  const { bridge } = makeFakeFleetBridge(t, `
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === 'hub' && a[1] === 'run') { setInterval(() => {}, 1000); return; }
if (a[0] === 'hub' && a[1] === 'status') {
  console.log(JSON.stringify({ ok: true, hub: { pid: process.pid, treeKey: 'teaa' }, workers: [], orchestratorCounts: { attached: 0, oneShotAttached: 0 } }));
  process.exit(0);
}
if (a[0] === 'call') {
  const toolIdx = a.indexOf('--timeout') >= 0 ? a.indexOf('--timeout') + 2 : a.length - 2;
  const tool = a[toolIdx];
  const rawArg = a[toolIdx + 1];
  const args = JSON.parse(rawArg === '-' ? (fs.readFileSync(0, 'utf8') || '{}') : (rawArg || '{}'));
  if (tool === 'fleet.contract.inspect') {
    console.log(JSON.stringify({ ok: true, contract: { contractId: args.contractId, status: 'in_progress', revision: 7 } }));
    process.exit(0);
  }
  if (tool === 'fleet.contract.cancel') {
    console.error(JSON.stringify({ code: 'FLEET_V5_CANCEL_UNAVAILABLE', message: 'No safely cancellable native job state' }));
    process.exit(1);
  }
}
process.exit(1);
`);

  const res = await bridge.cancelContract({ contractId: 'fc_22222222222222222222222222222222' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'FLEET_V5_CANCEL_UNAVAILABLE');
  assert.match(String(res.message || ''), /No safely cancellable native job state/);
});

test('D59 #2: ExternalAdapter cancelPendingQuestions & supersedePending retire stale queued/recovering questions before startupResume', async (t) => {
  const dir = mkTmp(t, 'th-d59-sb-');
  const stateDir = path.join(dir, 'state');
  const productDir = path.join(dir, 'product');
  const leadId = 'lead-test01';
  fs.mkdirSync(path.join(productDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(productDir, 'src', 'chat.mjs'), "export const ACK_TEXT = { ACT: 'Got it.', READ: 'Got it.' };\n");

  const intakeDir = path.join(stateDir, 'te-orch-pools', leadId, 'adapter-state', leadId);
  fs.mkdirSync(intakeDir, { recursive: true });
  const intakeFile = path.join(intakeDir, 'intake.jsonl');
  const staleRows = [
    { id: 'in_old_codex_01', kind: 'question', state: 'queued', assignedLead: 'lead-21', text: 'Old paused goal task 1', recovery: { cycle: 34, due: 1, reason: 'aborted', reconcile: true }, seq: 10, at: '2026-12-26T09:20:00.000Z' },
    { id: 'in_old_codex_02', kind: 'question', state: 'running', assignedLead: 'lead-25', text: 'Old paused goal task 2', seq: 11, at: '2026-12-26T09:21:00.000Z' },
    { id: 'in_old_done_03', kind: 'question', state: 'answered', assignedLead: 'lead-11', text: 'Already finished', seq: 12, at: '2026-12-26T09:22:00.000Z' },
  ];
  fs.writeFileSync(intakeFile, staleRows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const seenStatesAtStartup = [];
  const cancelCalls = [];
  fs.writeFileSync(path.join(productDir, 'src', 'turn-adapter.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
export async function createAdapter(spec) {
  const file = path.join(spec.stateDir, ${JSON.stringify(leadId)}, 'intake.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
  const latest = new Map();
  for (const r of rows) if (r.kind === 'question') latest.set(r.id, r.state);
  fs.writeFileSync(path.join(spec.stateDir, 'seen-at-startup.json'), JSON.stringify(Object.fromEntries(latest)));
  return {
    async run(convId, prompt) {
      return { code: 0, text: 'New goal started cleanly', results: [{ status: 'ok', reply: 'New goal started cleanly' }] };
    },
    async chatCancel(convId, opts) {
      fs.writeFileSync(path.join(spec.stateDir, 'chat-cancel.json'), JSON.stringify({ convId, opts }));
      return { ok: true };
    },
  };
}
`);

  const host = createTeOrchExternalAdapter({ stateDir, adapterDir: productDir, startupResume: true });
  assert.equal(typeof host.cancelPendingQuestions, 'function', 'external-adapter must expose cancelPendingQuestions');

  // Calling runTurn with supersedePending: true MUST cancel stale questions BEFORE createAdapter/startupResume reads intake.jsonl.
  const out = await host.runTurn({
    lead: { id: leadId },
    prompt: '/goal Brand new target',
    mode: 'act',
    workspace: dir,
    supersedePending: true,
    supersedeReason: 'Superseded by newer /goal.',
    readAvailableModels: async () => [],
    executePoolLead: async () => ({ ok: true, status: 'ok', reply: 'ok' }),
  });
  assert.equal(out.ok, true);
  const seen = JSON.parse(fs.readFileSync(path.join(stateDir, 'te-orch-pools', leadId, 'adapter-state', 'seen-at-startup.json'), 'utf8'));
  assert.equal(seen.in_old_codex_01, 'cancelled', 'stale queued recovery question must be cancelled before startupResume');
  assert.equal(seen.in_old_codex_02, 'cancelled', 'stale running question must be cancelled before startupResume');
  assert.equal(seen.in_old_done_03, 'answered', 'already answered question stays answered');

  // When an adapter is already loaded, cancelPendingQuestions must also call adapter.chatCancel.
  const cRes = await host.cancelPendingQuestions(leadId, { reason: 'Goal paused by operator.' });
  assert.equal(cRes.ok, true);
  const cc = JSON.parse(fs.readFileSync(path.join(stateDir, 'te-orch-pools', leadId, 'adapter-state', 'chat-cancel.json'), 'utf8'));
  assert.equal(cc.convId, leadId);
  assert.equal(cc.opts.reason, 'Goal paused by operator.');
});

test('D59 #3: cancelled/held Fleet workers without an answer never display as done', async (t) => {
  // Direct unit checks on fleetRowState
  assert.equal(
    fleetRowState({
      lane: { state: 'closed', reason: 'closed by the lead' },
      nodeState: 'stopped',
      turnStatus: 'completed',
      itemStatus: 'held',
      hasReport: false,
      itemReason: 'The lead closed the lane before this task finished.',
    }).status,
    'stopped',
    'closed lane with held item and completed prior turn must be stopped, not done'
  );
  assert.equal(
    fleetRowState({
      lane: { state: 'idle', reason: null },
      nodeState: 'paused',
      turnStatus: 'completed',
      itemStatus: 'held',
      hasReport: false,
      itemReason: 'Worker put task on hold',
    }).status,
    'stopped',
    'idle lane with held unreported item must not be done'
  );
  assert.equal(
    fleetRowState({
      lane: { state: 'idle', reason: 'all tasks finished' },
      nodeState: 'paused',
      turnStatus: 'completed',
      itemStatus: 'done',
      hasReport: true,
    }).status,
    'done'
  );

  // End-to-end SQLite read test via createLeadFleetWorkers matching live tree.sqlite3 records
  const dir = mkTmp(t, 'th-d59-sqlite-');
  const folder = path.join(dir, 'workers', 'openshell-tree', 'teaa');
  fs.mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(path.join(folder, 'tree.sqlite3'));
  db.exec('CREATE TABLE records(key TEXT PRIMARY KEY, json TEXT, kind TEXT)');
  const put = db.prepare('INSERT INTO records VALUES(?,?,?)');
  const now = new Date().toISOString();
  const cCancelled = 'fc_00000000000000000000000000000101';
  const cHeldIdle = 'fc_00000000000000000000000000000102';
  const cDone = 'fc_00000000000000000000000000000103';

  put.run(JSON.stringify(['nodes', 'n1']), JSON.stringify({ nodeId: 'n1', displayName: 'Subagent 1', state: 'stopped', startedAt: now, updatedAt: now, lastTurn: { status: 'completed' } }), 'object');
  put.run(JSON.stringify(['fleetControl', 'lanes', cCancelled]), JSON.stringify({ nodeId: 'n1', state: 'closed', reason: 'closed by the lead', createdAt: now, createdBy: 'local-lead-aa11bb' }), 'object');
  put.run(JSON.stringify(['fleetControl', 'lanes', cCancelled, 'items', 0]), JSON.stringify({ n: 1, text: 'Cancelled task', status: 'held', reason: 'The lead closed the lane before this task finished.' }), 'object');

  put.run(JSON.stringify(['nodes', 'n2']), JSON.stringify({ nodeId: 'n2', displayName: 'Subagent 2', state: 'paused', startedAt: now, updatedAt: now, lastTurn: { status: 'completed' } }), 'object');
  put.run(JSON.stringify(['fleetControl', 'lanes', cHeldIdle]), JSON.stringify({ nodeId: 'n2', state: 'idle', reason: null, createdAt: now, createdBy: 'local-lead-aa11bb' }), 'object');
  put.run(JSON.stringify(['fleetControl', 'lanes', cHeldIdle, 'items', 0]), JSON.stringify({ n: 1, text: 'Held task', status: 'held', reason: 'Blocked on missing input' }), 'object');

  put.run(JSON.stringify(['nodes', 'n3']), JSON.stringify({ nodeId: 'n3', displayName: 'Subagent 3', state: 'paused', startedAt: now, updatedAt: now, lastTurn: { status: 'completed' } }), 'object');
  put.run(JSON.stringify(['fleetControl', 'lanes', cDone]), JSON.stringify({ nodeId: 'n3', state: 'idle', reason: 'all tasks finished', createdAt: now, createdBy: 'local-lead-aa11bb' }), 'object');
  put.run(JSON.stringify(['fleetControl', 'lanes', cDone, 'items', 0]), JSON.stringify({ n: 1, text: 'Completed task', status: 'done', report: 'Finished cleanly.' }), 'object');
  db.close();

  const workers = createLeadFleetWorkers({ stateRoot: dir, getLeads: () => [{ id: 'lead-aa11bb', messages: [] }] });
  workers.refresh();
  const rows = workers.rowsFor('lead-aa11bb');
  const byCid = Object.fromEntries(rows.map((r) => [r.contractId, r]));
  assert.equal(byCid[cCancelled].status, 'stopped', 'cancelled held contract with completed turnStatus must be stopped');
  assert.equal(byCid[cHeldIdle].status, 'stopped', 'held idle contract with no report must be stopped');
  assert.equal(byCid[cDone].status, 'done', 'genuinely completed contract stays done');
});

test('Fleet bridge watcher timer does not throw ReferenceError and contractStop notifies holds', async (t) => {
  const { contractStop } = fleetBridge;
  assert.equal(typeof contractStop, 'function');
  assert.equal(contractStop({ status: 'held', reportedOutcome: { items: [{ workerReport: 'Need clarification' }] } })?.status, 'is on hold');
  assert.equal(contractStop({ status: 'in_progress', asks: [{ id: 'ask_1', status: 'open', question: 'Which target?' }] })?.status, 'asks a question');

  const seen = [];
  const base = mkTmp(t, 'th-d59-watch-');
  const stateDir = path.join(base, 'state');
  const t5Tree = path.join(stateDir, 'fleet', 'workers', 'openshell-tree', 'teaa');
  fs.mkdirSync(t5Tree, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'fleet-owner.json'), '{}', { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'fleet', 'host-mode.json'), '{"mode":"host"}', { mode: 0o600 });
  fs.writeFileSync(path.join(t5Tree, 'hub.json'), JSON.stringify({ pid: process.pid, treeKey: 'teaa' }), { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'fleet', 'host-mode.json'), '{"mode":"host"}', { mode: 0o600 });
  fs.writeFileSync(path.join(t5Tree, 'hub.json'), JSON.stringify({ pid: process.pid, treeKey: 'teaa' }), { mode: 0o600 });
  const fakeCli = path.join(base, 'rt', 'bin', 'fleetV6.js');
  fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
  fs.writeFileSync(path.join(base, 'rt', 'package.json'), '{"version":"0.0.1"}');
  fs.writeFileSync(fakeCli, `
const a = process.argv.slice(2);
if (a[0] === 'hub' && a[1] === 'run') { setInterval(() => {}, 1000); return; }
if (a[0] === 'hub' && a[1] === 'status') {
  console.log(JSON.stringify({ ok: true, hub: { pid: process.pid, treeKey: 'teaa' }, workers: [], orchestratorCounts: { attached: 0, oneShotAttached: 0 } }));
  process.exit(0);
}
if (a[0] === 'call') {
  console.log(JSON.stringify({ ok: true, contract: { contractId: 'fc_33333333333333333333333333333333', status: 'completed', reportedOutcome: { items: [{ text: 'All done' }] } } }));
  process.exit(0);
}
process.exit(1);
`);
  const bridge = createFleetHubBridge({
    stateDir,
    enabled: true,
    fleetCli: fakeCli,
    contractWatchIntervalMs: 100,
    onContractCompleted: (ev) => { seen.push(ev); },
  });
  t.after(() => bridge.stop?.().catch(() => {}));
  bridge.watchLeadContract({ leadId: 'lead-1', contractId: 'fc_33333333333333333333333333333333', title: 'job' });
  // Wait for the interval timer to fire (must NOT throw ReferenceError on pollWatchedContracts!)
  const deadline = Date.now() + 2500;
  while (seen.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 80));
  assert.equal(seen.length, 1, 'interval watcher must invoke bridge.pollWatchedContracts without ReferenceError');
  assert.equal(seen[0].status, 'completed');
});

test('Fleet + LocalEngine hygiene: SAM domain, cache domain, reasoning_content multi-turn preservation, prewarm & offload', async (t) => {
  assert.equal(typeof inferSamDomain, 'function');
  assert.equal(inferSamDomain('Prove theorem foo in Lean 4 lemma bar.lean'), 'math');
  assert.equal(inferSamDomain('Fix TypeScript unit test and refactor src/app.ts'), 'coding');
  assert.equal(inferSamDomain('Backtest options iron condor delta hedging strategy'), 'trading');

  const recorded = [];
  let turnNum = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      recorded.push({ path: req.url, headers: { ...req.headers }, body });
      if (req.url === '/v1/cache/prewarm') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, prewarmed: true, cached_tokens: 1024 }));
        return;
      }
      if (req.url === '/v1/slots/offload') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, offloaded: true, slot_id: 2 }));
        return;
      }
      turnNum += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (turnNum === 1) {
        res.end(JSON.stringify({
          id: 'cmpl-1',
          choices: [{
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              reasoning_content: 'Step 1 internal proof reasoning that must be echoed back for SWA prefix cache.',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: body.tools[0].function.name, arguments: '{}' } }],
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }));
        return;
      }
      res.end(JSON.stringify({
        id: 'cmpl-2',
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'Finished proof.', reasoning_content: 'Done' },
        }],
        usage: { prompt_tokens: 140, completion_tokens: 10, total_tokens: 150 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();

  const transport = createModelApiTransport({
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'local-test-model-30b',
    priority: 'fleet',
    samDomain: 'math',
    cacheDomain: 'proj-alpha',
    promptAuth: false,
  });
  t.after(() => transport.close());

  const adapter = new ModelSessionAdapter({
    transport,
    model: 'local-test-model-30b',
    threadStore: null,
    sessionIdentity: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    tools: {
      list: () => [{ name: 'host.read_file', description: 'read', inputSchema: { type: 'object', properties: {} } }],
      call: async () => ({ isError: false, text: 'file contents' }),
    },
  });
  const thread = await adapter.startThread({ model: 'local-test-model-30b' });
  await adapter.sendTurn({ threadId: thread.threadId, text: 'Prove lemma 1' });

  const chats = recorded.filter((r) => r.path === '/v1/chat/completions');
  assert.equal(chats.length, 2);
  assert.equal(chats[0].headers['x-te-priority'], 'fleet');
  assert.equal(chats[0].headers['x-te-sam-domain'], 'math');
  assert.equal(chats[0].headers['x-te-cache-domain'], 'proj-alpha');
  const assistantTurn1 = chats[1].body.messages.find((m) => m.role === 'assistant');
  assert.equal(
    assistantTurn1?.reasoning_content,
    'Step 1 internal proof reasoning that must be echoed back for SWA prefix cache.',
    'D988: assistant reasoning_content must be sent back intact on subsequent turns'
  );

  // Verify prewarmCache & offloadSlot control endpoints carry the exact same headers
  const pw = await transport.prewarmCache({ messages: [{ role: 'user', content: 'shared prefix' }] });
  assert.equal(pw.ok, true);
  const of = await transport.offloadSlot({ messages: [{ role: 'user', content: 'shared prefix' }], clearGpu: true });
  assert.equal(of.ok, true);
  const pwReq = recorded.find((r) => r.path === '/v1/cache/prewarm');
  const ofReq = recorded.find((r) => r.path === '/v1/slots/offload');
  assert.equal(pwReq.headers['x-te-sam-domain'], 'math');
  assert.equal(pwReq.headers['x-te-cache-domain'], 'proj-alpha');
  assert.equal(ofReq.headers['x-te-cache-domain'], 'proj-alpha');
  assert.equal(ofReq.body.clear_gpu, true);
});

test('fleet:D994 guard on Branch A: zero premature lead-cache files or activation', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  assert.equal(fs.existsSync(path.join(root, 'server/lib/te-orch/lead-cache-mode.mjs')), false);
  assert.equal(fs.existsSync(path.join(root, 'server/vendor/fleet/runtime/src/lib/lead-cache-scale.js')), false);
});

test('D988 + SAM auto: reasoning-only round preserved across turns and samDomain auto infers x-te-sam-domain', async (t) => {
  const seen = [];
  let n = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push({ headers: { ...req.headers }, body });
      n += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (n === 1) {
        // Reasoning-only reply (empty content, no tool calls)
        res.end(JSON.stringify({
          id: 'cmpl-r1',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '', reasoning_content: 'Deep lemma derivation kept for SWA cache.' } }],
          usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 },
        }));
        return;
      }
      res.end(JSON.stringify({
        id: 'cmpl-r2',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'QED', reasoning_content: 'Done' } }],
        usage: { prompt_tokens: 75, completion_tokens: 5, total_tokens: 80 },
      }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { port } = srv.address();

  const transport = createModelApiTransport({
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'local-test-model-30b',
    priority: 'fleet',
    samDomain: 'auto',
    promptAuth: false,
  });
  t.after(() => transport.close());
  const adapter = new ModelSessionAdapter({
    transport,
    model: 'local-test-model-30b',
    threadStore: null,
    sessionIdentity: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    tools: null,
  });
  const thread = await adapter.startThread({ model: 'local-test-model-30b' });
  await adapter.sendTurn({ threadId: thread.threadId, text: 'Prove theorem 1 in Lean 4 using lemma bar.lean' });
  await adapter.sendTurn({ threadId: thread.threadId, text: 'Finish the proof' });

  assert.equal(seen.length, 2);
  assert.equal(seen[0].headers['x-te-sam-domain'], 'math', 'samDomain=auto must infer math for Lean 4 proof');
  const priorAssistant = seen[1].body.messages.find((m) => m.role === 'assistant');
  assert.equal(priorAssistant?.reasoning_content, 'Deep lemma derivation kept for SWA cache.', 'reasoning-only round must stay in conversation history');
});
