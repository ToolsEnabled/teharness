#!/usr/bin/env node
/**
 * A worker that is in the middle of its work when Fleet restarts goes on with its saved conversation.
 * 2026-12-26: after a restart TEHarness asks Fleet to resume every interrupted assignment. It read the task revision from
 * the top of the answer, where a V6 hub does not have it (it is under `execution`), so each request was refused with
 * "expectedTaskRevision: is required" and every restart ended the work of all running workers.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createFleetHubBridge, ensureLocalGpuFleetConnection } from '../server/lib/fleet-hub-bridge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLEET_CLI = path.join(ROOT, 'server/vendor/fleet/runtime/bin/fleetV6.js');
const MODEL = 'muse-glimmer-1.5';

test('a Fleet restart resumes the worker it interrupted, on its own conversation', { timeout: 150_000 }, async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-restart-')));
  fs.chmodSync(tmp, 0o700);
  const workspaceDir = path.join(tmp, 'ws'), stateDir = path.join(tmp, 'state');
  for (const d of [workspaceDir, stateDir]) fs.mkdirSync(d, { mode: 0o700 });
  fs.writeFileSync(path.join(workspaceDir, 'a.txt'), 'MARK-IN-FILE');
  // The stand-in model server: first it asks for the file, then it does not answer until `answer` is set.
  const gpu = { bodies: [], answer: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const send = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/v1/auth/session') { send({ ok: true }); return; }
      if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end('{}'); return; }
      const text = Buffer.concat(chunks).toString('utf8');
      gpu.bodies.push(text);
      const reply = (message, finish_reason) => send({ id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      if (gpu.bodies.length === 1) {
        const read = JSON.parse(text).tools.find(x => /host\.read_file/.test(x.function.description || ''));
        reply({ content: 'Reading.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: read.function.name, arguments: JSON.stringify({ path: path.join(workspaceDir, 'a.txt') }) } }] }, 'tool_calls');
      } else if (gpu.answer) reply({ content: 'The file holds a mark.' }, 'stop');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const bridge = createFleetHubBridge({ stateDir, workspaceDir, enabled: true, treeKey: 'e2e', hubLifecycle: 'child',
    env: { ...process.env, FLEET_AUTOMATIC_MODEL_SELECTION: '1', TOOLSENABLED_COMPUTER_LEDGER_DIR: path.join(tmp, 'ledger') } });
  t.after(async () => {
    try { await bridge.stop?.(); } catch { /* reported by the test itself */ }
    server.closeAllConnections?.(); await new Promise(r => server.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const until = async (what, check, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await check()) return; await new Promise(r => setTimeout(r, 200)); }
    assert.fail(`${what}: not within ${ms} ms`);
  };
  await bridge.ensureStarted();
  const connection = ensureLocalGpuFleetConnection({ fleetStateRoot: bridge.fleetStateRoot, fleetCliPath: FLEET_CLI, endpointUrl: `http://127.0.0.1:${server.address().port}/v1`, model: MODEL });
  const sub = await bridge.submitContract({ idempotencyKey: 'restart-keeps', allowOpenPoints: true, contract: { objective: 'Read the file.',
    scope: { mode: 'folder', access: 'read-only', folder: workspaceDir, prompt: 'Read only.' },
    modelPolicy: 'local', provider: connection.name, model: MODEL, productEffort: 'high', outputs: [{ id: 'answer', description: 'The answer in the reply.' }] } });
  assert.equal(sub.ok, true, JSON.stringify(sub).slice(0, 800));
  await until('the worker is in the middle of its second step', () => gpu.bodies.length === 2, 40_000);
  assert.match(gpu.bodies[1], /MARK-IN-FILE/);

  gpu.answer = true;
  const report = await bridge.restartHubAndVerify({ reason: 'test-restart' });
  assert.equal(report.unrecoveredContracts.length, 0, JSON.stringify(report.unrecoveredContracts));
  assert.equal(report.resumedContracts.length, 1, JSON.stringify(report).slice(0, 1200));
  await until('the resumed worker asks the model again', () => gpu.bodies.length > 2, 30_000);
  const [before, after] = [gpu.bodies[1], gpu.bodies[2]].map(x => JSON.parse(x).messages);
  assert.deepEqual(after.slice(0, before.length), before, 'the conversation goes on where it was');
});
