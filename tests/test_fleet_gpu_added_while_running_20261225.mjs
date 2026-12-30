#!/usr/bin/env node
/**
 * A GPU connection saved while the Fleet hub is already running must be usable without a hub restart.
 * 2026-12-25: a Colab G4 was added two hours after the hub started; Fleet selected it for every contract, and the
 * tree then refused each worker with OPENSHELL_TREE_PROVIDER_REFUSED, because its provider list was read once.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { ensureLocalGpuFleetConnection } from '../server/lib/fleet-hub-bridge.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLEET_CLI = path.join(ROOT, 'server/vendor/fleet/runtime/bin/fleetV6.js');
const FLEET_LIB = path.join(ROOT, 'server/vendor/fleet/runtime/src/lib');
const connMod = require(path.join(FLEET_LIB, 'openshell-model-connections.js'));
const hubMod = require(path.join(FLEET_LIB, 'fleet-hub.js'));
const computersMod = require(path.join(FLEET_LIB, 'fleet-v5-computers.js'));
const selectorMod = require(path.join(FLEET_LIB, 'fleet-v5-selector.js'));
const toolRegMod = require(path.join(FLEET_LIB, 'tool-registry.js'));

function makePrivateTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(dir, 0o700);
  return dir;
}

test('a local GPU saved after the hub started runs workers without a hub restart', { timeout: 180_000 }, async (t) => {
  const tmp = makePrivateTmp('fleet-late-gpu-');
  const workspace = path.join(tmp, 'ws');
  const stateRoot = path.join(tmp, 'fleet');
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });

  // Two mock OpenAI-compatible GPU servers; each only answers with text.
  const startGpu = async () => {
    const calls = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        if (req.url === '/v1/auth/session') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
        if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
        calls.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: `chatcmpl-${calls.length}`, object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Read the folder. Nothing to change.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { server, calls, port: server.address().port, endpoint: `http://127.0.0.1:${server.address().port}/v1` };
  };
  const first = await startGpu();
  const late = await startGpu();

  let hubStopped = false;
  const stopHub = async () => {
    if (hubStopped) return;
    hubStopped = true;
    try {
      await execFileAsync(process.execPath, [
        FLEET_CLI, 'hub', 'stop',
        '--state-root', stateRoot,
        '--actor', 'codex',
        '--tree-key', 'e2e',
      ], { timeout: 15_000 });
    } catch {}
    for (const gpu of [first, late]) { gpu.server.closeAllConnections?.(); await new Promise(r => gpu.server.close(() => r())); }
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  t.after(stopHub);

  // Setup host mode & owner context in temp stateRoot
  await execFileAsync(process.execPath, [
    FLEET_CLI, 'setup',
    '--state-root', stateRoot,
    '--workspace', workspace,
    '--actor', 'codex',
  ], { timeout: 20_000 });

  // Only the first GPU is known when the hub starts.
  const save = (gpu, model) => ensureLocalGpuFleetConnection({
    fleetStateRoot: stateRoot,
    fleetCliPath: FLEET_CLI,
    endpointUrl: gpu.endpoint,
    model,
  });
  const firstConnection = save(first, 'local-moe-30b');
  assert.equal(firstConnection.name, `local-gpu-${first.port}`);

  // Start real detached Fleet V6 hub with FLEET_AUTOMATIC_MODEL_SELECTION=1
  const hubEnv = { ...process.env, FLEET_AUTOMATIC_MODEL_SELECTION: '1' };
  await execFileAsync(process.execPath, [
    FLEET_CLI, 'hub', 'start',
    '--state-root', stateRoot,
    '--actor', 'codex',
    '--tree-key', 'e2e',
  ], { env: hubEnv, timeout: 30_000 });

  const callHub = async (tool, payload) => {
    const child = execFile(process.execPath, [
      FLEET_CLI, 'call', '--admin',
      '--state-root', stateRoot,
      '--actor', 'codex',
      '--name', 'e2e-test-lead',
      '--tree-key', 'e2e',
      '--timeout', '30',
      tool, '-',
    ], { env: hubEnv, timeout: 35_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.stdin.end(JSON.stringify(payload));
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop() || '';
    return { code, stdout, stderr, json: lastLine ? JSON.parse(lastLine) : null };
  };

  const run = async (gpu, connection, key) => {
    const sub = await callHub('fleet.contract.submit', {
      idempotencyKey: key,
      contract: {
        objective: 'Say what the workspace folder contains.',
        scope: { mode: 'folder', access: 'read-only', folder: workspace, prompt: 'Read only.' },
        modelPolicy: 'local', provider: connection.name, model: connection.model, productEffort: 'high',
        outputs: [{ id: 'answer', description: 'The answer in the reply.' }],
      },
    });
    if (sub.code !== 0) {
      let diag = '';
      try {
        const sample = require(path.join(FLEET_LIB, 'customer-resource-sampler.js')).sampleGuestResources({ folder: stateRoot });
        const logFile = path.join(stateRoot, 'workers', 'openshell-tree', 'e2e.hub.log');
        const logTail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-800) : '';
        diag = `\nsample=${JSON.stringify({ state: sample.state, reason: sample.reason, mem: sample.memory, disk: sample.disk })}\nhubLog=${logTail}`;
      } catch {}
      assert.equal(sub.code, 0, `submit failed: ${sub.stderr}\n${sub.stdout}${diag}`);
    }
    const contractId = sub.json?.contract?.contractId || sub.json?.contractId;
    const deadline = Date.now() + 75_000;
    let last = null;
    while (Date.now() < deadline && !gpu.calls.length) {
      await new Promise(r => setTimeout(r, 800));
      if (gpu.calls.length) break;
      last = (await callHub('fleet.contract.inspect', { contractId })).json;
      if (JSON.stringify(last || {}).includes('OPENSHELL_TREE_PROVIDER_REFUSED')) break;
    }
    assert.doesNotMatch(JSON.stringify(last || {}), /OPENSHELL_TREE_PROVIDER_REFUSED/);
    assert.ok(gpu.calls.length >= 1, `no worker reached ${connection.name}: ${JSON.stringify(last).slice(0, 1200)}`);
    assert.equal(gpu.calls[0].model, connection.model);
  };

  await run(first, firstConnection, 'late-gpu-known-at-start');
  // The hub keeps running while the second GPU is added, as TEHarness does when a cloud GPU comes up.
  const lateConnection = save(late, 'qwen4-35b-community');
  assert.equal(lateConnection.name, `local-gpu-${late.port}`);
  await run(late, lateConnection, 'late-gpu-added-while-running');
});

test('a dropped tunnel and a malformed reply of a local GPU are asked again', async (t) => {
  const { createModelApiTransport } = require(path.join(FLEET_LIB, 'agent-engine/model-api-transport.js'));
  const good = { id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'fine' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  const broken = { ...good, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'tool_calls' }] };
  const serve = async (replies) => {
    let n = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
        const [status, body] = replies[Math.min(n, replies.length - 1)]; n += 1;
        res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => { server.closeAllConnections?.(); server.close(); });
    return { port: server.address().port, count: () => n };
  };
  const ask = async (port) => {
    const transport = createModelApiTransport({ endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'local-moe-30b', env: {} });
    let text = null;
    try { await transport.chat({ messages: [{ role: 'user', content: 'hi' }] }, { onPacket: p => { text = p.message.content; } }); } finally { transport.close(); }
    return text;
  };
  const dropped = await serve([[502, { error: 'x' }], [502, { error: 'x' }], [502, { error: 'x' }], [200, good]]);
  assert.equal(await ask(dropped.port), 'fine');
  assert.equal(dropped.count(), 4);
  const once = await serve([[200, broken], [200, good]]);
  assert.equal(await ask(once.port), 'fine');
  assert.equal(once.count(), 2);
  const always = await serve([[200, broken]]);
  await assert.rejects(ask(always.port), { code: 'MODEL_API_RESPONSE_INVALID' });
  assert.equal(always.count(), 3);
});
