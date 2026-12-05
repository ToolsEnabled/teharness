import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { workerDispatchComputers, workspaceOtherComputers } from '../web/workspaces.js';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';

import { managedComputerChoices, defaultLeadComputerId } from '../web/launch-capacity.js';

test('Automatic is the default lead target only when management is enabled and a host is available', () => {
  const hosts = [{id: 'local', name: 'Laptop'}];
  for (const state of [{}, {automaticComputeManagement: true}, {automaticComputeManagement: false}]) {
    const choices = managedComputerChoices(state, hosts);
    const managed = state.automaticComputeManagement !== false;
    assert.deepEqual(choices.map(c => c.id), managed ? ['auto', 'local'] : ['local']);
    assert.equal(defaultLeadComputerId(state, 'personal', choices, 'local'), managed ? 'auto' : 'local');
    assert.deepEqual(managedComputerChoices(state, []), []);
  }
});
const require = createRequire(import.meta.url);
const exec = promisify(execFile);

test('both clients treat online work-allowed Connect workstations as full lead hosts and never label them Fleet workers', () => {
  const ws = {id: 'w', computers: [
    {computerId: 'local', allowWorkers: true}, {computerId: 'box', allowWorkers: true},
    {computerId: 'pair-a', allowWorkers: true}, {computerId: 'pair-b', allowWorkers: false},
    {computerId: 'pair-c', allowWorkers: true},
  ]};
  const known = {
    'pair-a': {name: 'Laptop', status: 'connected', workAllowed: true},
    'pair-b': {name: 'Tablet', status: 'connected', workAllowed: false},
    'pair-c': {name: 'Tower', status: 'offline', workAllowed: false},
  };
  const dispatchable = workerDispatchComputers(
    [ws],
    {workspaceId: 'w'},
    [{id: 'local', name: 'This computer', status: 'online', reachable: true}],
    [],
    [
      {id: 'pair-a', ...known['pair-a']},
      {id: 'pair-b', ...known['pair-b']},
      {id: 'pair-c', ...known['pair-c']},
    ]
  );
  assert.deepEqual(dispatchable.map(c => c.id), ['local', 'pair-a']);
  assert.equal(dispatchable[1].allowLeads, true);
  assert.equal(dispatchable[1].name, 'Laptop');

  // Online work-allowed Connect workstation is in leadComputers, so workspaceOtherComputers only lists unavailable/viewer/offline hosts.
  const others = workspaceOtherComputers(ws, dispatchable, id => known[id]);
  assert.deepEqual(others.map(c => c.label),
    ['Tablet (Viewer only)', 'Tower (Offline)']);
  assert.ok(!others.some(c => c.label.includes('Fleet workers')));

  // If a Connect host is temporarily unavailable (not in leadComputers), it is marked Connect unavailable, never Fleet workers.
  assert.deepEqual(workspaceOtherComputers(ws, [{id: 'local'}], id => known[id]).map(c => c.label),
    ['Laptop (Connect unavailable)', 'Tablet (Viewer only)', 'Tower (Offline)']);
  assert.deepEqual(workspaceOtherComputers(undefined, [], () => ({})), []);
  // An unrelated SSH alias with the same name cannot hide an offline pair.
  assert.deepEqual(workspaceOtherComputers(ws, [{id: 'local'}, {id: 'box', name: 'TOWER'}, {id: 'pair-a', name: 'Laptop'}], id => known[id]).map(c => c.label),
    ['Tablet (Viewer only)', 'Tower (Offline)']);
  assert.deepEqual(workspaceOtherComputers(ws, [{id: 'local'}, {id: 'box'}], id => ({
    ...known[id], ...(id === 'pair-a' ? {workAllowed: false} : {}),
  })).map(c => c.label), ['Laptop (Viewer only)', 'Tablet (Viewer only)', 'Tower (Offline)']);
});

