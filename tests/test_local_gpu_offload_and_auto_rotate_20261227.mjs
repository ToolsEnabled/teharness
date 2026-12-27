#!/usr/bin/env node
import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  evaluateFrontierFleetOffloadEligibility,
  createLocalGpuOffloadManager,
  isFrontierProvider,
  isLocalGpuOffloadEnabled,
} from '../server/lib/local-gpu-offload.mjs';
import {
  parseAutoRotateCommand,
  shouldRotateTurnToFrontier,
  isStandardLocalLeadForAutoRotate,
  formatAutoRotateStatus,
} from '../server/lib/auto-rotate-local-frontier.mjs';
import {
  OFFLOAD_TOKEN_HEADER,
  offloadCapabilityToken,
} from '../server/lib/operator-auth.mjs';
import { formatLeadInstanceBadge } from '../server/lib/model-instances.mjs';
import { ensureLocalGpuFleetConnection } from '../server/lib/fleet-hub-bridge.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLEET_CLI = path.join(ROOT, 'server/vendor/fleet/runtime/bin/fleetV6.js');
const FLEET_LIB = path.join(ROOT, 'server/vendor/fleet/runtime/src/lib');
const hubMod = require(path.join(FLEET_LIB, 'fleet-hub.js'));
const contractsMod = require(path.join(FLEET_LIB, 'fleet-v5-contracts.js'));

function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

async function jsonReq(baseUrl, reqPath, method = 'GET', body = null, extraHeaders = {}) {
  const headers = { connection: 'close', ...extraHeaders };
  if (body !== null && body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

async function until(fn, { timeoutMs = 15000, intervalMs = 40, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function makeFakeFrontierSpawn(recorded, { failNext = () => false, delayMs = 0 } = {}) {
  return (command, args = []) => {
    const cmdBase = path.basename(String(command || ''));
    const proc = new EventEmitter();
    proc.pid = Math.floor(20000 + Math.random() * 20000);
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => {
      if (proc.exitCode !== null) return true;
      proc.exitCode = 0;
      queueMicrotask(() => proc.emit('close', 0, null));
      return true;
    };

    if (args.includes('--version')) {
      queueMicrotask(() => {
        proc.stdout.write(`${cmdBase} 1.0.0\n`);
        proc.stdout.end();
        proc.stderr.end();
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      });
      return proc;
    }

    let stdinBuf = '';
    let handled = false;
    const respond = (promptText) => {
      if (handled) return;
      handled = true;
      const shouldFail = Boolean(failNext({ command: cmdBase, args, promptText }));
      recorded.push({ command: cmdBase, args: [...args], promptText, failed: shouldFail });
      const finish = () => {
        if (proc.exitCode !== null) return;
        if (shouldFail) {
          proc.stderr.write('simulated frontier cli failure\n');
          proc.stdout.end();
          proc.stderr.end();
          proc.exitCode = 1;
          proc.emit('close', 1, null);
          return;
        }
        const replyText = `FRONTIER_CLI_REPLY(${cmdBase}): #${recorded.length}`;
        const frames = [
          { type: 'system', subtype: 'init', session_id: `fake-${cmdBase}-${recorded.length}` },
          { type: 'assistant', message: { content: [{ type: 'text', text: replyText }] } },
          {
            type: 'result',
            is_error: false,
            result: replyText,
            usage: { input_tokens: 42, output_tokens: 18 },
          },
        ];
        for (const f of frames) proc.stdout.write(JSON.stringify(f) + '\n');
        proc.stdout.end();
        proc.stderr.end();
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      };
      if (delayMs > 0) setTimeout(finish, delayMs);
      else queueMicrotask(finish);
    };

    proc.stdin.on('data', (chunk) => {
      stdinBuf += String(chunk);
      const lines = stdinBuf.split('\n');
      stdinBuf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          const text = parsed?.message?.content?.[0]?.text || parsed?.text || line;
          respond(String(text));
        } catch {
          respond(line);
        }
      }
    });
    proc.stdin.on('end', () => {
      if (!handled && stdinBuf.trim()) respond(stdinBuf.trim());
    });
    return proc;
  };
}

async function startMockLocalGpuServer(t, initial = {}) {
  const cfg = {
    maxSeats: initial.maxSeats ?? 2,
    activeSeats: initial.activeSeats ?? 1,
    model: initial.model || 'local-demo-30b',
    status503: false,
    delayMs: 0,
    healthSampleCounter: 0,
    calls: [],
    gatePromise: null,
    fleetWriteProof: Boolean(initial.fleetWriteProof),
  };
  let inflight = 0;
  let fleetToolStep = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    await new Promise((resolve) => req.on('end', resolve));

    if (req.method === 'GET' && req.url === '/health') {
      cfg.healthSampleCounter += 1;
      const active = Math.min(cfg.maxSeats, cfg.activeSeats + inflight);
      const free = Math.max(0, cfg.maxSeats - active);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        status: 'ok',
        model: cfg.model,
        max_seats: cfg.maxSeats,
        active_seats: active,
        free_seats_est: free,
        slots_idle: free,
        slots_processing: active,
      }));
      return;
    }

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: cfg.model }] }));
      return;
    }

    if (req.url === '/v1/auth/session') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      inflight += 1;
      try {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        cfg.calls.push({
          headers: { ...req.headers },
          body,
          at: Date.now(),
        });
        if (cfg.gatePromise) await cfg.gatePromise;
        if (cfg.delayMs > 0) await new Promise((r) => setTimeout(r, cfg.delayMs));
        if (cfg.status503) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock local gpu busy', code: 'no_open_gpu_slot' } }));
          return;
        }
        const tools = Array.isArray(body?.tools) ? body.tools.map((x) => x?.function?.name).filter(Boolean) : [];
        if (cfg.fleetWriteProof && tools.includes('host.write_file') && fleetToolStep === 0) {
          fleetToolStep += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: `cmpl-tool-${cfg.calls.length}`,
            model: cfg.model,
            choices: [{
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call_write_offload_1',
                  type: 'function',
                  function: {
                    name: 'host.write_file',
                    arguments: JSON.stringify({ path: 'offload-proof.txt', content: 'LOCAL_GPU_OFFLOAD_E2E_OK\n' }),
                  },
                }],
              },
            }],
            usage: { prompt_tokens: 60, completion_tokens: 18, total_tokens: 78 },
          }));
          return;
        }
        const reply = `LOCAL_GPU_REPLY(#${cfg.calls.length}): completed on ${cfg.model}`;
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 35, completion_tokens: 14, total_tokens: 49 } })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: `cmpl-${cfg.calls.length}`,
          model: cfg.model,
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: reply } }],
          usage: { prompt_tokens: 35, completion_tokens: 14, total_tokens: 49 },
        }));
        return;
      } finally {
        inflight = Math.max(0, inflight - 1);
      }
    }

    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); return new Promise((resolve) => server.close(resolve)); });
  const port = server.address().port;
  return {
    cfg,
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    healthUrl: `http://127.0.0.1:${port}/health`,
  };
}

function makeFakeBinDir(t, bins = ['claude', 'codex']) {
  const dir = makeTmpDir('teharness-fake-bins-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of bins) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, '#!/bin/sh\necho "1.0.0"\nexit 0\n', { mode: 0o755 });
  }
  return dir;
}

