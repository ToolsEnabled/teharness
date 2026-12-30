#!/usr/bin/env node
/**
 * A Fleet worker on a local GPU gives its place back when it ends, however it ends.
 * 2026-12-26: 128 of 128 places of a computer were held by workers that had failed or finished, while one was working,
 * and hundreds of assignments waited. A model worker could not prove that it had stopped, so Fleet could neither release
 * a finished one (it was then even shown as failed) nor stop a failed one; and a failed one was never released at all.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { ensureLocalGpuFleetConnection } from '../server/lib/fleet-hub-bridge.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLEET_CLI = path.join(ROOT, 'server/vendor/fleet/runtime/bin/fleetV6.js');
const MODEL = 'muse-glimmer-1.5';

async function fleet(t, { idleMs }) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-places-')));
  fs.chmodSync(tmp, 0o700);
  const workspace = path.join(tmp, 'ws'), stateRoot = path.join(tmp, 'fleet'), ledger = path.join(tmp, 'ledger'); // never this computer's own count
  fs.mkdirSync(workspace, { mode: 0o700 });
  // The stand-in model server: an assignment that says BREAK is refused until `repaired`, any other gets an answer.
  const gpu = { repaired: false, bodies: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/v1/auth/session') { send(200, { ok: true }); return; }
      if (req.url !== '/v1/chat/completions') { send(404, {}); return; }
      const text = Buffer.concat(chunks).toString('utf8');
      gpu.bodies.push(text);
      if (text.includes('BREAK') && !gpu.repaired) { send(400, { error: { message: 'refused by the test' } }); return; }
      send(200, { id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Looked at the folder. Nothing to change.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, FLEET_AUTOMATIC_MODEL_SELECTION: '1', TOOLSENABLED_COMPUTER_LEDGER_DIR: ledger, TESI_COMPLETED_WORKER_IDLE_MS: String(idleMs) };
  const base = ['--state-root', stateRoot, '--actor', 'codex', '--tree-key', 'e2e'];
  t.after(async () => {
    try { await execFileAsync(process.execPath, [FLEET_CLI, 'hub', 'stop', ...base], { env, timeout: 30_000 }); } catch { /* reported by the test itself */ }
    server.closeAllConnections?.(); await new Promise(r => server.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await execFileAsync(process.execPath, [FLEET_CLI, 'setup', '--state-root', stateRoot, '--workspace', workspace, '--actor', 'codex'], { env, timeout: 20_000 });
  const connection = ensureLocalGpuFleetConnection({ fleetStateRoot: stateRoot, fleetCliPath: FLEET_CLI, endpointUrl: `http://127.0.0.1:${server.address().port}/v1`, model: MODEL });
  await execFileAsync(process.execPath, [FLEET_CLI, 'hub', 'start', ...base], { env, timeout: 30_000 });
  // One lead for every call, as TEHarness does it: only the owner of an assignment may resume it.
  const owner = ['--owner-context', path.join(tmp, 'owner.json')];
  await execFileAsync(process.execPath, [FLEET_CLI, 'owner', 'create', ...owner, ...base], { env, timeout: 20_000 });

  const call = async (tool, payload) => {
    const child = execFile(process.execPath, [FLEET_CLI, 'call', '--admin', ...base, ...owner, '--name', 'places-lead', '--timeout', '30', tool, '-'], { env, timeout: 35_000, maxBuffer: 1 << 26 });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
    child.stdin.end(JSON.stringify(payload));
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    const line = stdout.split(/\r?\n/).filter(Boolean).pop() || '';
    return { code, stderr, json: line ? JSON.parse(line) : null };
  };
  const submit = async (key, objective) => {
    const sub = await call('fleet.contract.submit', { idempotencyKey: key, contract: { objective,
      scope: { mode: 'folder', access: 'read-only', folder: workspace, prompt: 'Read only.' },
      modelPolicy: 'local', provider: connection.name, model: MODEL, productEffort: 'high', outputs: [{ id: 'answer', description: 'The answer in the reply.' }] } });
    if (sub.code !== 0) {
      let diag = '';
      try {
        const logFile = path.join(stateRoot, 'workers', 'openshell-tree', 'e2e.hub.log');
        const logTail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-800) : '';
        diag = ` workers=${JSON.stringify(await workers()).slice(0, 600)} hubLog=${logTail}`;
      } catch {}
      assert.equal(sub.code, 0, `submit failed: ${sub.stderr} ${JSON.stringify(sub.json)}${diag}`);
    }
    return sub.json?.contract?.contractId || sub.json?.contractId;
  };
  const workers = async () => {
    const status = await execFileAsync(process.execPath, [FLEET_CLI, 'hub', 'status', ...base], { env, timeout: 20_000, maxBuffer: 1 << 26 });
    return JSON.parse(status.stdout.split(/\r?\n/).filter(Boolean).pop()).workers || [];
  };
  const until = async (what, check, ms) => {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) { last = await check(); if (last) return last; await new Promise(r => setTimeout(r, 300)); }
    assert.fail(`${what}: not within ${ms} ms; workers ${JSON.stringify(await workers()).slice(0, 1500)}`);
  };
  const children = (pid) => {
    if (process.platform === 'linux') {
      return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(name => {
        try { return fs.readFileSync(`/proc/${name}/stat`, 'utf8').split(') ').pop().split(' ')[1] === String(pid); } catch { return false; }
      }).length;
    }
    try {
      const out = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
      return out.split(/\r?\n/).filter((line) => line.trim().split(/\s+/)[1] === String(pid)).length;
    } catch {
      return 0;
    }
  };
  const hubPid = JSON.parse(fs.readFileSync(path.join(stateRoot, 'workers/openshell-tree/e2e/hub.json'), 'utf8')).pid;
  return { gpu, call, submit, workers, until, toolServers: () => children(hubPid) };
}

