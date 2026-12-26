import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { runConnectCommand } from '../bin/connect-command.mjs';
import { ensureIdentity } from '../server/lib/connect-pairing.mjs';
import { createConnectHost } from '../server/lib/connect-relay.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { serveGuestMcp } from '../server/vendor/fleet/connected-computer/guest-connected-computer.mjs';
import { healthyResources } from './fixture-resources.mjs';

const PAIR_WIN = 'pair-77777777777777777777777777777777';
const WIN_FOLDER = 'C:\\Work\\Project';

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function until(probe, { timeoutMs = 15000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await probe();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function apiJson(url, endpoint, body = undefined, expectedStatus = 200) {
  const res = await fetch(url + endpoint, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (expectedStatus !== null) {
    assert.equal(res.status, expectedStatus, `${endpoint} -> ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
  }
  return { status: res.status, data };
}

test('Issue 20a: Connect helper survives async EPIPE on stdout/stderr with the real Connect host supervisor and fails fast on invalid folder config', async () => {
  const homeDir = makeTempDir('th-issue20-home-');
  const workDir = makeTempDir('th-issue20-work-');
  const connectDir = path.join(homeDir, '.local', 'state', 'teharness-connect');
  fs.mkdirSync(connectDir, { recursive: true, mode: 0o700 });
  const identity = ensureIdentity({ stateDir: connectDir, name: 'Workstation-Win' });
  fs.writeFileSync(
    path.join(connectDir, 'device.json'),
    JSON.stringify({
      origin: 'https://127.0.0.1:1',
      pairId: PAIR_WIN,
      deviceId: identity.deviceId,
      deviceToken: 'dt_' + 'a'.repeat(43),
      name: 'Workstation-Win',
      account: 'user@example.com',
    }),
    { mode: 0o600 },
  );

  // Broken pipe streams that emit asynchronous EPIPE on every write, matching closed Windows pipe handles.
  const makeBrokenPipeWritable = (counter) => {
    const s = new Writable({
      autoDestroy: false,
      write(_chunk, _enc, cb) {
        counter.writes += 1;
        cb();
        queueMicrotask(() => {
          s.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        });
      },
    });
    return s;
  };

  const stdoutStats = { writes: 0 };
  const stderrStats = { writes: 0 };
  const brokenStdout = makeBrokenPipeWritable(stdoutStats);
  const brokenStderr = makeBrokenPipeWritable(stderrStats);
  const prevHome = process.env.HOME;
  const prevStateDir = process.env.TEHARNESS_CONNECT_STATE_DIR;
  process.env.HOME = homeDir;
  process.env.TEHARNESS_CONNECT_STATE_DIR = connectDir;

  let createdRealHost = null;
  try {
    // Permanent setup errors (such as a missing --folder) must fail immediately rather than loop forever.
    await assert.rejects(
      runConnectCommand(['--allow-work', '--folder', path.join(workDir, 'missing-folder'), '--origin', 'https://127.0.0.1:1'], {
        stdout: brokenStdout,
        stderr: brokenStderr,
      }),
      (err) => err?.code === 'CONNECT_FOLDER_REQUIRED' || err?.code === 'ENOENT',
    );

    const daemonPromise = runConnectCommand(['--allow-work', '--folder', workDir, '--origin', 'https://127.0.0.1:1'], {
      stdout: brokenStdout,
      stderr: brokenStderr,
      createConnectHostImpl: (opts) => {
        createdRealHost = createConnectHost({ ...opts, refreshPeersMs: 40 });
        return createdRealHost;
      },
    });

    // Wait for the real Connect host to start, log multiple peer-refresh failures to broken stderr,
    // and emit status lines to broken stdout without crashing on async EPIPE.
    await until(
      () => createdRealHost !== null && stdoutStats.writes >= 2 && stderrStats.writes >= 2,
      { label: 'real Connect host wrote status and peer-refresh logs into broken EPIPE streams' },
    );
    assert.equal('onFatalError' in createdRealHost, false, 'createConnectHost handles reconnects internally without an onFatalError hook');

    process.emit('SIGTERM');
    const exitCode = await daemonPromise;
    assert.equal(exitCode, 0);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevStateDir === undefined) delete process.env.TEHARNESS_CONNECT_STATE_DIR;
    else process.env.TEHARNESS_CONNECT_STATE_DIR = prevStateDir;
  }

  // Also verify serveGuestMcp handles async EPIPE on output without uncaught error.
  const mcpIn = new Writable({ write(_c, _e, cb) { cb(); } });
  mcpIn.pipe = () => mcpIn;
  mcpIn.unpipe = () => mcpIn;
  const mcpOut = makeBrokenPipeWritable({ writes: 0 });
  serveGuestMcp({ tools: [], async call() { return {}; } }, mcpIn, mcpOut);
  mcpOut.write('trigger epipe\n');
  await sleep(30);
});

test('Issue 20b: prompt sent while an enrolled Connect work computer is offline is queued durably instead of rejected with 403, and runs automatically on reconnect', async (t) => {
  const stateDir = makeTempDir('th-issue20-hub-state-');
  const localDir = makeTempDir('th-issue20-local-work-');
  let peerOnline = true;

  const broker = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      res.setHeader('content-type', 'application/json');
      if (body.op === 'probe') {
        res.end(JSON.stringify(peerOnline ? {
          ok: true,
          value: {
            platform: 'win32',
            arch: 'x64',
            cliCapabilities: { claude: true },
            resources: { totalMemBytes: 32e9, availMemBytes: 24e9, cpuCount: 16, cpuBusyPercent: 5.0, load1m: 0.2, freeDiskBytes: 200e9 },
          },
        } : { ok: false, error: 'device_offline' }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: PAIR_WIN,
            computerId: 'device-win-1',
            name: 'Workstation-Win',
            platform: 'win32',
            state: peerOnline ? 'connected' : 'offline',
            status: peerOnline ? 'online' : 'offline',
            allowWorkers: true,
            workAllowed: true,
            folder: WIN_FOLDER,
            clis: ['claude'],
          }],
        },
      }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    broker.closeAllConnections?.();
    broker.close(() => resolve());
  }));

  const brokerUrl = `http://127.0.0.1:${broker.address().port}/`;
  const tokenFile = path.join(stateDir, 'broker.token');
  fs.writeFileSync(tokenFile, 'test-broker-token\n', { mode: 0o600 });

  const submits = [];
  const transport = {
    async call(pairId, method, args = {}) {
      if (method === 'submit') {
        submits.push({ pairId, objective: args.contract?.objective || '' });
        return { contractId: `ctr_${submits.length}`, status: 'completed', revision: 1, checkedOutcome: { status: 'verified', summary: 'RECOVERED_PROMPT_EXECUTED' } };
      }
      if (method === 'inspect') {
        return { contractId: args.contractId, status: 'completed', revision: 1, checkedOutcome: { status: 'verified', summary: 'RECOVERED_PROMPT_EXECUTED' } };
      }
      return { ok: true };
    },
  };

  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig: { brokerUrl, tokenFile, localName: 'hub-host', workspaceId: 'ws-win-20', workspaceIds: ['ws-win-20'] },
    directConnectWorkTransport: transport,
    remoteKnowledgePolicy: 'notice',
    remoteProbeIntervalMs: 80,
    resourceCheckIntervalMs: 80,
  });
  t.after(async () => {
    try { await hub.close(); } catch {}
  });
  const { url } = await hub.listen();

  await apiJson(url, '/api/computers/resources?refresh=1');
  const wsId = 'ws-win-20';
  await apiJson(url, '/api/workspaces', {
    action: 'upsert',
    id: wsId,
    name: 'Windows Work',
    path: localDir,
    computerId: 'local',
    folders: [
      { computerId: 'local', path: localDir },
      { computerId: PAIR_WIN, path: WIN_FOLDER },
    ],
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: PAIR_WIN, allowWorkers: true },
    ],
  });

  const { data: created } = await apiJson(url, '/api/leads', {
    name: 'WinConnectLead',
    provider: 'claude',
    workspaceId: wsId,
    computerId: PAIR_WIN,
    workspace: WIN_FOLDER,
  }, 201);
  const leadId = created.lead.id;

  // Simulate the Windows Connect helper going offline.
  peerOnline = false;
  await apiJson(url, '/api/computers/resources?refresh=1');

  const promptText = 'Run critical migration steps without losing this prompt text';
  const { status, data: queued } = await apiJson(url, `/api/leads/${leadId}/message`, {
    text: promptText,
    mode: 'READ',
  }, 202);
  assert.equal(status, 202);
  assert.equal(queued.queued, true);
  assert.match(String(queued.statusLine || ''), /Waiting for .* to reconnect/);

  const { data: stOffline } = await apiJson(url, '/api/state');
  const offlineLead = stOffline.leads.find((l) => l.id === leadId);
  assert.equal(offlineLead.queue.count, 1);
  assert.equal(offlineLead.queue.previews[0].preview, promptText);

  // Bring the Windows Connect helper back online: the queued prompt drains and executes automatically.
  peerOnline = true;
  await apiJson(url, '/api/computers/resources?refresh=1');
  await until(() => submits.length === 1, { label: 'queued prompt automatically dispatched on Connect reconnect' });
  assert.ok(submits[0].objective.includes(promptText));
});