test('1. local-gpu-offload unit tests: eligibility, open-slot ranking, concurrent burst leases, reserveSlots, reconciliation', () => {
  assert.equal(isFrontierProvider('claude'), true);
  assert.equal(isFrontierProvider('codex'), true);
  assert.equal(isFrontierProvider('antigravity'), true);
  assert.equal(isFrontierProvider('custom'), false);
  assert.equal(isFrontierProvider('local'), false);

  assert.equal(isLocalGpuOffloadEnabled({ mode: 'local-gpu', localGpuOffload: true }), true);
  assert.equal(isLocalGpuOffloadEnabled({ mode: 'auto', localGpuOffload: false }), false);
  assert.equal(isLocalGpuOffloadEnabled({ mode: 'frontier-only' }), false);

  const okLead = { id: 'lead-f1', provider: 'claude', parallelism: 'normal' };
  const okPolicy = { mode: 'local-gpu', localGpuOffload: true, reserveSlots: 0 };

  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: okLead, offloadPolicy: okPolicy, objective: 'Run unit audit' }).eligible,
    true,
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: okLead, offloadPolicy: { mode: 'frontier-only', localGpuOffload: false }, objective: 'Run unit audit' }).reason,
    'offload_disabled',
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: { id: 'lead-l1', provider: 'custom' }, offloadPolicy: okPolicy }).reason,
    'not_frontier_lead',
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: { ...okLead, te: { kind: 'orch', modelPolicy: 'local' } }, offloadPolicy: okPolicy }).reason,
    'already_local_policy',
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: { ...okLead, parallelism: 'twin' }, offloadPolicy: okPolicy }).reason,
    'fleet_twin_excluded',
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: okLead, offloadPolicy: okPolicy, isMicroVm: true }).reason,
    'microvm_containment',
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: okLead, offloadPolicy: okPolicy, highStakes: true }).reason,
    'high_stakes_task',
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: okLead, offloadPolicy: okPolicy, activationLayer: { riskContext: 'high-stakes' } }).reason,
    'high_stakes_risk_context',
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: okLead, offloadPolicy: okPolicy, objective: 'Rotate production OAuth token and private key secret' }).eligible,
    false,
  );
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({ lead: okLead, offloadPolicy: okPolicy, isRemote: true }).reason,
    'remote_computer_target',
  );

  // Open-slot ranking & concurrent burst lease saturation
  let fakeNow = 1_000_000;
  const mgr = createLocalGpuOffloadManager({ now: () => fakeNow });
  const gpus = [
    { id: 'gpu-a', label: 'GPU A', baseUrl: 'http://127.0.0.1:19101/v1', model: 'model-a', totalSlots: 2, freeSlots: 1, readingAt: fakeNow },
    { id: 'gpu-b', label: 'GPU B', baseUrl: 'http://127.0.0.1:19102/v1', model: 'model-b', totalSlots: 4, freeSlots: 3, readingAt: fakeNow },
  ];

  // Picks GPU B first because it has 3 free seats vs 1 on GPU A
  const c1 = mgr.claimOpenSlot({ lead: okLead, localGpus: gpus, offloadPolicy: okPolicy, kind: 'worker' });
  assert.equal(c1.offload, true);
  assert.equal(c1.model, 'model-b');
  assert.equal(c1.freeSlotsAfter, 2);

  // Reserve 2 slots -> GPU A (1 free) has 0 open; GPU B (3 free - 1 lease = 2 free) has 0 open!
  const reservedPolicy = { ...okPolicy, reserveSlots: 2 };
  const cBlocked = mgr.claimOpenSlot({ lead: okLead, localGpus: gpus, offloadPolicy: reservedPolicy, kind: 'worker' });
  assert.equal(cBlocked.offload, false);
  assert.equal(cBlocked.reason, 'no_open_local_gpu_slots');

  // Saturate remaining 3 slots with reserveSlots: 0
  const c2 = mgr.claimOpenSlot({ lead: okLead, localGpus: gpus, offloadPolicy: okPolicy, kind: 'worker' });
  const c3 = mgr.claimOpenSlot({ lead: okLead, localGpus: gpus, offloadPolicy: okPolicy, kind: 'worker' });
  const c4 = mgr.claimOpenSlot({ lead: okLead, localGpus: gpus, offloadPolicy: okPolicy, kind: 'worker' });
  assert.equal(c2.offload, true);
  assert.equal(c3.offload, true);
  assert.equal(c4.offload, true);
  assert.equal(c3.model, 'model-a');
  assert.equal(c4.model, 'model-b');

  // 5th concurrent claim sees 0 open slots -> fails open cleanly
  const c5 = mgr.claimOpenSlot({ lead: okLead, localGpus: gpus, offloadPolicy: okPolicy, kind: 'worker' });
  assert.equal(c5.offload, false);
  assert.equal(c5.reason, 'no_open_local_gpu_slots');

  // Releasing 1 lease frees 1 slot immediately
  assert.equal(mgr.releaseSlot(c3.leaseId), true);
  const c6 = mgr.claimOpenSlot({ lead: okLead, localGpus: gpus, offloadPolicy: okPolicy, kind: 'worker' });
  assert.equal(c6.offload, true);
  assert.equal(c6.model, 'model-a');

  // Sensitive touchedFiles stay strictly on Frontier
  assert.equal(
    evaluateFrontierFleetOffloadEligibility({
      lead: okLead,
      offloadPolicy: okPolicy,
      objective: 'Update config',
      touchedFiles: ['deploy/.env.production'],
    }).reason,
    'sensitive_touched_file_frontier_only',
  );

  // Lease ownership guard: wrong leadId cannot release another lead's lease
  const wrongRel = mgr.releaseSlotDetailed(c1.leaseId, { leadId: 'lead-other' });
  assert.equal(wrongRel.released, false);
  assert.equal(wrongRel.forbidden, true);
  // Owner can release its own lease; then fresh health sample reconciles accurately
  assert.equal(mgr.releaseSlot(c1.leaseId, { leadId: 'lead-f1' }), true);
  fakeNow += 5000;
  const freshGpus = [
    { id: 'gpu-a', label: 'GPU A', baseUrl: 'http://127.0.0.1:19101/v1', model: 'model-a', totalSlots: 2, freeSlots: 0, readingAt: fakeNow },
    { id: 'gpu-b', label: 'GPU B', baseUrl: 'http://127.0.0.1:19102/v1', model: 'model-b', totalSlots: 4, freeSlots: 1, readingAt: fakeNow },
  ];
  const snap = mgr.snapshot({ localGpus: freshGpus, offloadPolicy: okPolicy });
  assert.equal(snap.openSlots, 1);
  assert.equal(snap.totalSlots, 6);

  // Regression (G4 Finding #2): 4-slot concurrent burst MUST NOT double-clear when only 1 of 4 leases landed on /health
  let burstNow = 2_000_000;
  const burstMgr = createLocalGpuOffloadManager({ now: () => burstNow });
  const burstGpus0 = [
    { id: 'gpu-4', label: 'GPU 4-Slot', baseUrl: 'http://127.0.0.1:19104/v1', model: 'model-4', totalSlots: 4, freeSlots: 4, readingAt: burstNow },
  ];
  for (let i = 0; i < 4; i += 1) {
    const b = burstMgr.claimOpenSlot({ lead: okLead, localGpus: burstGpus0, offloadPolicy: okPolicy, kind: 'worker' });
    assert.equal(b.offload, true, `burst claim ${i + 1}`);
  }
  // Fresh health sample arrives with only 1/4 busy (free=3): 3 leases are still unreflected -> openSlots MUST be 0!
  burstNow += 3000;
  const burstGpus1 = [
    { id: 'gpu-4', label: 'GPU 4-Slot', baseUrl: 'http://127.0.0.1:19104/v1', model: 'model-4', totalSlots: 4, freeSlots: 3, readingAt: burstNow },
  ];
  const burstSnap = burstMgr.snapshot({ localGpus: burstGpus1, offloadPolicy: okPolicy });
  assert.equal(burstSnap.openSlots, 0, '3 still-starting leases must keep openSlots=0');
  const burstOver = burstMgr.claimOpenSlot({ lead: okLead, localGpus: burstGpus1, offloadPolicy: okPolicy, kind: 'worker' });
  assert.equal(burstOver.offload, false);
  assert.equal(burstOver.reason, 'no_open_local_gpu_slots');
});

