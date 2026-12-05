import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { workerDispatchComputers, workspaceFolderForComputer } from '../web/workspaces.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

test('workerDispatchComputers includes authorized Connect work computers and excludes viewers and duplicates', () => {
  const winPair = 'pair-' + 'a'.repeat(32);
  const viewerPair = 'pair-' + 'b'.repeat(32);
  const dualPair = 'pair-' + 'c'.repeat(32);
  const offlinePair = 'pair-' + 'd'.repeat(32);

  const workspaces = [{
    id: 'ws-biz',
    name: 'Business',
    computerId: 'local',
    folders: [
      { computerId: 'local', path: '/work' },
      { computerId: winPair, path: 'C:\\Users\\user\\Work' },
    ],
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: 'build-ssh', allowWorkers: true },
      { computerId: dualPair, allowWorkers: true },
      { computerId: winPair, allowWorkers: true },
      { computerId: viewerPair, allowWorkers: false },
      { computerId: offlinePair, allowWorkers: true },
    ],
  }];
  const inventory = [
    { id: 'local', name: 'This computer', status: 'online', reachable: true, allowWorkers: true },
    { id: 'build-ssh', name: 'Build-Linux', status: 'online', reachable: true, allowWorkers: true, sshTarget: 'build-linux' },
  ];
  const fleetComputers = [
    { computerId: 'devhost', transport: 'local', label: 'DevHost', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'connected' },
    { computerId: 'device-dual', connectedPairId: dualPair, label: 'Build-Linux', platform: 'linux', folder: '/home/user/Work', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'connected', transport: 'FRA / ToolsEnabled Connect' },
    { computerId: 'device-win', connectedPairId: winPair, label: 'WinWorkstation', platform: 'win32', folder: 'C:\\Users\\user\\Work', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'connected', transport: 'FRA / ToolsEnabled Connect' },
    { computerId: 'device-viewer', connectedPairId: viewerPair, label: 'ViewerTablet', platform: 'linux', folder: '/home/user/Work', allowWorkers: false, policyAllowWorkers: false, deviceWorkAllowed: false, status: 'connected', transport: 'FRA / ToolsEnabled Connect' },
    { computerId: 'device-off', connectedPairId: offlinePair, label: 'OfflineBox', platform: 'win32', folder: 'C:\\Work', allowWorkers: true, policyAllowWorkers: true, deviceWorkAllowed: true, status: 'offline', transport: 'FRA / ToolsEnabled Connect' },
  ];
  const connectDevices = [
    { id: winPair, name: 'WinWorkstation', status: 'connected', transport: 'ToolsEnabled Connect', workAllowed: true },
    { id: viewerPair, name: 'ViewerTablet', status: 'connected', transport: 'ToolsEnabled Connect', workAllowed: false },
    { id: offlinePair, name: 'OfflineBox', status: 'offline', transport: 'ToolsEnabled Connect', workAllowed: false },
  ];

  const targets = workerDispatchComputers(workspaces, { id: 'lead-1', workspaceId: 'ws-biz', computerId: 'local' }, inventory, fleetComputers, connectDevices);
  assert.deepEqual(targets.map(c => c.id), ['local', dualPair, winPair]);
  assert.equal(targets[2].name, 'WinWorkstation');
  assert.equal(targets[2].isConnectWorker, true);
  assert.equal(targets[2].folder, 'C:\\Users\\user\\Work');
  assert.equal(workspaceFolderForComputer(workspaces[0], winPair, ''), 'C:\\Users\\user\\Work');

  // If workspace removes worker grant for WinWorkstation, it is immediately excluded
  workspaces[0].computers = workspaces[0].computers.map(m => m.computerId === winPair ? { ...m, allowWorkers: false } : m);
  const restricted = workerDispatchComputers(workspaces, { id: 'lead-1', workspaceId: 'ws-biz', computerId: 'local' }, inventory, fleetComputers, connectDevices);
  assert.deepEqual(restricted.map(c => c.id), ['local', dualPair]);
});

