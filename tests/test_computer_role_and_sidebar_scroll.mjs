import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { derivedPairComputerId } from '../server/lib/fleet-hub-bridge.mjs';
import { loadTui } from './ui-vm.mjs';

const require = createRequire(import.meta.url);
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

function makeTempDir(t, prefix = 'teharness-comp-role-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

test('API: set-allow-workers toggles Connect, Fleet, Local, and SSH computers and syncs workspaces', async (t) => {
  const stateDir = makeTempDir(t);
  const tokenFile = path.join(stateDir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'test-role-token\n', { mode: 0o600 });

  const winPair = 'pair-' + 'a'.repeat(32);
  const thinPair = 'pair-' + 'b'.repeat(32);
  const brokerState = new Map([
    [winPair, {
      pairId: winPair,
      name: 'WorkLaptopWin',
      state: 'connected',
      folder: 'C:\\Users\\user\\Work',
      allowWorkers: true,
      deviceWorkAllowed: true,
      platform: 'win32',
    }],
    [thinPair, {
      pairId: thinPair,
      name: 'ViewerTablet',
      state: 'connected',
      folder: '/home/user/Work',
      allowWorkers: false,
      deviceWorkAllowed: false,
      platform: 'linux',
    }],
  ]);
  const brokerCalls = [];

  const mockBroker = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer test-role-token') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const body = await readJsonBody(req);
    brokerCalls.push({ method: req.method, url: req.url, body });
    if (req.method === 'POST' && req.url === '/v1/device/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [...brokerState.values()].map((d) => ({
            pairId: d.pairId,
            name: d.name,
            state: d.state,
            folder: d.folder,
            platform: d.platform,
            allowWorkers: d.allowWorkers,
            workAllowed: d.allowWorkers && d.deviceWorkAllowed,
          })),
        },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/connect/allow-workers') {
      const target = brokerState.get(body.id || body.pairId);
      if (!target) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'connect_unknown' }));
        return;
      }
      target.allowWorkers = Boolean(body.allowWorkers);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: target.pairId, allowWorkers: target.allowWorkers }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise((resolve) => mockBroker.listen(0, '127.0.0.1', resolve));
  const brokerPort = mockBroker.address().port;
  t.after(() => new Promise((resolve) => mockBroker.close(resolve)));

  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'preview',
    enableFleetHub: false,
    tesiProfile: null,
    connectConfig: {
      brokerUrl: `http://127.0.0.1:${brokerPort}/`,
      tokenFile,
      workspaceId: 'ws_default',
      localName: 'hub-laptop',
    },
  });
  const { url } = await harness.listen();
  t.after(() => harness.close());
  const origin = new URL(url).origin;
  const postJson = async (pathname, body, extraHeaders = {}) => {
    const res = await fetch(`${url}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...extraHeaders },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // Add an SSH host and attach local + SSH + paired Windows computer to a workspace
  const sshUpsert = await postJson('/api/computers', { action: 'upsert', name: 'BuildBox', sshTarget: '127.0.0.1' });
  assert.equal(sshUpsert.status, 200);
  const sshId = sshUpsert.json.computer.id;

  const wsCreate = await postJson('/api/workspaces', {
    id: 'ws-team',
    name: 'Team Work',
    computerId: 'local',
    computers: [
      { computerId: 'local', allowWorkers: true },
      { computerId: sshId, allowWorkers: true },
      { computerId: winPair, allowWorkers: true },
      { computerId: thinPair, allowWorkers: false },
    ],
  });
  assert.equal(wsCreate.status, 200);

  // 1. Cross-origin pair toggle must be rejected (403)
  const badOrigin = await postJson('/api/fleet', {
    action: 'set-allow-workers',
    pairId: winPair,
    allowWorkers: false,
  }, { origin: 'https://evil.example.org' });
  assert.equal(badOrigin.status, 403);

  // 2. Toggle Connect Windows laptop to Viewer only via /api/computers
  const disableWin = await postJson('/api/computers', {
    action: 'set-allow-workers',
    id: winPair,
    allowWorkers: false,
  });
  assert.equal(disableWin.status, 200);
  assert.equal(disableWin.json.ok, true);
  assert.equal(disableWin.json.brokerUpdated, true);
  assert.equal(disableWin.json.effectiveAllowWorkers, false);
  assert.equal(brokerState.get(winPair).allowWorkers, false);
  assert.ok(brokerCalls.some((c) => c.url === '/api/connect/allow-workers' && c.body.id === winPair && c.body.allowWorkers === false));

  // Verify Fleet registry file dropped dispatch and set allowWorkers: false
  const regAfterOff = JSON.parse(fs.readFileSync(path.join(stateDir, 'fleet-computers.json'), 'utf8'));
  const winRegOff = regAfterOff.computers.find((c) => c.connectedPairId === winPair);
  assert.equal(winRegOff.allowWorkers, false);
  assert.equal(winRegOff.dispatch, undefined);

  // Verify /api/connected-computers keeps strict 5-key schema and reflects workAllowed: false
  const connOff = await (await fetch(`${url}/api/connected-computers`, { headers: { origin } })).json();
  const winConnOff = connOff.devices.find((d) => d.id === winPair);
  assert.deepEqual(Object.keys(winConnOff).sort(), ['id', 'name', 'status', 'transport', 'workAllowed']);
  assert.equal(winConnOff.workAllowed, false);

  // Verify attached workspace synced allowWorkers -> false
  const wsAfterOff = disableWin.json.state.workspaces.find((w) => w.id === 'ws-team');
  assert.equal(wsAfterOff.computers.find((c) => c.computerId === winPair).allowWorkers, false);
  assert.equal(wsAfterOff.allowedWorkerComputers.includes(winPair), false);

  // 3. Re-enable Connect Windows laptop via /api/fleet using its Fleet computerId
  const winFleetId = derivedPairComputerId(winPair);
  const enableWin = await postJson('/api/fleet', {
    action: 'set-allow-workers',
    computerId: winFleetId,
    pairId: winPair,
    allowWorkers: true,
  });
  assert.equal(enableWin.status, 200);
  assert.equal(enableWin.json.ok, true);
  assert.equal(enableWin.json.brokerUpdated, true);
  assert.equal(enableWin.json.effectiveAllowWorkers, true);
  assert.equal(brokerState.get(winPair).allowWorkers, true);
  const regAfterOn = JSON.parse(fs.readFileSync(path.join(stateDir, 'fleet-computers.json'), 'utf8'));
  const winRegOn = regAfterOn.computers.find((c) => c.connectedPairId === winPair);
  assert.equal(winRegOn.allowWorkers, undefined);
  assert.ok(winRegOn.dispatch?.args?.includes('--dispatch'));
  const wsAfterOn = enableWin.json.state.workspaces.find((w) => w.id === 'ws-team');
  assert.equal(wsAfterOn.computers.find((c) => c.computerId === winPair).allowWorkers, true);
  assert.equal(wsAfterOn.allowedWorkerComputers.includes(winPair), true);

  // 4. Toggle thin client (deviceWorkAllowed=false) policy to true: broker updates allow_workers=1,
  // while effectiveAllowWorkers stays false until device enables work
  const enableThinPolicy = await postJson('/api/fleet', {
    action: 'set-allow-workers',
    pairId: thinPair,
    allowWorkers: true,
  });
  assert.equal(enableThinPolicy.status, 200);
  assert.equal(enableThinPolicy.json.policyAllowWorkers, true);
  assert.equal(enableThinPolicy.json.effectiveAllowWorkers, false);
  assert.equal(enableThinPolicy.json.deviceWorkAllowed, false);

  // 5. Toggle SSH host and local host to Viewer only and back
  const sshOff = await postJson('/api/computers', { action: 'set-allow-workers', id: sshId, allowWorkers: false });
  assert.equal(sshOff.status, 200);
  assert.equal(sshOff.json.computers.find((c) => c.id === sshId).allowWorkers, false);
  assert.equal(sshOff.json.state.workspaces.find((w) => w.id === 'ws-team').computers.find((c) => c.computerId === sshId).allowWorkers, false);

  const localOff = await postJson('/api/computers', { action: 'set-allow-workers', id: 'local', allowWorkers: false });
  assert.equal(localOff.status, 200);
  assert.equal(localOff.json.computers.find((c) => c.id === 'local').allowWorkers, false);
  const fleetAfterLocalOff = await (await fetch(`${url}/api/fleet`, { headers: { origin } })).json();
  assert.equal(fleetAfterLocalOff.fleet.computers.find((c) => c.transport === 'local').allowWorkers, false);

  const localOn = await postJson('/api/computers', { action: 'set-allow-workers', id: 'local', allowWorkers: true });
  assert.equal(localOn.status, 200);
  assert.equal(localOn.json.computers.find((c) => c.id === 'local').allowWorkers, true);
});

test('API: set-allow-workers falls back cleanly to local worker-prefs when broker lacks /api/connect/allow-workers', async (t) => {
  const stateDir = makeTempDir(t);
  const tokenFile = path.join(stateDir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'fallback-token\n', { mode: 0o600 });
  const peerPair = 'pair-' + 'c'.repeat(32);

  const minimalBroker = http.createServer(async (req, res) => {
    await readJsonBody(req);
    if (req.method === 'POST' && req.url === '/v1/device/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: peerPair,
            name: 'LegacyBrokerPeer',
            state: 'connected',
            folder: '/work',
            allowWorkers: true,
            workAllowed: true,
          }],
        },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => minimalBroker.listen(0, '127.0.0.1', resolve));
  const brokerPort = minimalBroker.address().port;
  t.after(() => new Promise((resolve) => minimalBroker.close(resolve)));

  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'preview',
    enableFleetHub: false,
    tesiProfile: null,
    connectConfig: { brokerUrl: `http://127.0.0.1:${brokerPort}/`, tokenFile, localName: 'hub' },
  });
  const { url } = await harness.listen();
  t.after(() => harness.close());
  const origin = new URL(url).origin;

  const offRes = await (await fetch(`${url}/api/computers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ action: 'set-allow-workers', id: peerPair, allowWorkers: false }),
  })).json();
  assert.equal(offRes.ok, true);
  assert.equal(offRes.brokerUpdated, false);
  assert.equal(offRes.effectiveAllowWorkers, false);

  const conn = await (await fetch(`${url}/api/connected-computers`, { headers: { origin } })).json();
  assert.equal(conn.devices.find((d) => d.id === peerPair).workAllowed, false);
});

test('TUI: /computers and /fleet open Computers & Fleet modal, toggle Work <-> Viewer only, and /settings row opens it', async () => {
  const computers = [
    {
      computerId: 'local-hub',
      connectedPairId: null,
      label: 'PrimaryLaptop',
      platform: 'linux',
      folder: '/home/user/Work',
      allowWorkers: true,
      policyAllowWorkers: true,
      deviceWorkAllowed: true,
      status: 'connected',
      transport: 'local',
    },
    {
      computerId: 'device-win1',
      connectedPairId: 'pair-win1',
      label: 'WinStation',
      platform: 'win32',
      folder: 'C:\\Users\\user\\Work',
      allowWorkers: false,
      policyAllowWorkers: false,
      deviceWorkAllowed: true,
      status: 'connected',
      transport: 'FRA / ToolsEnabled Connect',
    },
  ];
  const calls = [];
  const fetchImpl = async (rawUrl, options = {}) => {
    const pathname = new URL(rawUrl).pathname;
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, pathname, body });
    if (method === 'GET' && pathname === '/api/fleet') {
      return Response.json({ ok: true, fleet: { localComputerId: 'local-hub', computers: structuredClone(computers) } });
    }
    if (method === 'GET' && pathname === '/api/connected-computers') {
      return Response.json({
        devices: [
          { id: 'local', name: 'PrimaryLaptop', status: 'connected', transport: 'local', workAllowed: computers[0].allowWorkers },
          { id: 'pair-win1', name: 'WinStation', status: 'connected', transport: 'ToolsEnabled Connect', workAllowed: computers[1].allowWorkers },
        ],
      });
    }
    if (method === 'POST' && pathname === '/api/computers' && body?.action === 'set-allow-workers') {
      const target = computers.find((c) => c.connectedPairId === body.pairId || c.connectedPairId === body.id || c.computerId === body.computerId || (body.id === 'local' && c.transport === 'local'));
      assert.ok(target, 'expected matching computer');
      target.policyAllowWorkers = Boolean(body.allowWorkers);
      target.allowWorkers = Boolean(body.allowWorkers);
      return Response.json({
        ok: true,
        action: 'set-allow-workers',
        id: body.id,
        allowWorkers: target.allowWorkers,
        effectiveAllowWorkers: target.allowWorkers,
        policyAllowWorkers: target.policyAllowWorkers,
        deviceWorkAllowed: true,
      });
    }
    return Response.json({ ok: true });
  };

  const tui = loadTui({
    fetch: fetchImpl,
    createAwayView: () => ({ banner: null, dismiss() { return false; }, scroll() { return false; }, saveExit() {} }),
    globals: { setInterval: () => ({ unref() {} }) },
  });
  tui.ui.connected = true;
  tui.ui.view = 'leads';
  tui.ui.server = {
    activeLeadId: 'l1',
    execMode: 'live-cli',
    providers: { claude: { id: 'claude', name: 'Claude', short: 'CLD' } },
    leads: [{ id: 'l1', name: 'Lead 1', provider: 'claude', model: 'claude-sonnet-5-5', status: 'ready', branch: 'main', messages: [] }],
    computers: [{ id: 'local', name: 'PrimaryLaptop', status: 'online', allowWorkers: true }],
    fleet: { localComputerId: 'local-hub', computers: structuredClone(computers) },
  };

  // Open via /computers
  await tui.handleSlashCommand('/computers');
  await settle();
  assert.equal(tui.ui.modal, 'computers');
  let frame = tui.buildFrame(120, 32).map(tui.stripAnsi).join('\n');
  assert.match(frame, /COMPUTERS & FLEET ROLE/);
  assert.match(frame, /WinStation/);
  assert.match(frame, /VIEWER ONLY/);

  // Select second row (WinStation) and toggle with 'w' -> becomes WORK COMPUTER
  tui.handleKey('', { name: 'down' });
  tui.handleKey('w', { name: 'w' });
  await settle();
  assert.equal(computers[1].allowWorkers, true);
  frame = tui.buildFrame(120, 32).map(tui.stripAnsi).join('\n');
  assert.match(frame, /WORK COMPUTER/);
  assert.doesNotMatch(frame, /VIEWER ONLY/);

  // Close and verify /computers WinStation viewer switches it back directly
  tui.handleKey('', { name: 'escape' });
  assert.equal(tui.ui.modal, null);
  await tui.handleSlashCommand('/computers WinStation viewer');
  await settle();
  assert.equal(computers[1].allowWorkers, false);

  // Verify /fleet opens Computers modal and /settings row 7 (Computers) opens it too
  await tui.handleSlashCommand('/fleet');
  await settle();
  assert.equal(tui.ui.modal, 'computers');
  tui.handleKey('', { name: 'escape' });

  tui.ui.modal = 'settings';
  tui.ui.settingsIdx = 6;
  tui.handleKey('', { name: 'return' });
  await settle();
  assert.equal(tui.ui.modal, 'computers');
});

test('TUI sidebar: scrolls down and up one lead at a time once selection reaches the edge', async () => {
  const leads = Array.from({ length: 12 }, (_, i) => ({
    id: `lead-${String(i + 1).padStart(2, '0')}`,
    name: `Lead ${String(i + 1).padStart(2, '0')}`,
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    status: 'ready',
    branch: 'main',
    workspaceId: 'ws-main',
    workspace: '/work/main',
    computerId: 'local',
    messages: [],
  }));

  const tui = loadTui({
    fetch: async () => Response.json({ ok: true }),
    createAwayView: () => ({ banner: null, dismiss() { return false; }, scroll() { return false; }, saveExit() {} }),
    globals: { setInterval: () => ({ unref() {} }) },
  });
  tui.ui.connected = true;
  tui.ui.view = 'leads';
  tui.ui.server = {
    activeLeadId: leads[0].id,
    execMode: 'live-cli',
    providers: { claude: { id: 'claude', name: 'Claude', short: 'CLD' } },
    workspaces: [{ id: 'ws-main', name: 'Personal', path: '/work/main', computerId: 'local', computers: [{ computerId: 'local', allowWorkers: true }] }],
    leads,
  };

  // Render at 120x24: left rail bodyH = 24 - top(2) - bottom(5) = 17, list budget fits ~4 leads at once
  const renderSidebarText = () => tui.buildFrame(120, 24).map((l) => tui.stripAnsi(l).slice(0, 27)).join('\n');

  let rail = renderSidebarText();
  assert.equal(tui.ui.railScrollLeadIdx, 0);
  assert.match(rail, /Lead 01/);
  assert.doesNotMatch(rail, /Lead 12/);

  // Count how many leads are visible at topIdx = 0
  const initialVisible = leads.filter((l) => rail.includes(l.name)).length;
  assert.ok(initialVisible >= 2 && initialVisible < leads.length, `expected overflow window, got ${initialVisible}`);

  // Walk down through the initially visible rows: scroll offset MUST stay at 0 until hitting past bottom
  for (let step = 1; step < initialVisible; step++) {
    tui.ui.server.activeLeadId = leads[step].id;
    rail = renderSidebarText();
    assert.equal(tui.ui.railScrollLeadIdx, 0, `window should stay at 0 while stepping inside visible rows (step=${step})`);
    assert.ok(rail.includes(leads[step].name), `selected ${leads[step].name} must be visible`);
  }

  // Next step past the bottom MUST scroll down by EXACTLY 1 lead per step all the way to Lead 12
  for (let idx = initialVisible; idx < leads.length; idx++) {
    const prevTop = tui.ui.railScrollLeadIdx;
    tui.ui.server.activeLeadId = leads[idx].id;
    rail = renderSidebarText();
    assert.equal(tui.ui.railScrollLeadIdx, prevTop + 1, `expected scroll by 1 at index ${idx}`);
    assert.ok(rail.includes(leads[idx].name), `newly selected ${leads[idx].name} must be visible in sidebar`);
    assert.ok(!rail.includes(leads[prevTop].name), `top lead ${leads[prevTop].name} should have scrolled off`);
  }

  // Walk back up: window stays stationary until hitting above the top visible row, then scrolls up 1 at a time
  const bottomTop = tui.ui.railScrollLeadIdx;
  for (let idx = leads.length - 2; idx >= bottomTop; idx--) {
    tui.ui.server.activeLeadId = leads[idx].id;
    rail = renderSidebarText();
    assert.equal(tui.ui.railScrollLeadIdx, bottomTop, `window should stay at ${bottomTop} while walking up inside visible rows`);
    assert.ok(rail.includes(leads[idx].name));
  }
  for (let idx = bottomTop - 1; idx >= 0; idx--) {
    const prevTop = tui.ui.railScrollLeadIdx;
    tui.ui.server.activeLeadId = leads[idx].id;
    rail = renderSidebarText();
    assert.equal(tui.ui.railScrollLeadIdx, prevTop - 1, `expected upward scroll by 1 at index ${idx}`);
    assert.ok(rail.includes(leads[idx].name));
  }

  // Mouse wheel down/up over the left rail (col=5 <= lastRailWidth) scrolls rail by 1 without changing activeLeadId
  tui.handleKey('', { name: 'scroll-down', sequence: '\x1b[<65;5;8M' });
  assert.equal(tui.ui.railScrollLeadIdx, 1);
  tui.handleKey('', { name: 'scroll-up', sequence: '\x1b[<64;5;8M' });
  assert.equal(tui.ui.railScrollLeadIdx, 0);
});

test('GUI (Playwright): Fleet modal, Settings Connected Computers, SSH hosts toggle role and sidebar scrolls selected lead into view', async (t) => {
  let playwright = null;
  try { playwright = require(process.env.TEHARNESS_PLAYWRIGHT || 'playwright-core'); } catch {
    t.skip('Playwright not installed in node_modules');
    return;
  }
  const stateDir = makeTempDir(t);
  const tokenFile = path.join(stateDir, 'bridge.token');
  fs.writeFileSync(tokenFile, 'gui-role-token\n', { mode: 0o600 });

  const winPair = 'pair-' + 'f'.repeat(32);
  let winAllow = false;
  const mockBroker = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    if (req.method === 'POST' && req.url === '/v1/device/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: {
          computers: [{
            pairId: winPair,
            name: 'WinLaptopGUI',
            state: 'connected',
            folder: 'C:\\Users\\user\\Work',
            platform: 'win32',
            allowWorkers: winAllow,
            workAllowed: winAllow,
          }],
        },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/connect/allow-workers') {
      winAllow = Boolean(body.allowWorkers);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: winPair, allowWorkers: winAllow }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => mockBroker.listen(0, '127.0.0.1', resolve));
  const brokerPort = mockBroker.address().port;
  t.after(() => new Promise((resolve) => mockBroker.close(resolve)));

  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'preview',
    enableFleetHub: false,
    tesiProfile: null,
    connectConfig: { brokerUrl: `http://127.0.0.1:${brokerPort}/`, tokenFile, localName: 'HubGUI' },
  });
  const { url } = await harness.listen();
  t.after(() => harness.close());

  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
    args: ['--password-store=basic'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
    page.setDefaultTimeout(6000);
    await page.goto(url, { waitUntil: 'domcontentloaded' });

    // Open Fleet Hub modal and toggle WinLaptopGUI from Viewer only -> Work computer
    await page.click('#btn-fleet-hub');
    const fleetBtn = page.locator(`[data-fleet-pair-id="${winPair}"] [data-fleet-toggle-workers]`);
    await fleetBtn.waitFor();
    assert.equal((await fleetBtn.textContent()).trim(), 'Viewer only');
    await fleetBtn.click();
    await page.waitForFunction((pid) => {
      const b = document.querySelector(`[data-fleet-pair-id="${pid}"] [data-fleet-toggle-workers]`);
      return b && b.textContent.trim() === 'Work computer';
    }, winPair);
    assert.equal(winAllow, true);
    await page.click('#fleet-close');

    // Open Settings -> Connected Computers and toggle WinLaptopGUI back to Viewer only
    await page.click('#btn-settings');
    const pairedBtn = page.locator(`[data-toggle-paired-workers="${winPair}"]`);
    await pairedBtn.waitFor();
    assert.equal((await pairedBtn.textContent()).trim(), 'Work computer');
    await pairedBtn.click();
    await page.waitForFunction((pid) => {
      const b = document.querySelector(`[data-toggle-paired-workers="${pid}"]`);
      return b && b.textContent.trim() === 'Viewer only';
    }, winPair);
    assert.equal(winAllow, false);

    // Also verify SSH/local toggle inside Settings -> SSH worker hosts
    assert.equal(await page.locator('#settings-ssh-hosts').isVisible(), false);
    await page.locator('#settings-open-ssh-hosts').click();
    assert.equal(await page.locator('#paired-computers').isVisible(), false);
    const localToggle = page.locator('[data-toggle-comp-workers="local"]');
    await localToggle.waitFor();
    assert.equal((await localToggle.textContent()).trim(), 'Work computer');
    await localToggle.click();
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-toggle-comp-workers="local"]');
      return b && b.textContent.trim() === 'Viewer only';
    });
    await localToggle.click();
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-toggle-comp-workers="local"]');
      return b && b.textContent.trim() === 'Work computer';
    });
    await page.click('#settings-back-from-ssh');
    assert.equal(await page.locator('#paired-computers').isVisible(), true);
    assert.equal(await page.locator('#settings-ssh-hosts').isVisible(), false);
    await page.click('#settings-done');

    // Verify GUI left sidebar scrolls newly selected lead into view when walking past the bottom
    const origin = new URL(url).origin;
    const createdIds = [];
    for (let i = 1; i <= 14; i++) {
      const r = await fetch(`${url}/api/leads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ name: `SidebarLead ${String(i).padStart(2, '0')}`, provider: 'claude', mode: 'READ' }),
      });
      assert.equal(r.status, 201);
      createdIds.push((await r.json()).lead.id);
    }
    await page.setViewportSize({ width: 1280, height: 520 });
    await page.locator(`.lead-item[data-lead-id="${createdIds[13]}"]`).waitFor({ state: 'attached' });
    await page.evaluate(() => { const el = document.querySelector('#leads-list'); if (el) el.scrollTop = 0; });
    await page.locator(`.lead-item[data-lead-id="${createdIds[0]}"]`).click();
    // Walk down via Alt+] until reaching the last created lead; verify #leads-list scrolls to keep active row visible
    for (let step = 0; step < 14; step++) {
      await page.keyboard.press('Alt+]');
      await page.waitForTimeout(30);
    }
    const scrollCheck = await page.evaluate(() => {
      const list = document.querySelector('#leads-list');
      const active = list?.querySelector('.lead-item.active');
      if (!list || !active) return null;
      const lr = list.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      return {
        overflows: list.scrollHeight > list.clientHeight,
        scrollTop: list.scrollTop,
        visibleInList: ar.top >= lr.top - 2 && ar.bottom <= lr.bottom + 2,
      };
    });
    assert.ok(scrollCheck?.overflows, 'expected sidebar to overflow in 520px viewport');
    assert.ok(scrollCheck.scrollTop > 0, `expected sidebar scrollTop > 0, got ${scrollCheck.scrollTop}`);
    assert.equal(scrollCheck.visibleInList, true, 'active lead must be scrolled into view inside #leads-list');
  } finally {
    await browser.close();
  }
});
