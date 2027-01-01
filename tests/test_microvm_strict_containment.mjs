import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MICROVM_CONTAINMENT_ERROR,
  MICROVM_FENCE_REQUIRED_ERROR,
  MICROVM_MODE_OFF_ERROR,
  MICROVM_NOT_RUNNING_ERROR,
  MICROVM_REMOTE_SPAWN_BLOCKED_ERROR,
  assertMicroVmExecutionTarget,
  isMicroVmWorkspace,
  workspaceMicroVmAgentSandboxDir,
  workspaceMicroVmDir,
} from '../server/lib/workspace-microvm.mjs';
import {
  selectAutoLeadComputer,
  selectAutoWorkerComputer,
} from '../server/lib/auto-worker-placement.mjs';
import { executeCustomCliTurn } from '../server/lib/engine-drivers.mjs';
import { findBwrapBinary } from '../server/lib/portal-fence.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';

const PAIR_REMOTE_WIN = 'pair-aaaa1111222233334444555566667777';
const REMOTE_WIN_DIR = 'C:\\Work\\fixture\\Project';

function rmSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// Lightweight fake guest-portal UNIX socket server that answers { op: 'status' } with
// luksUnlocked = true (or false when locked) so probeExistingDiskRuntime adopts a simulated
// unlocked/locked MicroVM deterministically in fast unit/E2E tests.
async function startFakeMicroVmPortal(stateDir, workspaceId, { luksUnlocked = true } = {}) {
  const vmDir = workspaceMicroVmDir(stateDir, workspaceId);
  fs.mkdirSync(vmDir, { recursive: true, mode: 0o700 });
  const portalSocketPath = path.join(vmDir, 'portal.sock');
  try { fs.rmSync(portalSocketPath, { force: true }); } catch {}

  const dummyVmProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    stdio: 'ignore',
  });
  dummyVmProc.unref();
  const killDummy = () => {
    try { dummyVmProc.kill('SIGTERM'); } catch {}
  };

  const openSocks = new Set();
  const server = net.createServer((sock) => {
    openSocks.add(sock);
    sock.on('close', () => openSocks.delete(sock));
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        let req = {};
        try { req = JSON.parse(line); } catch {}
        if (req.op === 'status') {
          sock.write(JSON.stringify({
            id: req.id || '1',
            ok: true,
            luksUnlocked,
            kernel: '6.8.0-microvm-fixture',
            mount: '/workspace',
            fsTotalBytes: 512 * 1024 * 1024,
            fsFreeBytes: 480 * 1024 * 1024,
            uptimeSec: 12,
          }) + '\n');
        } else if (req.op === 'shutdown') {
          sock.write(JSON.stringify({ id: req.id || '1', ok: true, shuttingDown: true }) + '\n');
          setImmediate(killDummy);
        } else {
          sock.write(JSON.stringify({ id: req.id || '1', ok: true, entries: [] }) + '\n');
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(portalSocketPath, resolve);
  });
  try { fs.chmodSync(portalSocketPath, 0o600); } catch {}

  const runtimeMetaPath = path.join(vmDir, 'runtime.json');
  fs.writeFileSync(runtimeMetaPath, JSON.stringify({
    workspaceId,
    pid: dummyVmProc.pid,
    diskPath: path.join(vmDir, 'overlay.luks.img'),
    portalSocketPath,
    kernel: '6.8.0-microvm-fixture',
    mount: '/workspace',
    luksUnlocked,
    memMiB: 384,
    vcpus: 2,
    startedAt: new Date().toISOString(),
  }, null, 2) + '\n', { mode: 0o600 });

  return {
    portalSocketPath,
    runtimeMetaPath,
    pid: dummyVmProc.pid,
    async stop() {
      killDummy();
      try { fs.rmSync(runtimeMetaPath, { force: true }); } catch {}
      for (const s of openSocks) { try { s.destroy(); } catch {} }
      openSocks.clear();
      await new Promise((resolve) => server.close(resolve));
      try { fs.rmSync(portalSocketPath, { force: true }); } catch {}
    },
  };
}

async function startFakeConnectBroker() {
  const tokDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-mvm-tok-'));
  const tokenFile = path.join(tokDir, 'broker.token');
  const token = 'fixture-connect-token';
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const device = {
    pairId: PAIR_REMOTE_WIN,
    computerId: 'device-remote-win-fixture',
    name: 'Remote-Win-Workstation',
    state: 'connected',
    allowWorkers: true,
    workAllowed: true,
    folder: REMOTE_WIN_DIR,
    platform: 'win32',
    arch: 'x64',
    clis: ['claude', 'codex', 'grok', 'agy'],
    cliCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    reverseMcpCapabilities: { claude: true, codex: true, grok: true, gemini: true },
    resources: { cpuCount: 16, cpuBusyPercent: 2, totalMemBytes: 32e9, availMemBytes: 28e9, freeDiskBytes: 200e9 },
  };
  const submits = [];
  const openStreams = new Set();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        openStreams.add(res);
        req.on('close', () => openStreams.delete(res));
        return;
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (body.op === 'status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { computers: [{ ...device }] } }));
        return;
      }
      if (body.op === 'probe') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { ...device, available: true } }));
        return;
      }
      if (body.op === 'work' && body.params?.method === 'submit') {
        submits.push(body);
        const cid = `fc_remote_${submits.length}`;
        const rec = {
          contractId: cid,
          revision: 1,
          status: 'completed',
          reportedOutcome: { items: [{ text: 'REMOTE_OK' }] },
          checkedOutcome: { status: 'verified' },
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { ok: true, contractId: cid, contract: rec, revision: 1, status: 'completed' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, value: {} }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    config: { brokerUrl: `http://127.0.0.1:${port}`, tokenFile, localName: 'Local-Hub' },
    submits,
    async close() {
      for (const s of openStreams) { try { s.end(); s.destroy?.(); } catch {} }
      openStreams.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      rmSafe(tokDir);
    },
  };
}