test('2. auto-rotate-local-frontier unit tests: command parsing, exact #t cadence, standard-lead guard', () => {
  assert.deepEqual(parseAutoRotateCommand('#3'), { ok: true, action: 'enable', everyTurns: 3, preferredProvider: null, preferredModel: null, preferredEffort: null });
  assert.deepEqual(parseAutoRotateCommand('5t'), { ok: true, action: 'enable', everyTurns: 5, preferredProvider: null, preferredModel: null, preferredEffort: null });
  assert.deepEqual(parseAutoRotateCommand('#4 codex'), { ok: true, action: 'enable', everyTurns: 4, preferredProvider: 'codex', preferredModel: null, preferredEffort: null });
  assert.deepEqual(parseAutoRotateCommand('#2 claude:claude-sonnet-4-6'), { ok: true, action: 'enable', everyTurns: 2, preferredProvider: 'claude', preferredModel: 'claude-sonnet-4-6', preferredEffort: null });
  assert.deepEqual(parseAutoRotateCommand('status'), { ok: true, action: 'status' });
  assert.deepEqual(parseAutoRotateCommand('off'), { ok: true, action: 'disable' });
  assert.deepEqual(parseAutoRotateCommand('0'), { ok: true, action: 'disable' });
  assert.deepEqual(parseAutoRotateCommand('#0'), { ok: true, action: 'disable' });
  assert.equal(parseAutoRotateCommand('#-1').ok, false);
  assert.equal(parseAutoRotateCommand('#10001').ok, false);
  assert.equal(parseAutoRotateCommand('nonsense').ok, false);

  const localLead = { id: 'l-1', provider: 'custom', customProviderId: 'cp_local', model: 'local-demo-30b', parallelism: 'normal' };
  const isLocalCustomProviderFn = (l) => l.customProviderId === 'cp_local';
  assert.equal(isStandardLocalLeadForAutoRotate(localLead, { isLocalCustomProviderFn }), true);
  assert.equal(isStandardLocalLeadForAutoRotate({ ...localLead, te: { kind: 'orch', modelPolicy: 'local' } }, { isLocalCustomProviderFn }), false);
  assert.equal(isStandardLocalLeadForAutoRotate({ ...localLead, parallelism: 'twin' }, { isLocalCustomProviderFn }), false);
  assert.equal(isStandardLocalLeadForAutoRotate({ id: 'l-2', provider: 'claude' }, { isLocalCustomProviderFn }), false);

  // Verify exact #t cadence for t=1, 2, 3, 5
  for (const t of [1, 2, 3, 5]) {
    const cfg = { enabled: true, everyTurns: t, turnsSinceRotation: 0, activeFrontierTurn: null };
    const rotatedTurns = [];
    for (let turn = 1; turn <= t * 2; turn++) {
      if (shouldRotateTurnToFrontier(localLead, cfg, { promptText: `Turn ${turn}`, isStandardLocal: true })) {
        rotatedTurns.push(turn);
        cfg.turnsSinceRotation = 0;
      } else {
        cfg.turnsSinceRotation += 1;
      }
    }
    assert.deepEqual(rotatedTurns, [t, t * 2], `cadence mismatch for #${t}`);
  }

  // System / auto-resume / recovery turns do not trigger rotation
  const cfg3 = { enabled: true, everyTurns: 1, turnsSinceRotation: 0, activeFrontierTurn: null };
  assert.equal(shouldRotateTurnToFrontier(localLead, cfg3, { promptText: '[Hub notice] ping', isStandardLocal: true }), false);
  assert.equal(shouldRotateTurnToFrontier(localLead, cfg3, { promptText: 'Resume work', opts: { autoResume: true }, isStandardLocal: true }), false);
  assert.match(formatAutoRotateStatus(localLead, { enabled: true, everyTurns: 3, turnsSinceRotation: 1, totalRotations: 2 }), /every 3 turns/i);
});

test('3. Hub E2E: Officialized Offload routes Frontier Fleet workers to open local GPU slots with t(x) OFF, saturates cleanly, fails open on 503, and respects off/reserveSlots/high-stakes', async (t) => {
  const tmpDir = makeTmpDir('teharness-offload-e2e-');
  const workDir = path.join(tmpDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });

  const fakeBins = makeFakeBinDir(t, ['claude', 'codex']);
  const gpu = await startMockLocalGpuServer(t, { maxSeats: 2, activeSeats: 1, model: 'local-gpu-30b' });
  const frontierCalls = [];
  const spawnImpl = makeFakeFrontierSpawn(frontierCalls);

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: path.join(tmpDir, 'state'),
    defaultWorkspace: workDir,
    execMode: 'live-cli',
    teciApiEnabled: false,
    enableFleetHub: false,
    attachConnectors: false,
    disableExternalPasskeyRelay: true,
    probeVersionsOnStart: false,
    persistPromptAuthRegistry: false,
    readResources: healthyResources,
    spawnImpl,
    teOrchFetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    cliDiscoveryEnv: { ...process.env, PATH: `${fakeBins}:${process.env.PATH || ''}` },
  });
  t.after(async () => { await hub.close().catch(() => {}); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const { url: baseUrl } = await hub.listen();

  // Enable Fleet mode (parallel workers) and confirm t(x) is OFF and TECI API is OFF
  const fm = await jsonReq(baseUrl, '/api/settings', 'POST', { fleetMode: 'max', maxConcurrentClis: 4 });
  assert.equal(fm.status, 200, fm.text);
  const txOff = await jsonReq(baseUrl, '/api/tx', 'POST', { preset: 'off' });
  assert.equal(txOff.status, 200);
  assert.equal(txOff.json.activationLayer.preset, 'off');

  // Register local GPU server in Local TELogins
  const addGpu = await jsonReq(baseUrl, '/api/telogins', 'POST', {
    action: 'add_custom_provider',
    id: 'cp-mock-local-gpu',
    kind: 'api-key',
    label: 'Mock Local GPU',
    preset: 'local',
    protocol: 'openai',
    baseUrl: gpu.baseUrl,
    model: gpu.cfg.model,
    apiKey: 'local_dummy_key_0000',
  });
  assert.equal(addGpu.status, 200, addGpu.text);

  // Turn Offload ON via POST /api/offload
  const offOn = await jsonReq(baseUrl, '/api/offload', 'POST', { enabled: true, reserveSlots: 0 });
  assert.equal(offOn.status, 200, offOn.text);
  assert.equal(offOn.json.offload.enabled, true);
  assert.equal(offOn.json.offload.openSlots, 1);
  assert.equal(offOn.json.offload.totalSlots, 2);

  // GET /api/offload/status confirms open slot
  const st0 = await jsonReq(baseUrl, '/api/offload/status');
  assert.equal(st0.status, 200);
  assert.equal(st0.json.enabled, true);
  assert.equal(st0.json.openSlots, 1);
  assert.equal(st0.json.teciApiEnabled, false);

  // Spawn Frontier lead (claude)
  const leadRes = await jsonReq(baseUrl, '/api/leads', 'POST', {
    name: 'Frontier Lead',
    provider: 'claude',
    mode: 'READ',
    workspace: workDir,
  });
  assert.equal(leadRes.status, 201, leadRes.text);
  const leadId = leadRes.json.lead.id;

  // 3a. Single Frontier worker offloads to the 1 open local GPU slot even with t(x) OFF and TECI API OFF
  const w1Res = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Summarize the workspace structure and key exports.',
    mode: 'READ',
  });
  assert.equal(w1Res.status, 201, w1Res.text);
  const w1Id = w1Res.json.worker.id;
  const w1Done = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === w1Id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'w1 local-gpu offload completion' });
  assert.equal(w1Done.status, 'done', JSON.stringify(w1Done));
  assert.equal(w1Done.placement, 'local-gpu-offload');
  assert.equal(w1Done.offloadedToLocalGpu, true);
  assert.equal(w1Done.receipt?.offloadTarget, 'local-gpu');
  assert.match(w1Done.output || '', /LOCAL_GPU_REPLY/);
  assert.equal(gpu.cfg.calls.length, 1);
  const workerFrontierCalls = () => frontierCalls.filter((c) => !String(c.promptText || '').includes('<worker-result'));
  assert.equal(workerFrontierCalls().length, 0);

  const stAfter1 = await jsonReq(baseUrl, '/api/offload/status');
  assert.equal(stAfter1.json.metrics.localGpuOffloadedTurns, 1);
  assert.equal(stAfter1.json.metrics.liveTeciCalls, 0);

  // 3b. Concurrent burst saturation: hold 1st worker on the single open GPU slot; 2nd concurrent worker must stay on Frontier CLI!
  let releaseGate;
  gpu.cfg.gatePromise = new Promise((resolve) => { releaseGate = resolve; });
  t.after(() => releaseGate?.());
  const w2aRes = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Concurrent worker A inspecting parser helpers.',
    mode: 'READ',
  });
  assert.equal(w2aRes.status, 201);
  await until(() => gpu.cfg.calls.length >= 2, { label: 'w2a holding open local GPU slot' });

  const w2bRes = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Concurrent worker B checking formatting rules.',
    mode: 'READ',
  });
  assert.equal(w2bRes.status, 201);
  const w2bDone = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === w2bRes.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'w2b frontier fallback while GPU slot full' });
  assert.equal(w2bDone.status, 'done');
  assert.notEqual(w2bDone.placement, 'local-gpu-offload');
  assert.match(w2bDone.output || '', /FRONTIER_CLI_REPLY/);
  assert.equal(workerFrontierCalls().length, 1);

  releaseGate();
  gpu.cfg.gatePromise = null;
  const w2aDone = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === w2aRes.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'w2a completion after gate release' });
  assert.equal(w2aDone.status, 'done');
  assert.equal(w2aDone.placement, 'local-gpu-offload');

  // 3c. Fail-open fallback: local GPU returns 503 -> worker retries cleanly on Frontier CLI and succeeds
  gpu.cfg.status503 = true;
  const frontierBefore503 = workerFrontierCalls().length;
  const w3Res = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Audit helper utility edge cases.',
    mode: 'READ',
  });
  assert.equal(w3Res.status, 201);
  const w3Done = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === w3Res.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'w3 fail-open fallback to Frontier after 503' });
  gpu.cfg.status503 = false;
  assert.equal(w3Done.status, 'done', JSON.stringify(w3Done));
  assert.match(w3Done.output || '', /FRONTIER_CLI_REPLY/);
  assert.equal(workerFrontierCalls().length, frontierBefore503 + 1);
  const stAfter503 = await jsonReq(baseUrl, '/api/offload/status');
  assert.ok(stAfter503.json.metrics.fallbackCalls >= 1);

  // 3d. reserveSlots: 1 when free_seats_est is 1 -> 0 open offload slots -> stays on Frontier CLI
  const resSet = await jsonReq(baseUrl, '/api/offload', 'POST', { enabled: true, reserveSlots: 1 });
  assert.equal(resSet.status, 200);
  assert.equal(resSet.json.offload.openSlots, 0);
  const gpuBeforeReserve = gpu.cfg.calls.length;
  const w4Res = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Inspect config defaults while slot is reserved.',
    mode: 'READ',
  });
  const w4Done = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === w4Res.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'w4 reserveSlots stays on Frontier' });
  assert.equal(w4Done.status, 'done');
  assert.equal(gpu.cfg.calls.length, gpuBeforeReserve);

  // 3e. /offload off -> stays on Frontier CLI even with reserveSlots: 0
  await jsonReq(baseUrl, '/api/offload', 'POST', { enabled: false, reserveSlots: 0 });
  const gpuBeforeOff = gpu.cfg.calls.length;
  const w5Res = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Check parser outputs with offload disabled.',
    mode: 'READ',
  });
  const w5Done = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === w5Res.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'w5 offload off stays on Frontier' });
  assert.equal(w5Done.status, 'done');
  assert.equal(gpu.cfg.calls.length, gpuBeforeOff);

  // 3f. High-stakes secret task stays on Frontier even when offload is ON
  await jsonReq(baseUrl, '/api/offload', 'POST', { enabled: true, reserveSlots: 0 });
  const gpuBeforeSecret = gpu.cfg.calls.length;
  const w6Res = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Validate the OAuth token and private key secret rotation.',
    mode: 'READ',
  });
  const w6Done = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === w6Res.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'w6 secret task stays on Frontier' });
  assert.equal(w6Done.status, 'done');
  assert.equal(gpu.cfg.calls.length, gpuBeforeSecret);

  // 3g (G4 Finding #4): Secret passed via body.prompt (empty objective) and sensitive touchedFiles stay strictly on Frontier
  const wPromptSecret = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    prompt: 'Rotate the production OAuth token and private key secret.',
    mode: 'READ',
  });
  assert.equal(wPromptSecret.status, 201);
  const wPromptDone = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === wPromptSecret.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'wPromptSecret stays on Frontier' });
  assert.equal(wPromptDone.status, 'done');
  assert.equal(gpu.cfg.calls.length, gpuBeforeSecret);

  const wFileSecret = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Check config syntax.',
    touchedFiles: ['.env.production'],
    mode: 'READ',
  });
  assert.equal(wFileSecret.status, 201);
  const wFileDone = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === wFileSecret.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'wFileSecret stays on Frontier' });
  assert.equal(wFileDone.status, 'done');
  assert.equal(gpu.cfg.calls.length, gpuBeforeSecret);

  // 3h (G4 Finding #3): Local GPU 503 + failing Frontier fallback (Fleet turned off mid-flight) MUST mark worker failed, NEVER hang in running!
  let releaseFailGate;
  gpu.cfg.gatePromise = new Promise((resolve) => { releaseFailGate = resolve; });
  gpu.cfg.status503 = true;
  t.after(() => releaseFailGate?.());
  const wFailRes = await jsonReq(baseUrl, `/api/leads/${leadId}/workers`, 'POST', {
    objective: 'Check fallback failure handling.',
    mode: 'READ',
  });
  assert.equal(wFailRes.status, 201);
  await until(() => gpu.cfg.calls.length > gpuBeforeSecret, { label: 'wFail entered local GPU' });
  // Turn Fleet off while local GPU worker is in flight so Frontier fallback dispatchWorker returns 429/ok:false!
  await jsonReq(baseUrl, '/api/settings', 'POST', { fleetMode: 'off' });
  releaseFailGate();
  gpu.cfg.gatePromise = null;
  const wFailDone = await until(async () => {
    const s = await jsonReq(baseUrl, '/api/state');
    const w = (s.json.leads.find((l) => l.id === leadId)?.workers || []).find((row) => row.id === wFailRes.json.worker.id);
    return w && ['done', 'failed'].includes(w.status) ? w : null;
  }, { label: 'wFail transitions cleanly to failed when Frontier fallback is refused' });
  gpu.cfg.status503 = false;
  assert.equal(wFailDone.status, 'failed');
  assert.match(wFailDone.error || '', /frontier fallback/i);
});