for (const agyAvailable of [false, true]) test(`Connect worker dispatch and interfaces with Antigravity available=${agyAvailable}`, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-connect-worker-'));

  const winPair = 'pair-' + '1'.repeat(32);
  const viewerPair = 'pair-' + '2'.repeat(32);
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
                { pairId: winPair, name: 'WinWorkstation', state: 'connected', folder: 'C:\\Users\\user\\Work', platform: 'win32', allowWorkers: true, workAllowed: true },
                { pairId: viewerPair, name: 'ViewerTablet', state: 'connected', folder: '/home/user/Work', platform: 'linux', allowWorkers: false, workAllowed: false },
              ],
            },
          }));
          return;
        }
        if (body.op === 'probe') {
          if (body.pairId === viewerPair) {
            res.statusCode = 403;
            res.end(JSON.stringify({ ok: false, error: 'viewer_only' }));
            return;
          }
          res.end(JSON.stringify({
            ok: true,
            value: {
              platform: 'win32',
              arch: 'x64',
              cliCapabilities: { claude: true, codex: true, grok: true, gemini: agyAvailable },
              resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 17179869184, availMemBytes: 8589934592, freeDiskBytes: 107374182400 },
            },
          }));
          return;
        }
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const tokenFile = join(dir, 'bridge.token');
  await writeFile(tokenFile, 'test-bridge-token', { mode: 0o600 });

  const srv = createHarnessServer({
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'preview',
    enableFleetHub: false,
    connectConfig: {
      workspaceId: 'ws-personal',
      workspaceIds: ['ws-personal', 'ws-biz'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  const { url } = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } finally {
      broker.closeAllConnections?.();
      await new Promise((resolve) => broker.close(resolve));
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  await fetch(`${url}/api/fleet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-teharness-fleet': '1' },
    body: JSON.stringify({ action: 'reconcile' }),
  });

  const wsRes = await fetch(`${url}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'upsert',
      id: 'ws-biz',
      name: 'Business',
      path: dir,
      computerId: 'local',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: winPair, allowWorkers: true },
        { computerId: viewerPair, allowWorkers: false },
      ],
    }),
  });
  assert.equal(wsRes.status, 200);

  const spawnRes = await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Biz Lead', provider: 'codex', workspaceId: 'ws-biz', workspace: dir, computerId: 'local' }),
  });
  assert.equal(spawnRes.status, 201);
  const { lead } = await spawnRes.json();

  async function setCpuLimit(maxCpuPercent) {
    const response = await fetch(`${url}/api/launch-limits?workspaceId=ws-biz&computerId=${winPair}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxCpuPercent }),
    });
    assert.equal(response.status, 200);
  }
  await setCpuLimit(4);
  const overLimit = await fetch(`${url}/api/leads/${lead.id}/dispatch-worker`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: winPair, provider: 'grok', objective: 'Check launch threshold' }),
  });
  assert.equal(overLimit.status, 429);
  assert.match((await overLimit.json()).message, /currently 5%/);
  await setCpuLimit(5);

  // 1. Dispatch worker directly to WinWorkstation via Connect pairId succeeds
  const okDisp = await fetch(`${url}/api/leads/${lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: winPair, provider: 'grok', objective: 'Verify Windows workstation' }),
  });
  assert.equal(okDisp.status, 201);
  const okBody = await okDisp.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.worker.provider, 'grok');
  const agyDispatch = await fetch(`${url}/api/leads/${lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({computerId: winPair, provider: 'antigravity', model: 'gemini-4-carbon', mode: 'READ', objective: 'Inspect the granted folder'}),
  });
  const agyBody = await agyDispatch.json();
  assert.equal(agyDispatch.status, agyAvailable ? 201 : 400, JSON.stringify(agyBody));
  if (agyAvailable) assert.equal(agyBody.worker.provider, 'antigravity');
  else assert.equal(agyBody.error, 'unsupported_worker_provider');
  const unknown = await fetch(`${url}/api/leads/${lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: winPair, provider: 'missing-vendor' }),
  });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error, 'unsupported_worker_provider');
  assert.equal(okBody.worker.computerId, winPair);
  assert.equal(okBody.worker.computerName, 'WinWorkstation');
  assert.equal(okBody.worker.folder, 'C:\\Users\\user\\Work');

  // 2. Dispatch worker to ViewerTablet is refused fail-closed with 400 worker_computer_not_allowed
  const badDisp = await fetch(`${url}/api/leads/${lead.id}/dispatch-worker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computerId: viewerPair, objective: 'Should refuse viewer' }),
  });
  assert.equal(badDisp.status, 400);
  const badBody = await badDisp.json();
  assert.equal(badBody.error, 'worker_computer_not_allowed');
  assert.match(badBody.message, /Viewer only/i);

  // 3. TUI /settings snapshot includes WinWorkstation on Computers summary line and excludes ViewerTablet
  const { stdout: setOut } = await execFileAsync(process.execPath, [
    join(process.cwd(), 'bin', 'teharness.mjs'),
    'tui', '--url', url, '--snapshot-ansi', '--cols', '140', '--rows', '42', '--modal', 'settings',
  ], { timeout: 15000 });
  const plainSet = setOut.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '');
  const compLine = plainSet.split('\n').find(l => l.includes('Computers:') && l.includes('This computer')) || '';
  assert.ok(compLine.includes('WinWorkstation'), `Expected WinWorkstation in TUI /settings Computers line, got: ${compLine}`);
  assert.ok(!compLine.includes('ViewerTablet'), `Did not expect viewer-only computer in work Computers line: ${compLine}`);

  // 4. Optional Playwright GUI check when Playwright is installed in environment
  let pw = null;
  try {
    pw = require(process.env.PLAYWRIGHT_PATH || 'playwright-core');
  } catch {
    try { pw = require('playwright'); } catch {}
  }
  if (pw?.chromium) {
    let browser;
    try {
      browser = await pw.chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
    } catch {
      try { browser = await pw.chromium.launch({ headless: true, args: ['--no-sandbox'] }); } catch {}
    }
    if (browser) {
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForSelector('[data-view="workers"]', { timeout: 10000 });
      await page.click('[data-view="workers"]');
      await page.waitForSelector('#worker-computer', { timeout: 10000 });
      const opts = await page.evaluate(() => [...document.querySelectorAll('#worker-computer option')].map(o => ({ value: o.value, text: o.textContent.trim() })));
      assert.ok(opts.some(o => o.value === winPair && o.text.includes('WinWorkstation')), `Expected WinWorkstation in #worker-computer dropdown, got: ${JSON.stringify(opts)}`);
      assert.ok(!opts.some(o => o.value === viewerPair), `Did not expect ViewerTablet in #worker-computer dropdown, got: ${JSON.stringify(opts)}`);
    }
  }
});

test('fleet-hub-bridge unwrap + contract schema uses compose (not composition) and handles nested contract spec', async () => {
  const srvSrc = await readFile(new URL('../server/teharness-server.mjs', import.meta.url), 'utf8');
  assert.match(srvSrc, /compose:\s*\[\s*\{\s*use:\s*taskId/);
  assert.doesNotMatch(srvSrc, /composition:\s*\{\s*kind:\s*'single'/);
  assert.match(srvSrc, /mode:\s*'folder',[\s\S]{0,60}access:\s*readOnly \? 'read-only' : 'read-write'/);

  const bridgeSrc = await readFile(new URL('../server/lib/fleet-hub-bridge.mjs', import.meta.url), 'utf8');
  assert.match(bridgeSrc, /function unwrapContractRecord\(/);
});