const failedOne = async f => (await f.workers()).find(w => w.state === 'failed');

test('a failed worker gives its place back, keeps its reason, and can be resumed', { timeout: 110_000 }, async t => {
  const f = await fleet(t, { idleMs: 1500 });
  const contractId = await f.submit('places-break', 'BREAK: say what the folder contains.');
  await f.until('the worker fails', () => failedOne(f), 30_000);
  await f.until('its tool server ends', () => f.toolServers() === 0, 15_000);
  // A worker holds its place while its session is open or not proved closed (openshell-agent-host.js occupiesSlot).
  const worker = await f.until('its session is closed', async () => { const w = await failedOne(f); return w?.turn === 'none' && w; }, 10_000);
  assert.doesNotMatch(JSON.stringify(worker), /QUIESCENCE_UNPROVEN/);

  const seen = f.gpu.bodies.length;
  f.gpu.repaired = true;
  const now = (await f.call('fleet.contract.inspect', { contractId })).json;
  assert.match(now.failure.message, /HTTP 400/, 'the reason stays');
  const resumed = await f.call('fleet.contract.resume', { contractId, expectedRevision: now.revision, expectedTaskRevision: now.execution.taskRevision });
  assert.equal(resumed.code, 0, `resume refused: ${JSON.stringify(resumed.json).slice(0, 1500)} inspect ${JSON.stringify(now).slice(0, 2500)}`);
  await f.until('the resumed worker asks the model again', () => f.gpu.bodies.length > seen, 20_000);
  assert.match(f.gpu.bodies.at(-1), /BREAK/, 'on its saved conversation');
});

test('a worker can be stopped, and a stopped or finished one is not shown as failed', { timeout: 110_000 }, async t => {
  const f = await fleet(t, { idleMs: 600_000 });
  await f.submit('places-stop', 'BREAK: say what the folder contains.');
  const worker = await f.until('the worker fails', () => failedOne(f), 30_000);
  assert.equal(f.toolServers(), 1);
  const stop = await f.call('agent.stop', { nodeId: worker.nodeId });
  assert.equal(stop.code, 0, JSON.stringify(stop.json));
  assert.equal(f.toolServers(), 0, 'stopped means that nothing of it is left');
  assert.equal((await f.workers()).find(w => w.nodeId === worker.nodeId).state, 'stopped');

  await f.submit('places-finish', 'Say what the folder contains.');
  const done = await f.until('the second worker answers', async () => (await f.workers()).find(w => w.nodeId !== worker.nodeId && w.turn !== 'running' && w.state !== 'starting'), 30_000);
  const end = await f.call('agent.stop', { nodeId: done.nodeId });
  assert.equal(end.code, 0, JSON.stringify(end.json));
  assert.equal((await f.workers()).some(w => w.state === 'failed'), false);
});

/* 2026-12-26: starting a worker releases the ones that have failed. That release saved its stop record through the queue
 * of Fleet's control, while the start itself was the entry being worked on there: both waited for each other, and from then
 * on nobody could report progress, hand in work or start (three hours, 128 agents). */
test('starting a worker while another one has failed does not block Fleet', { timeout: 110_000 }, async t => {
  const f = await fleet(t, { idleMs: 600_000 });
  const first = await f.submit('queue-first', 'BREAK: say what the folder contains.');
  await f.until('the first worker fails', () => failedOne(f), 30_000);
  const second = await f.submit('queue-second', 'BREAK: say how many files there are.');
  await f.until('the second worker fails', async () => (await f.workers()).filter(w => w.state === 'failed').length === 2, 30_000);

  f.gpu.repaired = true;
  for (const contractId of [first, second]) {
    const seen = f.gpu.bodies.length;
    const now = (await f.call('fleet.contract.inspect', { contractId })).json;
    const resumed = await f.call('fleet.contract.resume', { contractId, expectedRevision: now.revision, expectedTaskRevision: now.execution.taskRevision });
    assert.equal(resumed.code, 0, `Fleet did not answer: ${resumed.stderr} ${JSON.stringify(resumed.json).slice(0, 800)}`);
    await f.until('the resumed worker asks the model again', () => f.gpu.bodies.length > seen, 20_000);
  }
});