test('4. Hub + Fleet V6 E2E: /api/offload/claim capability auth, idempotency cache, applyAttachLocalGpuOffload, fail-open in fleet-v5-contracts, and live Fleet V6 local GPU execution', async (t) => {
  const tmpDir = makeTmpDir('teharness-fleet-v6-offload-');
  const workDir = path.join(tmpDir, 'work');
  const stateDir = path.join(tmpDir, 'state');
  const fleetStateRoot = path.join(tmpDir, 'fleet-e2e');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });

  const gpu = await startMockLocalGpuServer(t, { maxSeats: 2, activeSeats: 1, model: 'fleet-local-30b', fleetWriteProof: true });
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: workDir,
    execMode: 'live-cli',
    teciApiEnabled: false,
    enableFleetHub: false,
    attachConnectors: false,
    disableExternalPasskeyRelay: true,
    probeVersionsOnStart: false,
    persistPromptAuthRegistry: false,
    readResources: healthyResources,
  });
  t.after(async () => { await hub.close().catch(() => {}); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const { url: baseUrl } = await hub.listen();

  const opToken = fs.readFileSync(path.join(stateDir, 'operator-token'), 'utf8').trim();
  const authHeaders = { authorization: `Bearer ${opToken}` };

  // Enforce operator auth to verify fail-closed capability checks
  const enf = await jsonReq(baseUrl, '/api/operator/enforce', 'POST', {}, authHeaders);
  assert.equal(enf.status, 200);

  const addGpu = await jsonReq(baseUrl, '/api/telogins', 'POST', {
    action: 'add_custom_provider',
    id: 'cp-fleet-mock-gpu',
    kind: 'api-key',
    label: 'Fleet Mock GPU',
    preset: 'local',
    protocol: 'openai',
    baseUrl: gpu.baseUrl,
    model: gpu.cfg.model,
    apiKey: 'local_dummy_key_0000',
  }, authHeaders);
  assert.equal(addGpu.status, 200, addGpu.text);
  await jsonReq(baseUrl, '/api/offload', 'POST', { enabled: true, reserveSlots: 0 }, authHeaders);

  const leadRes = await jsonReq(baseUrl, '/api/leads', 'POST', {
    name: 'Frontier Fleet V6 Lead',
    provider: 'claude',
    mode: 'READ',
    workspace: workDir,
  }, authHeaders);
  assert.equal(leadRes.status, 201);
  const leadId = leadRes.json.lead.id;
  const capToken = offloadCapabilityToken(opToken, leadId);
  const wrongLeadToken = offloadCapabilityToken(opToken, 'lead-other');
  const attachEnv = {
    TEHARNESS_OFFLOAD_URL: `${baseUrl}/api/offload/claim`,
    TEHARNESS_OFFLOAD_TOKEN: capToken,
    TEHARNESS_OFFLOAD_LEAD_ID: leadId,
  };

  // Security checks on /api/offload/claim
  const rCrossOrigin = await jsonReq(baseUrl, '/api/offload/claim', 'POST', { leadId }, { origin: 'https://evil.example', [OFFLOAD_TOKEN_HEADER]: capToken });
  assert.equal(rCrossOrigin.status, 403);
  const rSameOrigin = await jsonReq(baseUrl, '/api/offload/claim', 'POST', { leadId }, { origin: baseUrl, [OFFLOAD_TOKEN_HEADER]: capToken });
  assert.equal(rSameOrigin.status, 403);
  assert.equal(rSameOrigin.json.error, 'loopback_only');

  const rNoAuth = await jsonReq(baseUrl, '/api/offload/claim', 'POST', { leadId });
  assert.equal(rNoAuth.status, 401);

  const rWrongCap = await jsonReq(baseUrl, '/api/offload/claim', 'POST', { leadId }, { [OFFLOAD_TOKEN_HEADER]: wrongLeadToken });
  assert.equal(rWrongCap.status, 401);
  assert.equal(rWrongCap.json.error, 'offload_token_invalid');

  // Valid capability token claims the 1 open local GPU slot + seals Fleet connection
  const idemKey = 'idem-contract-001';
  const rClaim1 = await jsonReq(baseUrl, '/api/offload/claim', 'POST', {
    leadId,
    kind: 'fleet-v6-contract',
    objective: 'Inspect build config',
    idempotencyKey: idemKey,
  }, { [OFFLOAD_TOKEN_HEADER]: capToken });
  assert.equal(rClaim1.status, 200, rClaim1.text);
  assert.equal(rClaim1.json.offload, true);
  assert.match(rClaim1.json.connectionName, /^local-gpu-\d+$/);
  assert.equal(rClaim1.json.model, gpu.cfg.model);
  assert.ok(rClaim1.json.leaseId);

  // Idempotency replay returns the exact same decision without consuming a second slot or mutating digest!
  const rClaimReplay = await jsonReq(baseUrl, '/api/offload/claim', 'POST', {
    leadId,
    kind: 'fleet-v6-contract',
    objective: 'Inspect build config',
    idempotencyKey: idemKey,
  }, { [OFFLOAD_TOKEN_HEADER]: capToken });
  assert.equal(rClaimReplay.status, 200);
  assert.equal(rClaimReplay.json.offload, true);
  assert.equal(rClaimReplay.json.connectionName, rClaim1.json.connectionName);
  assert.equal(rClaimReplay.json.leaseId, rClaim1.json.leaseId);

  // Different idempotencyKey while the single slot is leased -> fails open cleanly (offload: false)
  const rClaimFull = await jsonReq(baseUrl, '/api/offload/claim', 'POST', {
    leadId,
    kind: 'fleet-v6-contract',
    objective: 'Second concurrent contract',
    idempotencyKey: 'idem-contract-002',
  }, { [OFFLOAD_TOKEN_HEADER]: capToken });
  assert.equal(rClaimFull.status, 200);
  assert.equal(rClaimFull.json.offload, false);
  assert.equal(rClaimFull.json.reason, 'no_open_local_gpu_slots');

  // Regression (G4 Finding #5): claim alone MUST NOT inflate localGpuOffloadedTurns (zero phantom metrics!)
  const stBeforeConfirm = await jsonReq(baseUrl, '/api/offload/status', 'GET', null, authHeaders);
  assert.equal(stBeforeConfirm.json.metrics.localGpuOffloadedTurns, 0);

  // Regression (G4 Finding #5): cross-lead capability token CANNOT release another lead's lease (403 lease_owner_mismatch)
  const rCrossLeadRel = await jsonReq(baseUrl, '/api/offload/release', 'POST', {
    leadId: 'lead-other',
    leaseId: rClaim1.json.leaseId,
  }, { [OFFLOAD_TOKEN_HEADER]: wrongLeadToken });
  assert.equal(rCrossLeadRel.status, 403);
  assert.equal(rCrossLeadRel.json.error, 'lease_owner_mismatch');

  // Confirming the lease records the honest metric once, and releasing with owner cap token frees the slot!
  const rConfirm = await jsonReq(baseUrl, '/api/offload/release', 'POST', {
    leadId,
    leaseId: rClaim1.json.leaseId,
    action: 'confirm',
    contractId: 'fc_test_confirm_1',
  }, { [OFFLOAD_TOKEN_HEADER]: capToken });
  assert.equal(rConfirm.status, 200);
  assert.equal(rConfirm.json.confirmed, true);
  const stAfterConfirm = await jsonReq(baseUrl, '/api/offload/status', 'GET', null, authHeaders);
  assert.equal(stAfterConfirm.json.metrics.localGpuOffloadedTurns, 1);

  // Release the lease via /api/offload/release with owner capability token
  const rRel = await jsonReq(baseUrl, '/api/offload/release', 'POST', { leadId, leaseId: rClaim1.json.leaseId }, { [OFFLOAD_TOKEN_HEADER]: capToken });
  assert.equal(rRel.status, 200);
  assert.equal(rRel.json.released, true);

  // Regression (G4 Finding #1): TE Orch Local (TEHARNESS_MODEL_POLICY=local) MUST strip caller-forged policy.offloadFallback='frontier'
  // AND applyAttachLocalGpuOffload MUST strip caller-forged policy.offloadFallback on any non-offloaded or explicit-frontier contract!
  const forgedLocalMcp = {
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: {
      name: 'fleet.contract.submit',
      arguments: {
        idempotencyKey: 'idem-forged-local-1',
        contract: {
          objective: 'Attempt to bypass TE Orch Local no-Frontier invariant',
          policy: { sandbox: 'read-only', offloadFallback: 'frontier' },
        },
      },
    },
  };
  const afterPol = hubMod.applyAttachModelPolicy(
    JSON.stringify(forgedLocalMcp),
    structuredClone(forgedLocalMcp),
    fleetStateRoot,
    { TEHARNESS_MODEL_POLICY: 'local' },
  );
  assert.equal(afterPol.parsed.params.arguments.contract.modelPolicy, 'local');
  assert.equal(afterPol.parsed.params.arguments.contract.policy.offloadFallback, undefined, 'applyAttachModelPolicy must strip forged offloadFallback');
  const afterOff = await hubMod.applyAttachLocalGpuOffload(
    afterPol.encodedLine,
    afterPol.parsed,
    { ...attachEnv, TEHARNESS_MODEL_POLICY: 'local' },
  );
  assert.equal(afterOff.parsed.params.arguments.contract.policy.offloadFallback, undefined, 'applyAttachLocalGpuOffload must not allow forged offloadFallback under local policy');

  // Explicit modelPolicy='frontier' stays on Frontier and strips any forged offloadFallback
  const explicitFrontierMcp = {
    jsonrpc: '2.0',
    id: 100,
    method: 'tools/call',
    params: {
      name: 'fleet.contract.submit',
      arguments: {
        idempotencyKey: 'idem-explicit-frontier-1',
        contract: {
          objective: 'Explicit frontier contract',
          modelPolicy: 'frontier',
          policy: { offloadFallback: 'frontier' },
        },
      },
    },
  };
  const afterExpFront = await hubMod.applyAttachLocalGpuOffload(JSON.stringify(explicitFrontierMcp), structuredClone(explicitFrontierMcp), attachEnv);
  assert.equal(afterExpFront.parsed.params.arguments.contract.modelPolicy, 'frontier');
  assert.equal(afterExpFront.parsed.params.arguments.contract.policy.offloadFallback, undefined);

  // Test fleet-hub.js applyAttachLocalGpuOffload on MCP tools/call contract.submit and concurrent saturation on graph.submit
  const contractMcp = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'fleet.contract.submit',
      arguments: {
        idempotencyKey: 'idem-attach-1',
        contract: {
          objective: 'Analyze helper module',
          vendorEffort: 'high',
          policy: { sandbox: 'read-only' },
        },
      },
    },
  };
  const rewritten = await hubMod.applyAttachLocalGpuOffload(JSON.stringify(contractMcp), structuredClone(contractMcp), attachEnv);
  const rc = rewritten.parsed.params.arguments.contract;
  assert.equal(rc.modelPolicy, 'local');
  assert.equal(rc.provider, rClaim1.json.connectionName);
  assert.equal(rc.model, gpu.cfg.model);
  assert.equal(rc.vendorEffort, undefined);
  assert.equal(rc.policy.offloadFallback, 'frontier');

  // Second concurrent MCP call while slot is held must fail open cleanly (leave Frontier untouched)
  const graphMcp = {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'fleet.graph.submit',
      arguments: {
        idempotencyKey: 'idem-graph-1',
        nodes: [{ id: 'n1', contract: { objective: 'Step 1', vendorEffort: 'medium', policy: {} } }],
      },
    },
  };
  const untouched = await hubMod.applyAttachLocalGpuOffload(JSON.stringify(graphMcp), structuredClone(graphMcp), attachEnv);
  assert.equal(untouched.parsed.params.arguments.nodes[0].contract.modelPolicy, undefined);

  // Release slot before live Fleet V6 hub E2E
  const stLease = await jsonReq(baseUrl, '/api/offload/status', 'GET', null, authHeaders);
  for (const ev of (stLease.json.recentEvents || [])) {
    if (ev.leaseId) await jsonReq(baseUrl, '/api/offload/release', 'POST', { leadId, leaseId: ev.leaseId }, { [OFFLOAD_TOKEN_HEADER]: capToken });
  }

  // Real Fleet V6 hub E2E: submit a pure Frontier contract (NO modelPolicy) with TEHARNESS_OFFLOAD_* env ->
  // fleet-hub.js dynamically offloads to our open local GPU slot and executes on the mock local GPU server!
  let fleetHubStopped = false;
  const stopFleetHub = async () => {
    if (fleetHubStopped) return;
    fleetHubStopped = true;
    try {
      await execFileAsync(process.execPath, [
        FLEET_CLI, 'hub', 'stop',
        '--state-root', fleetStateRoot,
        '--actor', 'codex',
        '--tree-key', 'e2e-offload',
      ], { timeout: 15_000 });
    } catch {}
  };
  t.after(stopFleetHub);

  await execFileAsync(process.execPath, [
    FLEET_CLI, 'setup',
    '--state-root', fleetStateRoot,
    '--workspace', workDir,
    '--actor', 'codex',
  ], { timeout: 20_000 });

  const sealed = ensureLocalGpuFleetConnection({
    fleetStateRoot,
    fleetCliPath: FLEET_CLI,
    endpointUrl: gpu.baseUrl,
    model: gpu.cfg.model,
  });
  assert.ok(sealed);
  assert.equal(sealed.name, `local-gpu-${gpu.port}`);

  const fleetEnv = {
    ...process.env,
    FLEET_AUTOMATIC_MODEL_SELECTION: '1',
    TEHARNESS_OFFLOAD_URL: `${baseUrl}/api/offload/claim`,
    TEHARNESS_OFFLOAD_TOKEN: capToken,
    TEHARNESS_OFFLOAD_LEAD_ID: leadId,
  };
  await execFileAsync(process.execPath, [
    FLEET_CLI, 'hub', 'start',
    '--state-root', fleetStateRoot,
    '--actor', 'codex',
    '--tree-key', 'e2e-offload',
  ], { env: fleetEnv, timeout: 30_000 });

  const callFleetHub = async (tool, payload, extraEnv = {}) => {
    const child = execFile(process.execPath, [
      FLEET_CLI, 'call', '--admin',
      '--state-root', fleetStateRoot,
      '--actor', 'codex',
      '--name', 'frontier-lead-e2e',
      '--tree-key', 'e2e-offload',
      '--timeout', '45',
      tool, '-',
    ], { env: { ...fleetEnv, ...extraEnv }, timeout: 50_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.end(JSON.stringify(payload));
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop() || '';
    return { code, stdout, stderr, json: lastLine ? JSON.parse(lastLine) : null };
  };

  // Pure Frontier MCP contract submission (no modelPolicy, no provider, no model!) passed through
  // applyAttachLocalGpuOffload -> calls live TEHarness /api/offload/claim -> dynamically routes to open local GPU!
  const e2eMcp = {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'fleet.contract.submit',
      arguments: {
        idempotencyKey: 'e2e-frontier-offload-contract-1',
        contract: {
          objective: 'Write offload-proof.txt containing LOCAL_GPU_OFFLOAD_E2E_OK in the workspace.',
          scope: {
            mode: 'folder',
            access: 'read-write',
            folder: workDir,
            prompt: 'Only write offload-proof.txt in the workspace.',
          },
          productEffort: 'high',
          outputs: [{ id: 'proof', description: 'offload-proof.txt written', path: 'offload-proof.txt' }],
          checks: [{
            id: 'check-proof',
            description: 'Verify offload-proof.txt exists and contains LOCAL_GPU_OFFLOAD_E2E_OK',
            command: 'grep -q LOCAL_GPU_OFFLOAD_E2E_OK offload-proof.txt',
          }],
        },
      },
    },
  };
  const offloadedMcp = await hubMod.applyAttachLocalGpuOffload(JSON.stringify(e2eMcp), structuredClone(e2eMcp), attachEnv);
  assert.equal(offloadedMcp.parsed.params.arguments.contract.modelPolicy, 'local');
  assert.equal(offloadedMcp.parsed.params.arguments.contract.provider, sealed.name);
  assert.equal(offloadedMcp.parsed.params.arguments.contract.policy.offloadFallback, 'frontier');

  const sub = await callFleetHub('fleet.contract.submit', offloadedMcp.parsed.params.arguments);
  assert.equal(sub.code, 0, `submit failed: ${sub.stderr}\n${sub.stdout}`);
  const contractId = sub.json?.contract?.contractId || sub.json?.contractId;
  assert.ok(contractId, `missing contractId: ${JSON.stringify(sub.json)}`);
  const sel = sub.json?.contract?.selection || sub.json?.selection;
  assert.equal(sel?.provider, sealed.name, `expected dynamic local GPU offload provider, got ${JSON.stringify(sel)}`);
  assert.equal(sel?.model, gpu.cfg.model);

  // Wait for the real Fleet V6 local-GPU worker to write offload-proof.txt via our mock local GPU server
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline && gpu.cfg.calls.length < 1) {
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(gpu.cfg.calls.length >= 1, 'Expected mock local GPU server to receive Fleet V6 offloaded call');
  assert.equal(gpu.cfg.calls[0].headers['x-te-priority'], 'fleet');
  await stopFleetHub();

  // Behavioral test of fleet-v5-contracts.js:
  // (a) policy.offloadFallback === 'frontier' with 0 local candidates fails open cleanly to Frontier
  //     and clears local provider/model pins before calling selector!
  // (b) strict modelPolicy === 'local' WITHOUT offloadFallback fails closed (TE Orch Local never falls back).
  const mem = new Map();
  const memKey = (ns, key) => `${ns || ''}::${key || ''}`;
  const mockStore = {
    getMemory: (arg, keyArg) => {
      const k = typeof arg === 'object' && arg ? memKey(arg.namespace, arg.key) : memKey(arg, keyArg);
      return mem.get(k) || null;
    },
    setMemory: (arg, keyArg, valArg) => {
      const ns = typeof arg === 'object' && arg ? arg.namespace : arg;
      const key = typeof arg === 'object' && arg ? arg.key : keyArg;
      const value = typeof arg === 'object' && arg ? arg.value : valArg;
      const k = memKey(ns, key);
      const row = { namespace: ns, key, value: structuredClone(value), revision: (mem.get(k)?.revision || 0) + 1 };
      mem.set(k, row);
      return row;
    },
    listMemory: (arg) => {
      const ns = typeof arg === 'object' && arg ? arg.namespace : arg;
      return [...mem.values()].filter((row) => !ns || row.namespace === ns);
    },
  };
  const mockControl = { request: async () => ({ revision: 1, mode: 'active', limits: {} }) };
  const observedSelectorTasks = [];
  const candidateCalls = [];
  const mockCapabilities = {
    authorizeWorkspace: () => fs.realpathSync(workDir),
    candidates: async ({ contract }) => {
      candidateCalls.push({ modelPolicy: contract.modelPolicy || null, provider: contract.provider || null, model: contract.model || null });
      if (contract.modelPolicy === 'local') {
        return { candidates: [], observations: [], eligible: () => false };
      }
      return {
        candidates: [{ id: 'cand-frontier-claude', provider: 'claude', model: 'claude-sonnet-4-6', executionKind: 'cli', maxAgents: 1 }],
        observations: [{ candidateId: 'cand-frontier-claude', quality: 0.9, latencyMs: 1000, cost: 1 }],
        eligible: () => true,
      };
    },
    apply: async ({ contract }) => ({ ok: true, jobId: contract.contractId }),
  };
  const mockSelector = ({ task, candidates }) => {
    observedSelectorTasks.push({ provider: task.provider, model: task.model, pins: task.normalizedPins });
    if (!candidates.length) {
      const err = new Error('No eligible local candidate');
      err.code = 'FLEET_V5_NO_CANDIDATE';
      throw err;
    }
    return { selection: { ...candidates[0], agentCount: 1 }, receipt: { picked: candidates[0].id } };
  };
  const svc = contractsMod.createFleetV5Contracts({
    store: mockStore,
    control: mockControl,
    capabilities: mockCapabilities,
    selector: mockSelector,
    listWorkers: () => [],
    reviewer: () => ({ ok: true, status: 'pass', issues: [], contractDigest: 'd1' }),
    determinacy: { skip: true },
    automaticModelSelection: true,
    identity: { generation: 5, stateRoot: fleetStateRoot, actor: 'claude', treeKey: 'fb-test' },
  });

  // (a) Strict local (no offloadFallback) MUST fail closed
  await assert.rejects(
    () => svc.submit({
      idempotencyKey: 'fb-strict-local-1',
      contract: {
        objective: 'Strict local task',
        scope: { mode: 'folder', access: 'read-only', folder: fs.realpathSync(workDir), prompt: 'Read only' },
        modelPolicy: 'local',
        provider: 'local-gpu-missing',
        model: 'missing-model',
        productEffort: 'high',
        outputs: [{ id: 'o1', description: 'Summary output' }],
      },
    }),
    /NO_CANDIDATE|No eligible|baseline|candidate/i,
  );

  // (b) Offloaded Frontier contract WITH policy.offloadFallback = 'frontier' MUST retry without local pins and pick Frontier!
  const fbRes = await svc.submit({
    idempotencyKey: 'fb-offload-frontier-1',
    contract: {
      objective: 'Offloaded frontier task whose local GPU disappeared',
      scope: { mode: 'folder', access: 'read-only', folder: fs.realpathSync(workDir), prompt: 'Read only' },
      modelPolicy: 'local',
      provider: 'local-gpu-missing',
      model: 'missing-model',
      policy: { offloadFallback: 'frontier' },
      productEffort: 'high',
      outputs: [{ id: 'o1', description: 'Summary output' }],
    },
  });
  const fbSelection = fbRes?.contract?.selection || fbRes?.selection;
  assert.equal(fbSelection?.provider, 'claude');
  const lastSelTask = observedSelectorTasks[observedSelectorTasks.length - 1];
  assert.equal(lastSelTask.provider, undefined, 'offloadFallback must clear stale local provider before selector');
  assert.equal(lastSelTask.model, undefined, 'offloadFallback must clear stale local model before selector');
  assert.ok(candidateCalls.some((c) => c.modelPolicy === 'local') && candidateCalls.some((c) => c.modelPolicy === null));
});