// The new-lead form in both clients chooses the workspace, offers online work-allowed Connect workstations
// alongside the local host, and only excludes viewer-only/offline peers.
test('new-lead form chooses a workspace and spawns directly on local or Connect workstations in browser and terminal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-spawn-ws-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.setHeader('content-type', 'application/json');
      if (body.op === 'probe') {
        if (body.pairId === 'pair-view') {
          res.statusCode = 403;
          res.end(JSON.stringify({ok: false, error: 'viewer_only'}));
          return;
        }
        res.end(JSON.stringify({ok: true, value: {
          platform: 'win32',
          arch: 'x64',
          cliCapabilities: {claude: true, codex: true, grok: true},
          resources: {cpuCount: 16, cpuBusyPercent: 8, totalMemBytes: 34359738368, availMemBytes: 17179869184, freeDiskBytes: 214748364800},
        }}));
        return;
      }
      res.end(JSON.stringify({ok: true, value: {computers: [
        {pairId: 'pair-test', name: 'Connected Laptop', state: 'connected', platform: 'win32', folder: '/shared', workAllowed: true, allowWorkers: true},
        {pairId: 'pair-view', name: 'Viewer Tablet', state: 'connected', platform: 'linux', folder: '/view', workAllowed: false, allowWorkers: false},
      ]}}));
    });
  });
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  const tokenFile = join(dir, 'broker-token');
  await writeFile(tokenFile, 'test-only', {mode: 0o600});
  // The SSH computer answers its reachability probe through a fixture instead of a real host.
  const probeAnswer = [PROBE_SENTINEL, 'home=/fixture', 'cli=claude', 'memAvailableKiB=4000000', 'memTotalKiB=16000000',
    'load1m=0.2', 'cores=8', `end=${PROBE_SENTINEL}`].join('\n');
  const instance = createHarnessServer({port: 0, stateDir: dir, tesiProfile: null, execMode: 'preview',
    enableFleetHub: false,
    sshCommand: 'fixture-ssh',
    runImpl: async (cmd, args) => cmd === 'fixture-ssh' && String(args.at(-1)).includes(PROBE_SENTINEL)
      ? {outcome: RUN_OUTCOME.SUCCESS, exitCode: 0, stdout: probeAnswer}
      : {outcome: RUN_OUTCOME.FAILURE, exitCode: 255, stdout: '', stderr: 'fixture offline'},
    connectConfig: {workspaceId: 'personal', workspaceIds: ['personal', 'ws-work', 'ws-remote', 'ws-viewer'],
      brokerUrl: 'http://127.0.0.1:' + broker.address().port, tokenFile}});
  try {
    const {url} = await instance.listen();
    const post = async (path, body) => {
      const r = await fetch(url + path, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
      const text = await r.text();
      assert.equal(r.status, 200, text);
      return JSON.parse(text);
    };
    await fetch(url + '/api/fleet', {method: 'POST', headers: {'content-type': 'application/json', 'x-teharness-fleet': '1'}, body: JSON.stringify({action: 'reconcile'})});
    const added = await post('/api/computers', {action: 'upsert', name: 'Build Box', sshTarget: 'build-box', probe: true});
    assert.equal(added.probe?.reachable, true, JSON.stringify(added.probeError));
    const box = added.computer.id;
    await post('/api/workspaces', {id: 'ws-work', name: 'Work', path: dir, computers: [
      {computerId: 'local', allowWorkers: true}, {computerId: box, allowWorkers: true},
      {computerId: 'pair-test', allowWorkers: true}, {computerId: 'pair-view', allowWorkers: false}]});
    await post('/api/workspaces', {id: 'ws-remote', name: 'Remote', computers: [{computerId: 'pair-test', allowWorkers: true}]});
    await post('/api/workspaces', {id: 'ws-viewer', name: 'Viewer', computers: [{computerId: 'pair-view', allowWorkers: false}]});
    const snapshot = () => fetch(url + '/api/state').then(r => r.json());
    const leadNamed = async name => {
      for (const end = Date.now() + 5000; Date.now() < end; await new Promise(r => setTimeout(r, 100))) {
        const lead = (await snapshot()).leads.find(l => l.name === name);
        if (lead) return lead;
      }
      assert.fail(`lead ${name} was not created`);
    };

    // Viewer-only Connect device is still refused as a lead host.
    const refused = await fetch(url + '/api/leads', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({name: 'Denied Viewer Lead', workspaceId: 'ws-work', computerId: 'pair-view', provider: 'claude'}),
    });
    assert.ok(refused.status === 400 || refused.status === 403, `expected refusal for viewer-only peer, got ${refused.status}`);

    // Terminal PTY: Alt+N shows Connected Laptop as a full selectable host (never Fleet workers), works in Remote,
    // refuses in Viewer-only workspace, and spawns a direct lead on Connected Laptop.
    await exec('python3', [fileURLToPath(new URL('./spawn_workspace_pty.py', import.meta.url)), url], {timeout: 40000});
    const tuiLead = await leadNamed('Picker lead');
    assert.equal(tuiLead.workspaceId, 'ws-work');
    assert.equal(tuiLead.computerId, 'pair-test');
    assert.equal(tuiLead.computerName, 'Connected Laptop');
    assert.equal(tuiLead.workspace, '/shared');

    // Forking a Connect direct lead preserves the Connect host & display name.
    const forkRes = await fetch(`${url}/api/leads/${tuiLead.id}/fork`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({name: 'Forked Connect Lead', workspaceId: 'ws-work', computerId: 'pair-test'}),
    });
    assert.equal(forkRes.status, 201, await forkRes.clone().text());
    const {lead: forked} = await forkRes.json();
    assert.equal(forked.computerId, 'pair-test');
    assert.equal(forked.computerName, 'Connected Laptop');

    let playwright = null;
    try { playwright = require(process.env.TEHARNESS_PLAYWRIGHT || 'playwright-core'); } catch { t.skip('Playwright not installed in node_modules'); return; }
    const browser = await playwright.chromium.launch({headless: true,
      executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--password-store=basic']});
    try {
      const page = await browser.newPage({viewport: {width: 1400, height: 950}});
      page.setDefaultTimeout(6000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.goto(url, {waitUntil: 'domcontentloaded'});
      // Sidebar renders human display name @Connected Laptop (never raw @pair-test).
      await page.waitForSelector('.lead-computer-pill');
      const pills = await page.locator('.lead-computer-pill').allTextContents();
      assert.ok(pills.some(p => p.includes('@Connected Laptop')), `expected @Connected Laptop pill, got ${JSON.stringify(pills)}`);
      assert.ok(!pills.some(p => p.includes('pair-test')), `raw pair id leaked into sidebar: ${JSON.stringify(pills)}`);

      await page.locator('[data-spawn-ws-id="personal"]').click();
      assert.deepEqual(await page.locator('#spawn-ws-select option').evaluateAll(o => o.map(x => x.value)),
        ['personal', 'ws-work', 'ws-remote', 'ws-viewer']);
      assert.equal(await page.locator('#spawn-ws-select').inputValue(), 'personal');
      assert.deepEqual(await page.locator('#spawn-computer option').evaluateAll(o => o.map(x => x.value)), ['auto', 'local']);
      assert.ok(await page.locator('#spawn-ws-note').isHidden());

      await page.selectOption('#spawn-ws-select', 'ws-work');
      await page.waitForFunction(() => Array.from(document.querySelectorAll('#spawn-computer option')).some(o => o.value === 'pair-test'));
      assert.deepEqual(await page.locator('#spawn-computer option').evaluateAll(o => o.map(x => x.value)), ['auto', 'local', 'pair-test']);
      await page.waitForFunction(() => document.querySelector('#spawn-ws-note').textContent.includes('Viewer Tablet (Viewer only)'));
      assert.equal(await page.locator('#spawn-ws-note').textContent(), 'Viewer Tablet (Viewer only)');
      assert.ok(!(await page.locator('#spawn-ws-note').textContent()).includes('Fleet workers'));
      assert.equal(await page.locator('#spawn-computer').inputValue(), 'auto');
      assert.ok(await page.locator('#spawn-workspace').isDisabled());
      await page.selectOption('#spawn-computer', 'local');
      assert.equal(await page.locator('#spawn-workspace').inputValue(), dir);

      // Selecting Remote (Connect-only workstation) enables spawning directly on Connected Laptop.
      await page.selectOption('#spawn-ws-select', 'ws-remote');
      await page.waitForFunction(() => document.querySelector('#spawn-computer').value === 'auto');
      assert.ok(await page.locator('#spawn-form [type=submit]').isEnabled());
      assert.ok(await page.locator('#spawn-ws-note').isHidden());
      await page.selectOption('#spawn-computer', 'pair-test');
      assert.equal(await page.locator('#spawn-workspace').inputValue(), '/shared');

      // Selecting Viewer (viewer-only) disables spawning cleanly.
      await page.selectOption('#spawn-ws-select', 'ws-viewer');
      assert.ok(await page.locator('#spawn-form [type=submit]').isDisabled());
      assert.match(await page.locator('#spawn-ws-note').textContent(), /No computer in this workspace can run a new lead\./);
      assert.match(await page.locator('#spawn-ws-note').textContent(), /Viewer Tablet \(Viewer only\)/);

      // Spawn directly on Connected Laptop in Remote workspace from GUI.
      await page.selectOption('#spawn-ws-select', 'ws-remote');
      await page.waitForFunction(() => document.querySelector('#spawn-computer').value === 'auto');
      await page.locator('#spawn-name').fill('GUI picker lead');
      const sent = page.waitForRequest(r => r.url().endsWith('/api/leads') && r.method() === 'POST');
      await page.locator('#spawn-form [type=submit]').click();
      const body = (await sent).postDataJSON();
      assert.equal(body.workspaceId, 'ws-remote');
      assert.equal(body.computerId, 'auto');
      assert.equal(body.pinComputer, false);
      assert.equal(body.workspace, undefined);
      const guiLead = await leadNamed('GUI picker lead');
      assert.equal(guiLead.workspaceId, 'ws-remote');
      assert.equal(guiLead.computerId, 'pair-test');
      assert.equal(guiLead.computerName, 'Connected Laptop');
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  } finally {
    await instance.close();
    await new Promise(resolve => broker.close(resolve));
  }
});