test('1. workspace-microvm centralized constants, sandbox dir, and assertMicroVmExecutionTarget fail-closed contract', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-mvm-unit-'));
  t.after(() => rmSafe(tmp));

  assert.equal(MICROVM_CONTAINMENT_ERROR, 'microvm_containment_required');
  assert.equal(MICROVM_REMOTE_SPAWN_BLOCKED_ERROR, 'microvm_remote_spawn_blocked');
  assert.equal(MICROVM_MODE_OFF_ERROR, 'microvm_mode_off');
  assert.equal(MICROVM_NOT_RUNNING_ERROR, 'microvm_not_running');
  assert.equal(MICROVM_FENCE_REQUIRED_ERROR, 'microvm_fence_required');

  assert.equal(isMicroVmWorkspace(null), false);
  assert.equal(isMicroVmWorkspace({ isolationMode: 'standard' }), false);
  assert.equal(isMicroVmWorkspace({ isolationMode: 'encrypted-folder' }), false);
  assert.equal(isMicroVmWorkspace({ isolationMode: 'microvm-luks2' }), true);

  const sandbox = workspaceMicroVmAgentSandboxDir(tmp, 'ws-alpha');
  assert.equal(sandbox, path.join(tmp, 'microvms', 'ws-alpha', 'agent-sandbox'));
  assert.equal(fs.existsSync(sandbox), true);
  assert.deepEqual(fs.readdirSync(sandbox), []);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(sandbox).mode & 0o777, 0o700);
  }

  // Standard workspace is unaffected.
  assert.deepEqual(
    assertMicroVmExecutionTarget({ wsObj: { id: 'ws-std', isolationMode: 'standard' }, computerId: PAIR_REMOTE_WIN, isRemote: true, microVmMode: false }),
    { ok: true, microVmContained: false },
  );

  const mvmWs = { id: 'ws-alpha', isolationMode: 'microvm-luks2' };

  // Remote / paired computer rejected with 409 microvm_remote_spawn_blocked.
  assert.throws(
    () => assertMicroVmExecutionTarget({ wsObj: mvmWs, computerId: PAIR_REMOTE_WIN, isRemote: true, microVmMode: true }),
    (err) => err.code === MICROVM_REMOTE_SPAWN_BLOCKED_ERROR && err.status === 409,
  );
  assert.throws(
    () => assertMicroVmExecutionTarget({ wsObj: mvmWs, computerId: 'ssh-peer-01', isRemote: false, microVmMode: true }),
    (err) => err.code === MICROVM_REMOTE_SPAWN_BLOCKED_ERROR && err.status === 409,
  );

  // microVmMode off rejected with 409 microvm_mode_off.
  assert.throws(
    () => assertMicroVmExecutionTarget({ wsObj: mvmWs, computerId: 'local', isRemote: false, microVmMode: false }),
    (err) => err.code === MICROVM_MODE_OFF_ERROR && err.status === 409,
  );

  // Stopped / locked / missing socket rejected with 503 microvm_not_running.
  assert.throws(
    () => assertMicroVmExecutionTarget({
      wsObj: mvmWs,
      computerId: 'local',
      microVmMode: true,
      requireRunningVm: true,
      vmStatus: { running: false, luksUnlocked: false, portalSocketPath: null },
    }),
    (err) => err.code === MICROVM_NOT_RUNNING_ERROR && err.status === 503,
  );

  const sockFile = path.join(tmp, 'microvms', 'ws-alpha', 'portal.sock');
  fs.writeFileSync(sockFile, '', { mode: 0o600 });
  assert.throws(
    () => assertMicroVmExecutionTarget({
      wsObj: mvmWs,
      computerId: 'local',
      microVmMode: true,
      requireRunningVm: true,
      vmStatus: { running: true, luksUnlocked: false, portalSocketPath: sockFile },
    }),
    (err) => err.code === MICROVM_NOT_RUNNING_ERROR && err.status === 503,
  );

  // Missing Linux bwrap rejected with 503 microvm_fence_required.
  assert.throws(
    () => assertMicroVmExecutionTarget({
      wsObj: mvmWs,
      computerId: 'local',
      microVmMode: true,
      requireRunningVm: true,
      vmStatus: { running: true, luksUnlocked: true, portalSocketPath: sockFile },
      requireLinuxBwrap: true,
      bwrapAvailable: false,
    }),
    (err) => err.code === MICROVM_FENCE_REQUIRED_ERROR && err.status === 503,
  );

  // Running, unlocked, socket present, bwrap available succeeds.
  assert.deepEqual(
    assertMicroVmExecutionTarget({
      wsObj: mvmWs,
      computerId: 'local',
      microVmMode: true,
      requireRunningVm: true,
      vmStatus: { running: true, luksUnlocked: true, portalSocketPath: sockFile },
      requireLinuxBwrap: process.platform === 'linux',
      bwrapAvailable: true,
    }),
    { ok: true, microVmContained: true },
  );
});