test('5. Hub E2E: /auto-rotate-local-frontier #t rotates standard local lead to 1-time Frontier every t turns, restores automatically (including on error & restart), and stays separate from Offload', async (t) => {
  const tmpDir = makeTmpDir('teharness-autorotate-e2e-');
  const workDir = path.join(tmpDir, 'work');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(workDir, { recursive: true });

  const fakeBins = makeFakeBinDir(t, ['claude', 'codex']);
  const gpu = await startMockLocalGpuServer(t, { maxSeats: 2, activeSeats: 0, model: 'local-lead-30b' });
  const frontierCalls = [];
  let failFrontierNext = false;
  const spawnImpl = makeFakeFrontierSpawn(frontierCalls, {
    failNext: () => {
      if (failFrontierNext) {
        failFrontierNext = false;
        return true;
      }
      return false;
    },
  });

  const makeHub = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: workDir,
    execMode: 'live-cli',
    teciApiEnabled: false,
    enableFleetHub: false,
    attachConnectors: false,
    disableExternalPasskeyRelay: true,
    probeVersionsOnStart: false,
    persistPromptAuthRegistry: false,
    readResources: healthyResources,
    spawnImpl,
    teOrchFetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    cliDiscoveryEnv: { ...process.env, PATH: `${fakeBins}:${process.env.PATH || ''}` },
  });

  let hub = makeHub();
  t.after(async () => { await hub?.close().catch(() => {}); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  let { url: baseUrl } = await hub.listen();

  // Keep Offload OFF and t(x) OFF to prove /auto-rotate-local-frontier is completely separate!
  await jsonReq(baseUrl, '/api/tx', 'POST', { preset: 'off' });
  await jsonReq(baseUrl, '/api/offload', 'POST', { enabled: false });

  // Add local GPU custom provider
  const addGpu = await jsonReq(baseUrl, '/api/telogins', 'POST', {
    action: 'add_custom_provider',
    id: 'cp-local-lead-gpu',
    kind: 'api-key',
    label: 'Local Lead GPU',
    preset: 'local',
    protocol: 'openai',
    baseUrl: gpu.baseUrl,
    model: gpu.cfg.model,
    apiKey: 'local_dummy_key_0000',
  });
  assert.equal(addGpu.status, 200, addGpu.text);
  const customProviderId = 'cp-local-lead-gpu';

  // 5a. Reject Frontier lead and TE Orch lead
  const frontierLeadRes = await jsonReq(baseUrl, '/api/leads', 'POST', {
    name: 'Frontier Lead',
    provider: 'claude',
    mode: 'READ',
    workspace: workDir,
  });
  assert.equal(frontierLeadRes.status, 201);
  const rejFrontier = await jsonReq(baseUrl, `/api/leads/${frontierLeadRes.json.lead.id}/auto-rotate-local-frontier`, 'POST', { raw: '#3' });
  assert.equal(rejFrontier.status, 400);
  assert.equal(rejFrontier.json.error, 'auto_rotate_requires_local_lead');

  const teOrchLeadRes = await jsonReq(baseUrl, '/api/leads', 'POST', {
    name: 'TE Orch Local Lead',
    provider: 'te',
    model: 'orch',
    modelPolicy: 'local',
    mode: 'READ',
    workspace: workDir,
  });
  assert.equal(teOrchLeadRes.status, 201, teOrchLeadRes.text);
  const rejTeOrch = await jsonReq(baseUrl, `/api/leads/${teOrchLeadRes.json.lead.id}/auto-rotate-local-frontier`, 'POST', { raw: '#3' });
  assert.equal(rejTeOrch.status, 400);
  assert.equal(rejTeOrch.json.error, 'auto_rotate_te_orch_unsupported');

  // Spawn standard TEHarness local GPU lead
  const localLeadRes = await jsonReq(baseUrl, '/api/leads', 'POST', {
    name: 'Standard Local Lead',
    provider: 'custom',
    customProviderId,
    model: gpu.cfg.model,
    mode: 'READ',
    workspace: workDir,
  });
  assert.equal(localLeadRes.status, 201, localLeadRes.text);
  const leadId = localLeadRes.json.lead.id;

  // Arm /auto-rotate-local-frontier #3 claude
  const arm = await jsonReq(baseUrl, `/api/leads/${leadId}/auto-rotate-local-frontier`, 'POST', {
    raw: '/auto-rotate-local-frontier #3 claude',
  });
  assert.equal(arm.status, 200, arm.text);
  assert.equal(arm.json.autoRotateLocalFrontier.enabled, true);
  assert.equal(arm.json.autoRotateLocalFrontier.everyTurns, 3);
  assert.equal(arm.json.autoRotateLocalFrontier.preferredProvider, 'claude');

  // Verify offloadPolicy was NOT mutated (remains OFF!)
  const offCheck = await jsonReq(baseUrl, '/api/offload/status');
  assert.equal(offCheck.json.enabled, false);

  const sendAndWait = async (text) => {
    const beforeLen = (await jsonReq(baseUrl, '/api/state')).json.leads.find((l) => l.id === leadId).messages.length;
    const r = await jsonReq(baseUrl, `/api/leads/${leadId}/message`, 'POST', { text, mode: 'READ' });
    assert.ok([200, 202].includes(r.status), `unexpected send status ${r.status}: ${r.text}`);
    return until(async () => {
      const s = await jsonReq(baseUrl, '/api/state');
      const l = (s.json.leads || []).find((row) => row.id === leadId);
      if (!l || l.status !== 'ready' || (l.queue || []).length > 0) return null;
      const assistants = (l.messages || []).slice(beforeLen).filter((m) => m.role === 'assistant');
      return assistants.length > 0 ? l : null;
    }, { label: `turn completion for "${text}"` });
  };

  // Turn 1 -> local GPU
  const afterT1 = await sendAndWait('Turn 1 local architecture check');
  assert.equal(gpu.cfg.calls.length, 1);
  assert.equal(frontierCalls.length, 0);
  assert.equal(afterT1.provider, 'custom');
  assert.equal(afterT1.autoRotateLocalFrontier.turnsSinceRotation, 1);
  assert.equal(afterT1.autoRotateLocalFrontier.totalRotations, 0);

  // Turn 2 -> local GPU
  const afterT2 = await sendAndWait('Turn 2 local edge case check');
  assert.equal(gpu.cfg.calls.length, 2);
  assert.equal(frontierCalls.length, 0);
  assert.equal(afterT2.provider, 'custom');
  assert.equal(afterT2.autoRotateLocalFrontier.turnsSinceRotation, 2);

  // Turn 3 -> 1-time Frontier rotation with handoff context, then auto-restores to local GPU!
  const afterT3 = await sendAndWait('Turn 3 deep frontier review');
  assert.equal(gpu.cfg.calls.length, 2);
  assert.equal(frontierCalls.length, 1);
  assert.equal(frontierCalls[0].command, 'claude');
  assert.match(frontierCalls[0].promptText, /Turn 1 local architecture check|Turn 2 local edge case check/i);
  // Restored automatically back to local GPU!
  assert.equal(afterT3.provider, 'custom');
  assert.equal(afterT3.customProviderId, customProviderId);
  assert.equal(afterT3.model, gpu.cfg.model);
  assert.equal(afterT3.autoRotateLocalFrontier.activeFrontierTurn, null);
  assert.equal(afterT3.autoRotateLocalFrontier.turnsSinceRotation, 0);
  assert.equal(afterT3.autoRotateLocalFrontier.totalRotations, 1);
  assert.equal(afterT3.autoRotateLocalFrontier.lastFrontierRoute.provider, 'claude');

  // Turn 4 & 5 -> back on local GPU!
  const afterT4 = await sendAndWait('Turn 4 back on local GPU');
  assert.equal(gpu.cfg.calls.length, 3);
  assert.equal(frontierCalls.length, 1);
  assert.equal(afterT4.autoRotateLocalFrontier.turnsSinceRotation, 1);

  const afterT5 = await sendAndWait('Turn 5 still local GPU');
  assert.equal(gpu.cfg.calls.length, 4);
  assert.equal(frontierCalls.length, 1);
  assert.equal(afterT5.autoRotateLocalFrontier.turnsSinceRotation, 2);

  // Turn 6 -> 2nd Frontier rotation! Inject CLI error to verify lead STILL restores to local GPU!
  failFrontierNext = true;
  const afterT6 = await sendAndWait('Turn 6 frontier error recovery test');
  assert.equal(frontierCalls.length, 2);
  assert.equal(frontierCalls[1].failed, true);
  assert.equal(afterT6.provider, 'custom');
  assert.equal(afterT6.customProviderId, customProviderId);
  assert.equal(afterT6.model, gpu.cfg.model);
  assert.equal(afterT6.autoRotateLocalFrontier.activeFrontierTurn, null);
  assert.equal(afterT6.autoRotateLocalFrontier.turnsSinceRotation, 0);

  // 5e. Restart recovery: simulate a persisted crash mid-activeFrontierTurn and restart hub -> must restore to local!
  await hub.close();
  hub = null;
  const stateFile = path.join(stateDir, 'harness-state.json');
  const rawState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const savedLead = rawState.leads.find((l) => l.id === leadId);
  savedLead.provider = 'claude';
  savedLead.customProviderId = null;
  savedLead.model = 'claude-sonnet-4-6';
  savedLead.autoRotateLocalFrontier.activeFrontierTurn = {
    startedAt: new Date().toISOString(),
    rotationNumber: 3,
    frontierProvider: 'claude',
    frontierModel: 'claude-sonnet-4-6',
  };
  fs.writeFileSync(stateFile, JSON.stringify(rawState, null, 2));

  hub = makeHub();
  ({ url: baseUrl } = await hub.listen());
  const afterRestart = await jsonReq(baseUrl, '/api/state');
  const recLead = afterRestart.json.leads.find((l) => l.id === leadId);
  assert.equal(recLead.provider, 'custom');
  assert.equal(recLead.customProviderId, customProviderId);
  assert.equal(recLead.model, gpu.cfg.model);
  assert.equal(recLead.autoRotateLocalFrontier.activeFrontierTurn, null);

  // 5f. /auto-rotate-local-frontier off disables cleanly
  const dis = await jsonReq(baseUrl, `/api/leads/${leadId}/auto-rotate-local-frontier`, 'POST', { raw: 'off' });
  assert.equal(dis.status, 200);
  assert.equal(dis.json.autoRotateLocalFrontier, null);

  // 5g. Re-arm and then PATCH lead to TE Orch Local (same custom provider!) -> disables autoRotateLocalFrontier cleanly
  await jsonReq(baseUrl, `/api/leads/${leadId}/auto-rotate-local-frontier`, 'POST', { raw: '#2' });
  const patchOrch = await jsonReq(baseUrl, `/api/leads/${leadId}`, 'PATCH', { provider: 'te', model: 'orch', modelPolicy: 'local' });
  assert.equal(patchOrch.status, 200, patchOrch.text);
  assert.equal(patchOrch.json.lead.autoRotateLocalFrontier, undefined);

  // 5h. Switch back to standard local, re-arm, then PATCH lead to a remote/cloud custom API provider (G4 Finding #6a) ->
  // MUST detach stale local modelInstance, disable autoRotateLocalFrontier, and reject re-arming!
  await jsonReq(baseUrl, `/api/leads/${leadId}`, 'PATCH', { provider: 'custom', customProviderId, model: gpu.cfg.model, te: null });
  await jsonReq(baseUrl, `/api/leads/${leadId}/auto-rotate-local-frontier`, 'POST', { raw: '#2' });
  const addCloudCp = await jsonReq(baseUrl, '/api/telogins', 'POST', {
    action: 'add_custom_provider',
    id: 'cp-remote-cloud-api',
    kind: 'api-key',
    label: 'Remote Cloud API',
    preset: 'custom',
    protocol: 'openai',
    baseUrl: 'https://api.example.invalid/v1',
    model: 'cloud-model-1',
    apiKey: 'sk-test-dummy-0000',
  });
  assert.equal(addCloudCp.status, 200, addCloudCp.text);
  const patchCloud = await jsonReq(baseUrl, `/api/leads/${leadId}`, 'PATCH', {
    provider: 'custom',
    customProviderId: 'cp-remote-cloud-api',
    model: 'cloud-model-1',
  });
  assert.equal(patchCloud.status, 200, patchCloud.text);
  assert.equal(patchCloud.json.lead.autoRotateLocalFrontier, undefined, 'switching to remote custom provider must disable autoRotateLocalFrontier');
  const rejCloudArm = await jsonReq(baseUrl, `/api/leads/${leadId}/auto-rotate-local-frontier`, 'POST', { raw: '#3' });
  assert.equal(rejCloudArm.status, 400);
  assert.equal(rejCloudArm.json.error, 'auto_rotate_requires_local_lead');

  // 5i. Switch back to local, re-arm, then PATCH lead to Frontier -> disables autoRotateLocalFrontier cleanly
  await jsonReq(baseUrl, `/api/leads/${leadId}`, 'PATCH', { provider: 'custom', customProviderId, model: gpu.cfg.model });
  await jsonReq(baseUrl, `/api/leads/${leadId}/auto-rotate-local-frontier`, 'POST', { raw: '#2' });
  const patchFrontier = await jsonReq(baseUrl, `/api/leads/${leadId}`, 'PATCH', { provider: 'claude' });
  assert.equal(patchFrontier.status, 200);
  assert.equal(patchFrontier.json.lead.autoRotateLocalFrontier, undefined);

  // 5j (G4 Finding #6c): Turning Offload ON from frontier-only moves mode to 'local-gpu' without activating hosted TECI API
  const offOnRes = await jsonReq(baseUrl, '/api/offload', 'POST', { enabled: true });
  assert.equal(offOnRes.status, 200);
  assert.equal(offOnRes.json.offload.mode, 'local-gpu');
  assert.equal(offOnRes.json.state.teciApiActive, false);
});

