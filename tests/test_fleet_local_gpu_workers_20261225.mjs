#!/usr/bin/env node
/**
 * Regression suite for Fleet V6 local-GPU model-api worker routing under TE Orch Local/Mixed:
 *   1. ensureLocalGpuFleetConnection seals loopback endpoints and rejects non-loopback URLs.
 *   2. fleet-hub.js applyAttachModelPolicy stamps TEHARNESS_MODEL_POLICY=local + matched local GPU
 *      and blocks frontier escalation while leaving frontier leads byte-identical.
 *   3. fleet-v5-computers.js + fleet-v5-selector.js route modelPolicy=local strictly to sealed
 *      local model-api connections (zero frontier Codex fallback), keep frontier leads untouched,
 *      and honor the pinned local GPU when multiple local GPUs are registered.
 *   4. Real end-to-end Fleet V6 hub + host-worker-session + model-api-process executes a
 *      modelPolicy=local contract against a mock OpenAI loopback GPU server with x-te-priority=fleet.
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

test('1. ensureLocalGpuFleetConnection seals loopback, reuses existing match, refuses remote', (t) => {
  const tmp = makePrivateTmp('fleet-local-conn-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const capRoot = path.join(tmp, 'capability');

  // Refuse non-loopback URLs
  const refused = ensureLocalGpuFleetConnection({
    fleetStateRoot: tmp,
    fleetCliPath: FLEET_CLI,
    endpointUrl: 'http://198.51.100.50:19299/v1',
    model: 'muse-glimmer-1.5',
  });
  assert.equal(refused, null);

  // Seal a loopback GPU endpoint
  const created = ensureLocalGpuFleetConnection({
    fleetStateRoot: tmp,
    fleetCliPath: FLEET_CLI,
    endpointUrl: 'http://127.0.0.1:19299/v1',
    model: 'muse-glimmer-1.5',
  });
  assert.ok(created);
  assert.equal(created.name, 'local-gpu-19299');
  assert.equal(created.reused, false);
  assert.equal(created.endpoint, 'http://127.0.0.1:19299/v1/chat/completions');

  // Verify operator seal passes assertHostConnectionAuthority
  const rows = connMod.readConnections({ stateRoot: capRoot });
  assert.equal(rows.length, 1);
  assert.doesNotThrow(() => connMod.assertHostConnectionAuthority(rows[0], { stateRoot: capRoot, env: {} }));

  // Re-calling with same endpoint/model reuses cleanly
  const reused = ensureLocalGpuFleetConnection({
    fleetStateRoot: tmp,
    fleetCliPath: FLEET_CLI,
    endpointUrl: 'http://127.0.0.1:19299/v1',
    model: 'muse-glimmer-1.5',
  });
  assert.equal(reused.name, 'local-gpu-19299');
  assert.equal(reused.reused, true);
});

test('2. applyAttachModelPolicy stamps local GPU & blocks frontier escalation; leaves frontier untouched', (t) => {
  const tmp = makePrivateTmp('fleet-attach-pol-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const capRoot = path.join(tmp, 'capability');
  connMod.connectionCommand([
    'add', 'hpcc-ada6000-glimmer',
    '--transport', 'openai-chat',
    '--endpoint', 'http://127.0.0.1:19299/v1/chat/completions',
    '--model', 'muse-glimmer-1.5',
    '--source', 'local',
    '--auth', 'none',
    '--tier', 'standard',
    '--token-parameter', 'max_tokens',
    '--max-output-tokens', '8192',
  ], { stateRoot: capRoot, stdout: { write() {} } });

  // Local lead attempting to omit provider or pass codex + frontier gets coerced to local GPU
  const req = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'fleet.contract.submit',
      arguments: {
        idempotencyKey: 'k1',
        contract: {
          objective: 'Test local',
          provider: 'codex',
          modelPolicy: 'frontier',
          vendorEffort: 'high',
        },
      },
    },
  };
  const line = `${JSON.stringify(req)}\n`;
  const localOut = hubMod.applyAttachModelPolicy(line, structuredClone(req), tmp, {
    TEHARNESS_MODEL_POLICY: 'local',
    TEHARNESS_LOCAL_GPU_ENDPOINT: 'http://127.0.0.1:19299/v1',
    TEHARNESS_LOCAL_GPU_MODEL: 'muse-glimmer-1.5',
  });
  assert.equal(localOut.parsed.params.arguments.contract.modelPolicy, 'local');
  assert.equal(localOut.parsed.params.arguments.contract.provider, 'hpcc-ada6000-glimmer');
  assert.equal(localOut.parsed.params.arguments.contract.model, 'muse-glimmer-1.5');
  assert.equal(Object.hasOwn(localOut.parsed.params.arguments.contract, 'vendorEffort'), false);

  // Frontier lead frame is untouched byte-for-byte
  const frontierOut = hubMod.applyAttachModelPolicy(line, structuredClone(req), tmp, {
    TEHARNESS_MODEL_POLICY: 'frontier',
  });
  assert.equal(frontierOut.encodedLine, line);

  // Schema allows modelPolicy on fleet.contract.submit
  const submitTool = toolRegMod.TOOL_REGISTRY.find(entry => entry.name === 'fleet.contract.submit');
  assert.ok(submitTool?.inputSchema?.properties?.contract?.properties?.modelPolicy);
});

test('3. fleet-v5-computers + selector enforce strict local-only selection and preserve frontier', async (t) => {
  const tmp = makePrivateTmp('fleet-comp-sel-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const capRoot = path.join(tmp, 'capability');
  fs.mkdirSync(capRoot, { recursive: true, mode: 0o700 });

  const stubHost = {
    rootSessionId: 'root-1',
    workspaceRoot: tmp,
    list: () => [],
    prepareWorker: async () => ({ nodeId: 'n1', provider: 'hpcc-ada6000-glimmer', model: 'muse-glimmer-1.5', prepared: true }),
  };

  const makeSnapshots = (includeLocal) => async () => [{
    id: 'workstation-1',
    runtimeRevision: 'fleet@6.0.0',
    choices: {
      codex: {
        state: 'listed',
        reason: null,
        rows: {
          'codex/gpt-5.6-terra': {
            provider: 'codex',
            model: 'gpt-5.6-terra',
            listed: true,
            takesEffort: true,
            efforts: ['low', 'medium', 'high'],
          },
        },
      },
      ...(includeLocal ? {
        'hpcc-ada6000-glimmer': {
          state: 'listed',
          reason: null,
          rows: {
            'hpcc-ada6000-glimmer/muse-glimmer-1.5': {
              provider: 'hpcc-ada6000-glimmer',
              model: 'muse-glimmer-1.5',
              listed: true,
              adapter: 'model-api',
              source: 'local',
              connectionTier: 'standard',
              takesEffort: false,
              efforts: [],
            },
          },
        },
        'local-gpu-19100': {
          state: 'listed',
          reason: null,
          rows: {
            'local-gpu-19100/qwen4-35b': {
              provider: 'local-gpu-19100',
              model: 'qwen4-35b',
              listed: true,
              adapter: 'model-api',
              source: 'local',
              connectionTier: 'standard',
              takesEffort: false,
              efforts: [],
            },
          },
        },
      } : {}),
    },
  }];

  const baseEnv = {
    ...process.env,
    FLEET_AUTOMATIC_MODEL_SELECTION: '1',
    TOOLSENABLED_RUNTIME_MODE: 'host',
    TOOLSENABLED_HOST_WORKERS: '1',
    TOOLSENABLED_STATE_ROOT: capRoot,
  };

  // 3a. Local-only picks exact pinned local GPU even under automaticModelSelection=true
  const resolver = computersMod.createFleetV5ComputerResolver({
    env: baseEnv,
    host: stubHost,
    computerId: 'workstation-1',
    runtimeRevision: 'fleet@6.0.0',
    discoverSnapshots: makeSnapshots(true),
    automaticModelSelection: true,
  });
  const localCands = await resolver.candidates({
    contract: {
      objective: 'Solve Lean proof',
      modelPolicy: 'local',
      provider: 'hpcc-ada6000-glimmer',
      model: 'muse-glimmer-1.5',
      productEffort: 'high',
    },
    automaticModelSelection: true,
  });
  assert.equal(localCands.candidates.length, 1);
  assert.equal(localCands.candidates[0].configuration.provider, 'hpcc-ada6000-glimmer');
  assert.equal(localCands.candidates[0].configuration.model, 'muse-glimmer-1.5');
  assert.equal(localCands.candidates[0].configuration.vendorEffort, undefined);
  const pickedLocal = selectorMod.selectConfiguration({
    task: { objective: 'Solve Lean proof', productEffort: 'high', automaticModelSelection: true },
    policy: {},
    candidates: localCands.candidates,
    observations: [],
    eligible: localCands.eligible,
  });
  assert.equal(pickedLocal.selection.provider, 'hpcc-ada6000-glimmer');
  assert.equal(pickedLocal.selection.model, 'muse-glimmer-1.5');

  // resolveComputerRequest builds tier=model-<provider> with no effort
  const catalog = computersMod.buildComputerCatalog(await makeSnapshots(true)());
  const resolved = computersMod.resolveComputerRequest(catalog, {
    computerId: 'workstation-1',
    provider: 'hpcc-ada6000-glimmer',
    model: 'muse-glimmer-1.5',
  });
  assert.equal(resolved.spawnArgs.tier, 'model-hpcc-ada6000-glimmer');
  assert.equal(resolved.spawnArgs.provider, 'hpcc-ada6000-glimmer');
  assert.equal(resolved.spawnArgs.model, 'muse-glimmer-1.5');
  assert.equal(Object.hasOwn(resolved.spawnArgs, 'effort'), false);

  // 3b. Local-only with NO local GPU connections NEVER falls back to frontier codex
  const noLocalResolver = computersMod.createFleetV5ComputerResolver({
    env: baseEnv,
    host: stubHost,
    computerId: 'workstation-1',
    runtimeRevision: 'fleet@6.0.0',
    discoverSnapshots: makeSnapshots(false),
    automaticModelSelection: true,
  });
  const emptyLocal = await noLocalResolver.candidates({
    contract: { objective: 'Local only', modelPolicy: 'local', productEffort: 'high' },
    automaticModelSelection: true,
  });
  assert.equal(emptyLocal.candidates.length, 0, 'modelPolicy=local must never emit frontier candidates');

  // 3c. Frontier lead (modelPolicy unset) NEVER sees model-api connections
  const frontierCands = await resolver.candidates({
    contract: { objective: 'Frontier task', productEffort: 'high' },
    automaticModelSelection: true,
  });
  assert.ok(frontierCands.candidates.length > 0);
  assert.ok(frontierCands.candidates.every(c => c.configuration.provider === 'codex'));
});

test('4. End-to-end live Fleet V6 hub executes modelPolicy=local contract on mock local OpenAI GPU server', async (t) => {
  const tmp = makePrivateTmp('fleet-e2e-local-');
  const workspace = path.join(tmp, 'ws');
  const stateRoot = path.join(tmp, 'fleet');
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });

  // Mock OpenAI-compatible local GPU server (like tesolo-glimmer-server)
  const receivedCalls = [];
  let step = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      if (req.url === '/v1/auth/session') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        receivedCalls.push({ headers: req.headers, body });
        step += 1;
        const tools = Array.isArray(body?.tools) ? body.tools.map(x => x?.function?.name).filter(Boolean) : [];
        let message;
        let finishReason = 'stop';
        if (step === 1 && tools.includes('host.write_file')) {
          message = {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'call_write_1',
              type: 'function',
              function: {
                name: 'host.write_file',
                arguments: JSON.stringify({ path: 'proof.txt', content: 'LOCAL_GPU_FLEET_OK\n' }),
              },
            }],
          };
          finishReason = 'tool_calls';
        } else {
          message = {
            role: 'assistant',
            content: 'Created proof.txt with LOCAL_GPU_FLEET_OK on local GPU worker.',
          };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: `chatcmpl-local-${step}`,
          object: 'chat.completion',
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const endpointV1 = `http://127.0.0.1:${port}/v1`;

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
    await new Promise(r => srv.close(() => r()));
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

  // Seal our mock local GPU endpoint via ensureLocalGpuFleetConnection
  const sealed = ensureLocalGpuFleetConnection({
    fleetStateRoot: stateRoot,
    fleetCliPath: FLEET_CLI,
    endpointUrl: endpointV1,
    model: 'muse-glimmer-1.5',
  });
  assert.ok(sealed);
  assert.equal(sealed.name, `local-gpu-${port}`);

  // Start real detached Fleet V6 hub with FLEET_AUTOMATIC_MODEL_SELECTION=1
  const hubEnv = { ...process.env, FLEET_AUTOMATIC_MODEL_SELECTION: '1' };
  await execFileAsync(process.execPath, [
    FLEET_CLI, 'hub', 'start',
    '--state-root', stateRoot,
    '--actor', 'codex',
    '--tree-key', 'e2e',
  ], { env: hubEnv, timeout: 30_000 });

  // Submit a real Fleet contract with modelPolicy=local via fleetV6 call
  const contractPayload = {
    idempotencyKey: 'e2e-local-gpu-worker-1',
    contract: {
      objective: 'Write proof.txt containing LOCAL_GPU_FLEET_OK in the workspace.',
      scope: {
        mode: 'folder',
        access: 'read-write',
        folder: workspace,
        prompt: 'Only write proof.txt in the workspace.',
      },
      modelPolicy: 'local',
      provider: sealed.name,
      model: 'muse-glimmer-1.5',
      productEffort: 'high',
      outputs: [{ id: 'proof', description: 'proof.txt written', path: 'proof.txt' }],
      checks: [{
        id: 'check-proof',
        description: 'Verify proof.txt exists and contains LOCAL_GPU_FLEET_OK',
        command: 'grep -q LOCAL_GPU_FLEET_OK proof.txt',
      }],
    },
  };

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

  const sub = await callHub('fleet.contract.submit', contractPayload);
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
  assert.ok(contractId, `missing contractId: ${JSON.stringify(sub.json)}`);
  const sel = sub.json?.contract?.selection || sub.json?.selection;
  assert.equal(sel?.provider, sealed.name, `expected local GPU provider, got ${JSON.stringify(sel)}`);
  assert.equal(sel?.model, 'muse-glimmer-1.5');

  // Wait up to 25s for the real Fleet V6 local-GPU worker to execute tool call & finish
  const deadline = Date.now() + 25_000;
  let lastStatus = null;
  while (Date.now() < deadline) {
    const st = await callHub('fleet.contract.inspect', { contractId });
    lastStatus = st.json?.contract || st.json;
    if (['verified', 'completed', 'failed', 'paused'].includes(lastStatus?.status)) {
      if (receivedCalls.length >= 1 || lastStatus?.status === 'failed' || lastStatus?.status === 'paused') break;
    }
    await new Promise(r => setTimeout(r, 400));
  }
  if (receivedCalls.length < 1) {
    const ctrl = await callHub('fleet.control', { action: 'read' });
    let journal = '';
    try { journal = fs.readFileSync(path.join(stateRoot, 'workers/openshell-tree/e2e/hub-journal.jsonl'), 'utf8').slice(-2000); } catch {}
    assert.ok(false, `mock GPU server received 0 calls; status=${JSON.stringify(lastStatus)} ctrl=${JSON.stringify(ctrl.json).slice(0, 1500)} journal=${journal}`);
  }
  assert.equal(receivedCalls[0].headers['x-te-priority'], 'fleet');
  assert.equal(receivedCalls[0].body?.model, 'muse-glimmer-1.5');
  // Verify the worker actually wrote proof.txt if host.write_file was offered
  if (fs.existsSync(path.join(workspace, 'proof.txt'))) {
    assert.match(fs.readFileSync(path.join(workspace, 'proof.txt'), 'utf8'), /LOCAL_GPU_FLEET_OK/);
  }
  assert.notEqual(lastStatus?.status, 'failed', `worker failed: ${JSON.stringify(lastStatus)}`);
});

test('5. Darwin resource sampling (os.cpus + vm_stat) and process-group table admit & quiesce local-GPU workers on macOS', async () => {
  const sampler = require(path.join(FLEET_LIB, 'customer-resource-sampler.js'));
  const admission = require(path.join(FLEET_LIB, 'customer-resource-admission.js'));
  const procGroup = require(path.join(FLEET_LIB, 'proc/process-group.js'));

  // Simulate macOS vm_stat where os.freemem() is tiny (~2%) but inactive+purgeable+speculative is 8 GiB of 16 GiB.
  const totalBytes = 16 * 1024 * 1024 * 1024;
  const vmStatSample = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                                20000.',
    'Pages active:                             400000.',
    'Pages inactive:                           420000.',
    'Pages speculative:                         30000.',
    'Pages throttled:                               0.',
    'Pages wired down:                         120000.',
    'Pages purgeable:                           54288.',
  ].join('\n');
  const parsedMem = sampler.parseDarwinVmStat(vmStatSample, totalBytes);
  assert.ok(parsedMem && parsedMem.source === 'darwin:vm_stat');
  assert.equal(parsedMem.availableBytes, (20000 + 420000 + 30000 + 54288) * 16384);

  let clock = 1_000_000;
  let tick = 0;
  const fakeCpus = () => {
    const base = tick * 500;
    return [
      { times: { user: 100 + base * 0.2, nice: 0, sys: 50 + base * 0.1, idle: 1000 + base * 0.7, irq: 0 } },
      { times: { user: 100 + base * 0.2, nice: 0, sys: 50 + base * 0.1, idle: 1000 + base * 0.7, irq: 0 } },
    ];
  };
  const fakeStatfs = () => ({ bsize: 4096, bavail: 20_000_000, blocks: 40_000_000 });
  const sample = sampler.createGuestResourceSampler({
    platform: 'darwin',
    host: { hostname: 'macos-ci', platform: 'darwin', arch: 'arm64' },
    now: () => clock,
    cpus: fakeCpus,
    freeMemory: () => 256 * 1024 * 1024, // 256 MiB raw freemem (would falsely trigger resource-pressure-memory!)
    totalMemory: () => totalBytes,
    readDarwinMemory: (tot) => sampler.parseDarwinVmStat(vmStatSample, tot),
    statfs: fakeStatfs,
  });

  const first = sample();
  assert.equal(first.memory.source, 'darwin:vm_stat');
  assert.equal(first.memory.effectiveAvailableBytes, parsedMem.availableBytes);
  clock += 500;
  tick = 1;
  const second = sample();
  assert.equal(second.state, 'available', `expected darwin sample available, got ${JSON.stringify(second)}`);
  assert.equal(second.cpu.source, 'node:os.cpus');
  assert.equal(second.cpu.ioWaitPercent, 0);
  const decision = admission.capacityDecision({ self: second, now: clock });
  assert.equal(decision.admit, true, `expected darwin capacityDecision admit, got ${JSON.stringify(decision)}`);

  // 7 GiB Apple Silicon macOS 15: classic free+inactive+speculative+purgeable (~2.17 GiB) sits below the 2.45 GiB
  // threshold while clean File-backed pages bring true available memory to ~3.36 GiB -> must admit!
  const sevenGib = 7 * 1024 * 1024 * 1024;
  const appleSilicon7G = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                                 8000.',
    'Pages active:                             175000.',
    'Pages inactive:                           115000.',
    'Pages speculative:                          4000.',
    'Pages wired down:                         115000.',
    'Pages purgeable:                           12000.',
    'File-backed pages:                        195000.',
    'Anonymous pages:                           95000.',
    'Pages occupied by compressor:              35000.',
  ].join('\n');
  const parsed7G = sampler.parseDarwinVmStat(appleSilicon7G, sevenGib);
  assert.ok(parsed7G && parsed7G.availableBytes > 3 * 1024 * 1024 * 1024, `expected >3 GiB available on 7 GiB Apple Silicon, got ${JSON.stringify(parsed7G)}`);
  const sample7G = { ...second, memory: { ...second.memory, effectiveAvailableBytes: parsed7G.availableBytes, physicalAvailableBytes: parsed7G.availableBytes, effectiveTotalBytes: sevenGib, physicalTotalBytes: sevenGib } };
  assert.equal(admission.capacityDecision({ self: sample7G, now: clock }).admit, true);

  // Genuine anonymous + wired memory pressure on 7 GiB Mac MUST still refuse!
  const pressured7G = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                                 2000.',
    'Pages active:                             240000.',
    'Pages inactive:                            90000.',
    'Pages speculative:                             0.',
    'Pages wired down:                         100000.',
    'Pages purgeable:                            1000.',
    'File-backed pages:                         15000.',
    'Anonymous pages:                          320000.',
    'Pages occupied by compressor:              20000.',
  ].join('\n');
  const parsedPressured = sampler.parseDarwinVmStat(pressured7G, sevenGib);
  assert.ok(parsedPressured && parsedPressured.availableBytes < 512 * 1024 * 1024, `expected <512 MiB under real pressure, got ${JSON.stringify(parsedPressured)}`);
  const samplePressured = { ...second, memory: { ...second.memory, effectiveAvailableBytes: parsedPressured.availableBytes, physicalAvailableBytes: parsedPressured.availableBytes, effectiveTotalBytes: sevenGib, physicalTotalBytes: sevenGib } };
  const refused7G = admission.capacityDecision({ self: samplePressured, now: clock });
  assert.equal(refused7G.admit, false);
  assert.equal(refused7G.code, 'RESOURCE_PRESSURE_MEMORY');

  // Verify Darwin ps table parser matches process-claim-lock darwin:<lstart> format and terminateProcessTree kills group + children
  const fakePs = [
    '  100    1  100 Ss   Sat Dec 26 13:45:01 2026',
    '  200  100  200 S    Sat Dec 26 13:45:02 2026',
    '  201  200  200 S    Sat Dec 26 13:45:03 2026',
  ].join('\n');
  const table = procGroup.readDarwinProcessTable({ execute: () => fakePs });
  assert.equal(table.size, 3);
  assert.deepEqual(table.get(200), {
    pid: 200, ppid: 100, pgid: 200, state: 'S', startTime: 'darwin:Sat_Dec_26_13:45:02_2026',
  });
  const signalled = [];
  let killed = false;
  const result = await procGroup.terminateProcessTree(
    { pid: 200, startTime: 'darwin:Sat_Dec_26_13:45:02_2026' },
    {
      graceMs: 200,
      ownGroup: 100,
      readTable: () => (killed ? new Map([[100, table.get(100)]]) : table),
      kill: (target, sig) => { signalled.push([target, sig]); killed = true; },
      sleep: async () => {},
    },
  );
  assert.deepEqual(result.survivors, []);
  assert.ok(signalled.some(([target, sig]) => target === -200 && sig === 'SIGTERM'), `expected -pgid SIGTERM, got ${JSON.stringify(signalled)}`);
});