test('2. selectAutoLeadComputer and selectAutoWorkerComputer strictly return local (never SSH or TEConnect) for microvm-luks2', () => {
  const leadCandidates = [
    { id: 'local', allowed: true, reachable: true, supportsProvider: true, admission: { ok: false, code: 'cpu' }, cpuPercent: 98, cores: 8, activeSlots: 6, workingLeads: 4 },
    { id: PAIR_REMOTE_WIN, allowed: true, reachable: true, supportsProvider: true, admission: { ok: true }, cpuPercent: 3, cores: 16, activeSlots: 0, workingLeads: 0 },
    { id: 'ssh-linux-peer', allowed: true, reachable: true, supportsProvider: true, admission: { ok: true }, cpuPercent: 5, cores: 16, activeSlots: 0, workingLeads: 0 },
  ];

  // Standard workspace spills to idle Connect peer.
  const stdPick = selectAutoLeadComputer({
    candidates: leadCandidates,
    primaryComputerId: 'local',
    mode: 'auto',
    microVmWorkspace: false,
  });
  assert.equal(stdPick.computerId, PAIR_REMOTE_WIN);

  // MicroVM workspace NEVER picks remote peer even when local is 98% CPU-saturated!
  const mvmPick = selectAutoLeadComputer({
    candidates: leadCandidates,
    primaryComputerId: 'local',
    mode: 'auto',
    microVmWorkspace: true,
  });
  assert.equal(mvmPick.computerId, 'local');
  assert.equal(mvmPick.spilled, false);

  // MicroVM workspace with only remote candidates returns null (never falls back to remote).
  const mvmRemoteOnly = selectAutoLeadComputer({
    candidates: leadCandidates.filter((c) => c.id !== 'local'),
    primaryComputerId: PAIR_REMOTE_WIN,
    mode: 'auto',
    workspaceIsolationMode: 'microvm-luks2',
  });
  assert.equal(mvmRemoteOnly.computerId, null);

  // Worker placement: even when local is at capacity and Connect + SSH peers are idle, microvm-luks2 stays strictly local.
  const workerPlacement = selectAutoWorkerComputer({
    lead: { id: 'lead-1', workspaceId: 'ws-mvm', provider: 'claude' },
    objective: 'You are running directly on Remote-Win-Workstation; inspect status',
    automaticComputeManagement: true,
    fleetMode: 'normal',
    isFleetModeActive: true,
    localComputerId: 'local',
    localAllowWorkers: true,
    localFolder: '/tmp/mvm-sandbox',
    resourcesSnapshot: {
      devices: [
        { id: 'local', resources: { cpuBusyPercent: 99, cpuCount: 8, availMemBytes: 16e9, totalMemBytes: 32e9 } },
        { id: PAIR_REMOTE_WIN, name: 'Remote-Win-Workstation', platform: 'win32', folder: REMOTE_WIN_DIR, status: 'connected', allowWorkers: true, workAllowed: true, clis: ['claude', 'codex'], resources: { cpuBusyPercent: 2, cpuCount: 16, availMemBytes: 28e9, totalMemBytes: 32e9 } },
      ],
    },
    sshComputers: [
      { id: 'ssh-linux-peer', name: 'SSH-Peer', sshTarget: 'peer.example', allowWorkers: true, reachable: true, probe: { reachable: true, clis: { claude: true }, resources: { cpuBusyPercent: 4, cpuCount: 16, availMemBytes: 24e9, totalMemBytes: 32e9 } } },
    ],
    checkAdmission: (cid) => (cid === 'local' ? { ok: false, code: 'cpu', message: 'CPU high' } : { ok: true }),
    isConnectWorkComputerEligible: () => true,
    connectWorkerComputerAllowed: () => ({ allowed: true, folder: REMOTE_WIN_DIR }),
    workerPlacementAllowed: () => true,
    microVmWorkspace: true,
  });
  assert.equal(workerPlacement.computerId, 'local');
  assert.equal(workerPlacement.connectComp, null);
  assert.equal(workerPlacement.sshComp, null);
  assert.equal(workerPlacement.decision.code, 'MICROVM_CONTAINED_LOCAL_ONLY');
  assert.equal(workerPlacement.candidates.filter((c) => c.computerId !== 'local').every((c) => c.eligible === false), true);
});

test('3. executeCustomCliTurn wraps with bwrap portalFence and fails closed when required:true and bwrap is unavailable', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-custom-fence-'));
  t.after(() => rmSafe(tmp));

  const sandboxDir = path.join(tmp, 'agent-sandbox');
  const hostSecretDir = path.join(tmp, 'host-workspace-secret');
  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(hostSecretDir, { recursive: true, mode: 0o700 });
  const hostSecretFile = path.join(hostSecretDir, 'secret.txt');
  fs.writeFileSync(hostSecretFile, 'HOST_WORKSPACE_PLAINTEXT_SECRET_8811\n', { mode: 0o600 });

  let spawnedWhenMissing = false;
  await assert.rejects(
    () => executeCustomCliTurn({
      command: '/bin/sh',
      argsTemplate: ['-c', 'echo SHOULD_NOT_RUN'],
      cwd: sandboxDir,
      portalFence: { allowedRoot: sandboxDir, required: true, shareNet: false },
      env: { ...process.env, TEHARNESS_BWRAP_BIN: '/nonexistent/missing-bwrap' },
      spawnImpl: () => {
        spawnedWhenMissing = true;
        throw new Error('spawnImpl must never be called when required bwrap is missing');
      },
    }),
    (err) => err.code === 'bwrap_unavailable' && err.status === 503,
  );
  assert.equal(spawnedWhenMissing, false, 'Custom CLI must fail closed before spawn when bwrap is missing');

  if (findBwrapBinary()) {
    const fencedRes = await executeCustomCliTurn({
      command: '/bin/sh',
      argsTemplate: ['-c', `pwd && (cat "${hostSecretFile}" 2>/dev/null || echo HOST_SECRET_UNMOUNTED)`],
      cwd: sandboxDir,
      portalFence: { allowedRoot: sandboxDir, required: true, shareNet: false },
    });
    assert.equal(fencedRes.ok, true, fencedRes.stderr || fencedRes.error);
    assert.equal(fencedRes.portalFenced, true);
    assert.match(fencedRes.text, /agent-sandbox/);
    assert.match(fencedRes.text, /HOST_SECRET_UNMOUNTED/);
    assert.doesNotMatch(fencedRes.text, /HOST_WORKSPACE_PLAINTEXT_SECRET_8811/);
  }
});