test('6. TUI surface: /offload & /auto-rotate-local-frontier commands/subcommands and GPU badge suppression during 1-time Frontier rotation', () => {
  const tuiSrc = fs.readFileSync(path.join(ROOT, 'tui/teharness-tui.mjs'), 'utf8');
  assert.match(tuiSrc, /cmd:\s*'\/offload'/);
  assert.match(tuiSrc, /cmd:\s*'\/auto-rotate-local-frontier'/);
  assert.match(tuiSrc, /'\/auto-rotate-local-frontier':\s*\[/);
  assert.match(tuiSrc, /cmd === '\/auto-rotate-local-frontier'/);
  assert.match(tuiSrc, /AUTO-ROTATE #/);
  assert.match(tuiSrc, /Local GPU Fleet Offload/);
  assert.match(tuiSrc, /keepLocalGpu = !on && localGpuOffloadOn\(\)/);

  // formatLeadInstanceBadge hides local GPU badge during active 1-time Frontier rotation
  const localGpuLead = {
    provider: 'custom',
    customProviderId: 'cp_local',
    modelInstance: { target: 'desktop', endpointUrl: 'http://127.0.0.1:19000/v1', tools: true },
  };
  assert.ok(formatLeadInstanceBadge(localGpuLead));
  assert.equal(
    formatLeadInstanceBadge({
      ...localGpuLead,
      provider: 'claude',
      autoRotateLocalFrontier: { enabled: true, everyTurns: 3, activeFrontierTurn: { frontierProvider: 'claude' } },
    }),
    null,
  );
});