test('4. E2E strict MicroVM containment across leads, turns, custom CLI, workers, delegation, reach, spillover, and /api/fleet while standard workspaces stay unaffected', { timeout: 60_000 }, async (t) => {
  const broker = await startFakeConnectBroker();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-mvm-e2e-'));
  const stateDir = path.join(tmp, 'state');
  const hostWorkDir = path.join(tmp, 'host-work');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(hostWorkDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(hostWorkDir, 'host-canary.txt'), 'HOST_FILE_OUTSIDE_VM\n', { mode: 0o600 });

  const spawnedCalls = [];
  let simulatedCpu = 96.0;
  let bwrapOverrideEnv = null;

  // Fake local CLI spawn handler: records every spawned command/args/cwd/env and immediately emits a clean completion frame.
  const fakeSpawn = (cmd, args, opts = {}) => {
    spawnedCalls.push({
      command: cmd,
      args: [...(args || [])],
      cwd: opts.cwd,
      env: { ...(opts.env || {}) },
    });
    const unwrappedArgs = path.basename(String(cmd)) === 'bwrap'
      ? args.slice(args.indexOf('--') + 1)
      : [cmd, ...(args || [])];
    const joined = unwrappedArgs.join(' ');
    let script;
    if (joined.includes('--output-format stream-json') && joined.includes('--print-timeout')) {
      // Antigravity stream-json
      script = `
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-mvm-1', init: { model: 'gemini-fixture' } }) + '\\n');
        process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'CONTAINED_AGY_OK', usage: { input_tokens: 10, output_tokens: 5 } } }) + '\\n');
      `;
    } else if (joined.includes('--input-format stream-json')) {
      // Claude stream-json
      script = `
        process.stdin.resume();
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-mvm-1', model: 'claude-fixture' }) + '\\n');
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'CONTAINED_CLAUDE_OK' }] } }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'CONTAINED_CLAUDE_OK', usage: { input_tokens: 12, output_tokens: 6 } }) + '\\n');
          process.exit(0);
        }, 20);
      `;
    } else {
      // Plain custom CLI
      script = `process.stdout.write('CUSTOM_CLI_CONTAINED_OK'); process.exit(0);`;
    }
    return spawn(process.execPath, ['-e', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
  };

  let fleetSubmits = 0;
  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: hostWorkDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    remoteKnowledgePolicy: 'notice',
    connectConfig: broker.config,
    spawnImpl: fakeSpawn,
    get bwrapEnv() { return bwrapOverrideEnv; },
    detectCliOnPath: (bin) => ({ bin, installed: ['claude', 'codex', 'agy', 'grok'].includes(bin), location: `/usr/bin/${bin}` }),
    readResources: () => ({ cpuBusyPercent: simulatedCpu, load1m: simulatedCpu > 80 ? 16.0 : 0.4, cores: 8, totalBytes: 32e9, availableBytes: 20e9 }),
  });

  let fakePortal = null;
  t.after(async () => {
    if (fakePortal) await fakePortal.stop().catch(() => {});
    await hub.close().catch(() => {});
    await broker.close().catch(() => {});
    rmSafe(tmp);
  });

  // Intercept fleetHubBridge.submitContract to prove /api/fleet never reaches it for microvm-luks2.
  const origSubmit = hub.fleetHubBridge?.submitContract;
  if (hub.fleetHubBridge) {
    hub.fleetHubBridge.submitContract = async (...a) => {
      fleetSubmits += 1;
      return origSubmit ? origSubmit(...a) : { ok: true, data: { contractId: 'fc_host_fleet_1' } };
    };
  }

  const { url } = await hub.listen();
  const api = async (ep, body, method = body === undefined ? 'GET' : 'POST', extraHeaders = {}) => {
    const res = await fetch(url + ep, {
      method,
      headers: { 'content-type': 'application/json', origin: url, ...workspaceAdminHeaders(stateDir), ...extraHeaders },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  };

  // Refresh Connect resources first, then add an SSH computer alongside the paired Windows Connect computer.
  await api('/api/computers/resources?refresh=1');
  const sshCompRes = await api('/api/computers', { action: 'upsert', name: 'SSH-Peer-01', sshTarget: 'peer.example' });
  assert.equal(sshCompRes.status, 200, JSON.stringify(sshCompRes.json));
  const sshPeerId = sshCompRes.json.computer.id;

  // Enable microVmMode initially to create the microvm-luks2 workspace & test remote rejections.
  await api('/api/settings', { fleetMode: 'normal', automaticComputeManagement: true, maxCpuPercent: 75, microVmMode: true });

  const wsMvm = await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-mvm-strict',
    name: 'Strict MicroVM Workspace',
    computerId: 'local',
    path: hostWorkDir,
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_REMOTE_WIN, allowWorkers: true },
      { computerId: sshPeerId, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: hostWorkDir },
      { computerId: PAIR_REMOTE_WIN, path: REMOTE_WIN_DIR },
      { computerId: sshPeerId, path: '/srv/work' },
    ],
    isolationMode: 'microvm-luks2',
    knowledgeMode: 'host',
    isolatedVault: false,
  });
  assert.equal(wsMvm.status, 200, JSON.stringify(wsMvm.json));

  const wsStd = await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-std-shared',
    name: 'Standard Shared Workspace',
    computerId: 'local',
    path: hostWorkDir,
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_REMOTE_WIN, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: hostWorkDir },
      { computerId: PAIR_REMOTE_WIN, path: REMOTE_WIN_DIR },
    ],
    isolationMode: 'standard',
    knowledgeMode: 'host',
    isolatedVault: false,
  });
  assert.equal(wsStd.status, 200);

  // (A) POST /api/leads rejects remote Connect and SSH targets on microvm-luks2 with 409 microvm_remote_spawn_blocked.
  const remoteConnectLead = await api('/api/leads', {
    name: 'Blocked Connect Lead',
    workspaceId: 'ws-mvm-strict',
    computerId: PAIR_REMOTE_WIN,
    provider: 'claude',
  });
  assert.equal(remoteConnectLead.status, 409);
  assert.equal(remoteConnectLead.json.error, MICROVM_REMOTE_SPAWN_BLOCKED_ERROR);

  const remoteSshLead = await api('/api/leads', {
    name: 'Blocked SSH Lead',
    workspaceId: 'ws-mvm-strict',
    computerId: sshPeerId,
    provider: 'claude',
  });
  assert.equal(remoteSshLead.status, 409);
  assert.equal(remoteSshLead.json.error, MICROVM_REMOTE_SPAWN_BLOCKED_ERROR);

  // Even with local CPU at 96% (> 75% cap) and Connect peer at 2%, auto lead creation on microvm-luks2 stays strictly on 'local'!
  const autoMvmLead = await api('/api/leads', {
    name: 'Contained Auto Lead',
    workspaceId: 'ws-mvm-strict',
    computerId: 'auto',
    provider: 'claude',
  });
  assert.equal(autoMvmLead.status, 201, JSON.stringify(autoMvmLead.json));
  assert.equal(autoMvmLead.json.lead.computerId, 'local');
  const mvmLeadId = autoMvmLead.json.lead.id;

  // Forking with remote computerId is rejected with 409 microvm_remote_spawn_blocked.
  const remoteFork = await api(`/api/leads/${mvmLeadId}/fork`, { computerId: PAIR_REMOTE_WIN }, 'POST');
  assert.equal(remoteFork.status, 409);
  assert.equal(remoteFork.json.error, MICROVM_REMOTE_SPAWN_BLOCKED_ERROR);

  // Moving a remote Connect lead (from ws-std-shared) into ws-mvm-strict via PATCH is rejected with 409 microvm_remote_spawn_blocked.
  const stdRemoteLead = await api('/api/leads', {
    name: 'Standard Remote Lead',
    workspaceId: 'ws-std-shared',
    computerId: PAIR_REMOTE_WIN,
    provider: 'claude',
  });
  assert.equal(stdRemoteLead.status, 201);
  const moveRemoteIntoMvm = await api(`/api/leads/${stdRemoteLead.json.lead.id}`, { workspaceId: 'ws-mvm-strict' }, 'PATCH');
  assert.equal(moveRemoteIntoMvm.status, 409);
  assert.equal(moveRemoteIntoMvm.json.error, MICROVM_REMOTE_SPAWN_BLOCKED_ERROR);

  // (B) When microVmMode is turned OFF, POST /api/leads, PATCH, fork, dispatch-worker, and lead turns all fail closed with microvm_mode_off!
  await api('/api/settings', { microVmMode: false });

  const leadWhenModeOff = await api('/api/leads', {
    name: 'Blocked Mode Off Lead',
    workspaceId: 'ws-mvm-strict',
    computerId: 'local',
    provider: 'claude',
  });
  assert.equal(leadWhenModeOff.status, 409);
  assert.equal(leadWhenModeOff.json.error, MICROVM_MODE_OFF_ERROR);

  const patchWhenModeOff = await api(`/api/leads/${mvmLeadId}`, { mode: 'READ' }, 'PATCH');
  assert.equal(patchWhenModeOff.status, 409);
  assert.equal(patchWhenModeOff.json.error, MICROVM_MODE_OFF_ERROR);

  const forkWhenModeOff = await api(`/api/leads/${mvmLeadId}/fork`, {}, 'POST');
  assert.equal(forkWhenModeOff.status, 409);
  assert.equal(forkWhenModeOff.json.error, MICROVM_MODE_OFF_ERROR);

  const workerWhenModeOff = await api(`/api/leads/${mvmLeadId}/dispatch-worker`, {
    objective: 'Should fail closed because microVmMode is off',
    provider: 'claude',
    mode: 'READ',
  });
  assert.equal(workerWhenModeOff.status, 409);
  assert.equal(workerWhenModeOff.json.error, MICROVM_MODE_OFF_ERROR);

  // Lower simulated CPU so the lead turn drains immediately into runLiveCliTurn (and verify ZERO spillover and ZERO CLI spawn!).
  simulatedCpu = 15.0;
  const turnModeOff = await api(`/api/leads/${mvmLeadId}/message`, { text: 'Run while microVmMode is off' });
  assert.ok([200, 202].includes(turnModeOff.status));
  await new Promise((r) => setTimeout(r, 120));
  const afterModeOffTurn = (await api(`/api/leads/${mvmLeadId}`)).json.lead;
  const lastModeOffMsg = afterModeOffTurn.messages.at(-1);
  assert.equal(lastModeOffMsg.turnFailed, true);
  assert.equal(lastModeOffMsg.errorCode, MICROVM_MODE_OFF_ERROR);
  assert.equal(spawnedCalls.length, 0, 'Zero host CLIs may spawn when microVmMode is off');
  assert.equal(broker.submits.length, 0, 'Zero remote Connect contracts may run for microvm-luks2');

  // (C) Turn microVmMode ON, but leave the workspace MicroVM STOPPED — both lead turns and workers MUST fail closed with microvm_not_running!
  await api('/api/settings', { microVmMode: true });

  const workerWhenVmStopped = await api(`/api/leads/${mvmLeadId}/dispatch-worker`, {
    objective: 'Should fail closed because MicroVM is stopped',
    provider: 'claude',
    mode: 'READ',
  });
  assert.equal(workerWhenVmStopped.status, 503);
  assert.equal(workerWhenVmStopped.json.error, MICROVM_NOT_RUNNING_ERROR);

  const turnVmStopped = await api(`/api/leads/${mvmLeadId}/message`, { text: 'Run while MicroVM is stopped' });
  assert.ok([200, 202].includes(turnVmStopped.status));
  await new Promise((r) => setTimeout(r, 120));
  const afterStoppedTurn = (await api(`/api/leads/${mvmLeadId}`)).json.lead;
  const lastStoppedMsg = afterStoppedTurn.messages.at(-1);
  assert.equal(lastStoppedMsg.turnFailed, true);
  assert.equal(lastStoppedMsg.errorCode, MICROVM_NOT_RUNNING_ERROR);
  assert.equal(spawnedCalls.length, 0, 'Zero host CLIs may spawn when MicroVM is stopped');

  // Also test LOCKED MicroVM (running socket, luksUnlocked: false) -> fails closed with microvm_not_running!
  fakePortal = await startFakeMicroVmPortal(stateDir, 'ws-mvm-strict', { luksUnlocked: false });
  const workerWhenVmLocked = await api(`/api/leads/${mvmLeadId}/dispatch-worker`, {
    objective: 'Should fail closed because MicroVM LUKS2 is locked',
    provider: 'claude',
    mode: 'READ',
  });
  assert.equal(workerWhenVmLocked.status, 503);
  assert.equal(workerWhenVmLocked.json.error, MICROVM_NOT_RUNNING_ERROR);
  await fakePortal.stop();
  fakePortal = null;

  // (D) POST /api/fleet hard-refuses host Fleet contract submit / split for microvm-luks2 with 409 microvm_containment_required!
  for (const action of ['submit', 'submit-split', 'execute-split']) {
    const fleetRes = await api('/api/fleet', {
      action,
      workspaceId: 'ws-mvm-strict',
      leadId: mvmLeadId,
      contract: { objective: 'Attempt host Fleet escape', scope: { mode: 'folder', folder: hostWorkDir } },
    });
    assert.equal(fleetRes.status, 409, `Expected 409 for /api/fleet action=${action}`);
    assert.equal(fleetRes.json.error, MICROVM_CONTAINMENT_ERROR);
  }
  assert.equal(fleetSubmits, 0, 'Host Fleet bridge submitContract must never be invoked for microvm-luks2');

  // (E) Start unlocked MicroVM portal; verify CPU-saturated lead turn NEVER spills to Connect peer, and once admitted:
  //     - spawns strictly inside bwrap with cwd = <stateDir>/microvms/ws-mvm-strict/agent-sandbox (empty stub, NEVER hostWorkDir)
  //     - attaches mandatory `microvm` MCP (`TEHARNESS_MICROVM_PORTAL_SOCK`)
  //     - strips/omits `fleet` and `workstations` MCPs!
  if (process.platform === 'linux' && findBwrapBinary()) {
    fakePortal = await startFakeMicroVmPortal(stateDir, 'ws-mvm-strict', { luksUnlocked: true });

    // First verify missing bwrap fails closed with microvm_fence_required!
    bwrapOverrideEnv = { ...process.env, TEHARNESS_BWRAP_BIN: 'none' };
    const workerNoBwrap = await api(`/api/leads/${mvmLeadId}/dispatch-worker`, {
      objective: 'Must fail closed when bwrap is missing',
      provider: 'claude',
      mode: 'READ',
    });
    assert.equal(workerNoBwrap.status, 503);
    assert.equal(workerNoBwrap.json.error, MICROVM_FENCE_REQUIRED_ERROR);
    assert.equal(spawnedCalls.length, 0);
    bwrapOverrideEnv = null;

    // Hosted TECI API worker on microvm-luks2 is blocked with 409 microvm_containment_required.
    const teciWorkerBlocked = await api(`/api/leads/${mvmLeadId}/dispatch-worker`, {
      objective: 'Summarize diff via external API',
      kind: 'teci-api',
      mode: 'READ',
    });
    assert.equal(teciWorkerBlocked.status, 409);
    assert.equal(teciWorkerBlocked.json.error, MICROVM_CONTAINMENT_ERROR);

    // Run a live lead turn with unlocked MicroVM + real bwrap path!
    const liveTurn = await api(`/api/leads/${mvmLeadId}/message`, { text: 'Inspect guest /workspace via microvm MCP' });
    assert.ok([200, 202].includes(liveTurn.status), JSON.stringify(liveTurn));
    const turnDeadline = Date.now() + 2500;
    let leadState = null;
    while (Date.now() < turnDeadline) {
      leadState = (await api(`/api/leads/${mvmLeadId}`)).json.lead;
      const tail = leadState.messages.at(-1);
      if (tail && !tail.streaming) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const completedMsg = leadState.messages.at(-1);
    assert.equal(completedMsg.turnFailed, false, JSON.stringify(completedMsg));
    assert.match(completedMsg.text, /CONTAINED_CLAUDE_OK/);
    assert.equal(broker.submits.length, 0, 'MicroVM lead turn must NEVER spill to Connect');
    assert.equal(spawnedCalls.length, 1);

    const leadSpawn = spawnedCalls[0];
    const expectedSandbox = workspaceMicroVmAgentSandboxDir(stateDir, 'ws-mvm-strict', { ensure: false });
    assert.equal(path.basename(leadSpawn.command), 'bwrap', 'Lead CLI must be wrapped in bwrap');
    assert.equal(fs.realpathSync(leadSpawn.cwd), fs.realpathSync(expectedSandbox), 'Lead cwd must be empty agent-sandbox stub');
    assert.equal(leadSpawn.args.includes(hostWorkDir), false, 'Host workspace directory must NEVER be bound into bwrap args');
    assert.equal(leadSpawn.args.includes(fakePortal.portalSocketPath), true, 'MicroVM portal.sock must be bound into bwrap');
    assert.equal(leadSpawn.env.TEHARNESS_MICROVM_PORTAL_SOCK, fakePortal.portalSocketPath);
    assert.match(String(leadSpawn.env.TEHARNESS_EXCLUDED_MCPS || ''), /\bfleet\b/);
    assert.match(String(leadSpawn.env.TEHARNESS_EXCLUDED_MCPS || ''), /\bworkstations\b/);

    // Inspect generated MCP catalog: `microvm` MUST be present, while `fleet` and `workstations` MUST be omitted!
    const mcpCatalogFile = leadSpawn.env.TEHARNESS_MCP_CONFIG;
    assert.ok(mcpCatalogFile && fs.existsSync(mcpCatalogFile), 'Per-turn MCP catalog must exist');
    const mcpCatalog = JSON.parse(fs.readFileSync(mcpCatalogFile, 'utf8'));
    assert.ok(mcpCatalog.mcpServers?.microvm, 'microvm MCP server must be attached');
    assert.equal(mcpCatalog.mcpServers?.fleet, undefined, 'fleet MCP server must be omitted in microvm-luks2');
    assert.equal(mcpCatalog.mcpServers?.workstations, undefined, 'workstations MCP server must be omitted in microvm-luks2');

    // Run a local worker on ws-mvm-strict: verify it ALSO runs inside bwrap on agent-sandbox with microvm MCP and zero fleet/workstations!
    const localWorkerRes = await api(`/api/leads/${mvmLeadId}/dispatch-worker`, {
      objective: 'Verify guest files inside MicroVM',
      provider: 'claude',
      computerId: 'auto',
      mode: 'ACT',
    });
    assert.equal(localWorkerRes.status, 201, JSON.stringify(localWorkerRes.json));
    assert.equal(localWorkerRes.json.worker.computerId, 'local');
    assert.equal(fs.realpathSync(localWorkerRes.json.worker.folder), fs.realpathSync(expectedSandbox));
    const workerDeadline = Date.now() + 2500;
    while (spawnedCalls.length < 2 && Date.now() < workerDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(spawnedCalls.length, 2);
    const workerSpawn = spawnedCalls[1];
    assert.equal(path.basename(workerSpawn.command), 'bwrap', 'Worker CLI must be wrapped in bwrap');
    assert.equal(fs.realpathSync(workerSpawn.cwd), fs.realpathSync(expectedSandbox));
    assert.equal(workerSpawn.args.includes(hostWorkDir), false, 'Host workspace directory must NEVER be bound into worker bwrap');
    const workerMcpCatalog = JSON.parse(fs.readFileSync(workerSpawn.env.TEHARNESS_MCP_CONFIG, 'utf8'));
    assert.ok(workerMcpCatalog.mcpServers?.microvm, 'Worker must receive microvm MCP');
    assert.equal(workerMcpCatalog.mcpServers?.fleet, undefined, 'Worker must NOT receive fleet MCP');
    assert.equal(workerMcpCatalog.mcpServers?.workstations, undefined, 'Worker must NOT receive workstations MCP');
  }

  // (F) Standard workspace (`ws-std-shared`) remains 100% unaffected: remote Connect workers & CPU spillover work normally!
  simulatedCpu = 96.0;
  const stdLocalLead = await api('/api/leads', {
    name: 'Standard Local Lead',
    workspaceId: 'ws-std-shared',
    computerId: 'local',
    workspace: hostWorkDir,
    provider: 'claude',
    pinComputer: true,
  });
  assert.equal(stdLocalLead.status, 201);
  const stdWorkerSpill = await api(`/api/leads/${stdLocalLead.json.lead.id}/dispatch-worker`, {
    objective: 'Standard workspace remote spillover check',
    provider: 'claude',
    computerId: 'auto',
    mode: 'READ',
  });
  assert.ok([200, 201, 202].includes(stdWorkerSpill.status), JSON.stringify(stdWorkerSpill.json));
  assert.equal(stdWorkerSpill.json.worker.computerId, PAIR_REMOTE_WIN);
  const stdDeadline = Date.now() + 2500;
  while (broker.submits.length < 1 && Date.now() < stdDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(broker.submits.length, 1, 'Standard workspace must still spill cleanly to paired Connect workstation');
});

test('5. E2E handleWorkerCommand delegation, Custom CLI lead turn containment, and archived-lead resume containment in microvm-luks2', { timeout: 45_000 }, async (t) => {
  if (process.platform !== 'linux' || !findBwrapBinary()) {
    t.skip('Linux bwrap required for live handleWorkerCommand + Custom CLI bwrap verification');
    return;
  }

  const broker = await startFakeConnectBroker();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-mvm-cmd-'));
  const stateDir = path.join(tmp, 'state');
  const hostWorkDir = path.join(tmp, 'host-work');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(hostWorkDir, { recursive: true, mode: 0o700 });

  const customSpawns = [];
  let workerCmdChecks = null;

  const fakeSpawn = (cmd, args, opts = {}) => {
    customSpawns.push({ cmd, args: [...(args || [])], cwd: opts.cwd, env: { ...(opts.env || {}) } });
    const env = opts.env || {};
    const hubUrl = env.TEHARNESS_HUB_URL;
    const leadId = env.TEHARNESS_LEAD_ID;
    const runToken = env.TEHARNESS_RUN_TOKEN;
    if (hubUrl && leadId && runToken && !workerCmdChecks) {
      // Inside the active Custom CLI lead turn, exercise handleWorkerCommand directly with its live thrun_* token!
      const probeScript = `
        (async () => {
          const headers = { 'content-type': 'application/json', 'x-teharness-worker-token': ${JSON.stringify(runToken)} };
          const base = ${JSON.stringify(hubUrl)} + '/api/leads/' + ${JSON.stringify(leadId)} + '/workers';
          const rem = await fetch(base, {
            method: 'POST',
            headers,
            body: JSON.stringify({ task: 'Try remote escape', computerId: ${JSON.stringify(PAIR_REMOTE_WIN)} }),
          });
          const remJson = await rem.json();
          const teci = await fetch(base, {
            method: 'POST',
            headers,
            body: JSON.stringify({ task: 'Try external API escape', kind: 'teci-api' }),
          });
          const teciJson = await teci.json();
          process.stdout.write(JSON.stringify({
            remStatus: rem.status,
            remError: remJson.error,
            teciStatus: teci.status,
            teciError: teciJson.error,
          }));
          process.exit(0);
        })();
      `;
      return spawn(process.execPath, ['-e', probeScript], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    }
    return spawn(process.execPath, ['-e', 'process.stdout.write("OK");process.exit(0);'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
  };

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: hostWorkDir,
    localLlmUrl: 'http://127.0.0.1:1',
    execMode: 'live-cli',
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    connectConfig: broker.config,
    spawnImpl: fakeSpawn,
    detectCliOnPath: (bin) => ({ bin, installed: true, location: `/usr/bin/${bin}` }),
    readResources: () => ({ cpuBusyPercent: 10.0, load1m: 0.3, cores: 8, totalBytes: 32e9, availableBytes: 24e9 }),
  });

  let fakePortal = null;
  t.after(async () => {
    if (fakePortal) await fakePortal.stop().catch(() => {});
    await hub.close().catch(() => {});
    await broker.close().catch(() => {});
    rmSafe(tmp);
  });

  const { url } = await hub.listen();
  const api = async (ep, body, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(url + ep, {
      method,
      headers: { 'content-type': 'application/json', origin: url, ...workspaceAdminHeaders(stateDir) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  };

  await api('/api/settings', { fleetMode: 'normal', microVmMode: true });
  await api('/api/computers/resources?refresh=1');

  // Register a Custom CLI provider in Local TELogins.
  const addCustom = await api('/api/telogins', {
    action: 'upsert_custom_provider',
    id: 'custom-cli-fixture',
    label: 'Fixture Custom CLI',
    kind: 'custom-cli',
    command: '/bin/echo',
    argsTemplate: ['{prompt}'],
    model: 'custom-v1',
    enabled: true,
  });
  assert.equal(addCustom.status, 200, JSON.stringify(addCustom.json));
  const customId = addCustom.json.customProvider?.id
    || addCustom.json.telogins?.customProviders?.[0]?.id
    || 'custom-cli-fixture';
  assert.ok(customId);

  await api('/api/workspaces', {
    action: 'upsert',
    id: 'ws-mvm-custom',
    name: 'Custom MicroVM Workspace',
    computerId: 'local',
    path: hostWorkDir,
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_REMOTE_WIN, allowWorkers: true },
    ],
    folders: [
      { computerId: 'local', path: hostWorkDir },
      { computerId: PAIR_REMOTE_WIN, path: REMOTE_WIN_DIR },
    ],
    isolationMode: 'microvm-luks2',
    knowledgeMode: 'host',
  });

  const customLeadRes = await api('/api/leads', {
    name: 'Custom CLI Contained Lead',
    workspaceId: 'ws-mvm-custom',
    computerId: 'local',
    provider: 'custom',
    customProviderId: customId,
  });
  assert.equal(customLeadRes.status, 201, JSON.stringify(customLeadRes.json));
  const customLeadId = customLeadRes.json.lead.id;

  // Boot unlocked fake portal and run Custom CLI turn -> verify bwrap, agent-sandbox cwd, and handleWorkerCommand rejections!
  fakePortal = await startFakeMicroVmPortal(stateDir, 'ws-mvm-custom', { luksUnlocked: true });
  const msgRes = await api(`/api/leads/${customLeadId}/message`, { text: 'Test custom CLI containment and worker-command' });
  assert.ok([200, 202].includes(msgRes.status));

  const deadline = Date.now() + 2500;
  let finalLead = null;
  while (Date.now() < deadline) {
    finalLead = (await api(`/api/leads/${customLeadId}`)).json.lead;
    const tail = finalLead.messages.at(-1);
    if (tail && !tail.streaming) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  const reply = finalLead.messages.at(-1);
  assert.equal(reply.turnFailed, false, JSON.stringify(reply));
  assert.equal(customSpawns.length, 1);
  assert.equal(path.basename(customSpawns[0].cmd), 'bwrap', 'Custom CLI lead turn must run inside bwrap');
  const expectedSandbox = workspaceMicroVmAgentSandboxDir(stateDir, 'ws-mvm-custom', { ensure: false });
  assert.equal(fs.realpathSync(customSpawns[0].cwd), fs.realpathSync(expectedSandbox));
  assert.equal(customSpawns[0].args.includes(hostWorkDir), false);

  workerCmdChecks = JSON.parse(reply.text);
  assert.deepEqual(workerCmdChecks, {
    remStatus: 409,
    remError: MICROVM_REMOTE_SPAWN_BLOCKED_ERROR,
    teciStatus: 409,
    teciError: MICROVM_CONTAINMENT_ERROR,
  });

  // Close (archive) lead and verify POST /api/archived-leads/:id/resume rejects remote computerId and microVmMode: false!
  const delRes = await api(`/api/leads/${customLeadId}`, undefined, 'DELETE');
  assert.equal(delRes.status, 200);

  const resumeRemote = await api(`/api/archived-leads/${customLeadId}/resume`, { computerId: PAIR_REMOTE_WIN });
  assert.equal(resumeRemote.status, 409);
  assert.equal(resumeRemote.json.error, MICROVM_REMOTE_SPAWN_BLOCKED_ERROR);

  await api('/api/settings', { microVmMode: false });
  const resumeModeOff = await api(`/api/archived-leads/${customLeadId}/resume`, { computerId: 'local' });
  assert.equal(resumeModeOff.status, 409);
  assert.equal(resumeModeOff.json.error, MICROVM_MODE_OFF_ERROR);
});

