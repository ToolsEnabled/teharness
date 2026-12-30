import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_COMPUTE_SERVER_TEMPLATES,
  sanitizeComputeServerId,
  loadComputeServersConfig,
  saveComputeServersConfig,
  upsertComputeServer,
  removeComputeServer,
  setComputeServerWorkspaceAttachment,
  listWorkspaceComputeServers,
  invokeComputeServerBridge,
  mergeComputeServerBridgeStatus,
  buildComputeServerAgentInstructions,
  parseComputeServersCommandArgs,
  formatComputeServerRow,
} from '../server/lib/compute-servers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { loadTui } from './ui-vm.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';

async function localFetch(url, opts = {}) {
  return fetch(url, {
    ...opts,
    headers: {
      Origin: new URL(url).origin,
      ...(opts.headers || {}),
    },
  });
}

test('Generic compute-servers.json defaults, CRUD persistence (0600), and zero personal data', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cs-unit-'));
  try {
    // 1. Fresh stateDir without compute-servers.json returns generic public starter templates
    const initCfg = loadComputeServersConfig(stateDir);
    assert.equal(initCfg.configured, false);
    assert.equal(initCfg.servers.length, DEFAULT_COMPUTE_SERVER_TEMPLATES.length);
    for (const s of initCfg.servers) {
      assert.doesNotMatch(
        `${s.name} ${s.hardware} ${s.billingHint}`,
        /@|\b100\.\d+\.\d+\.\d+\b|\/home\/[a-z0-9._-]+\/|rtx\s+\d{4}/i,
      );
      assert.equal(s.bridgeCommand, null);
    }

    // 2. User CRUD persists to <stateDir>/compute-servers.json with mode 0600
    const added = upsertComputeServer(stateDir, {
      id: 'cloud-blackwell-96',
      name: 'Cloud GPU 96G',
      provider: 'colab',
      hardware: 'Cloud 96 GB GPU',
      vramGb: 96,
      ramGb: 180,
      diskGb: 235,
      billingHint: '~6-9 CU/hr',
      bridgeCommand: '/usr/local/bin/example-bridge',
      slot: 'auto',
      target: 'g4',
      vmWorkspaceCapable: true,
      mirrorSyncEnabled: true,
      previewPorts: [3000, 5173],
    });
    assert.equal(added.server.id, 'cloud-blackwell-96');
    assert.equal(added.config.configured, true);
    const cfgPath = path.join(stateDir, 'compute-servers.json');
    assert.ok(fs.existsSync(cfgPath));
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);

    // 3. Reload reads persisted server cleanly
    const reloaded = loadComputeServersConfig(stateDir);
    assert.equal(reloaded.configured, true);
    assert.ok(reloaded.servers.some((s) => s.id === 'cloud-blackwell-96' && s.vramGb === 96 && s.ramGb === 180));

    // 4. Remove deletes server cleanly
    const rm = removeComputeServer(stateDir, 'cloud-blackwell-96');
    assert.equal(rm.removed, true);
    assert.ok(!loadComputeServersConfig(stateDir).servers.some((s) => s.id === 'cloud-blackwell-96'));

    // 5. Command parser & sanitizer checks
    assert.equal(sanitizeComputeServerId('My Cloud GPU!! #1'), 'my-cloud-gpu-1');
    assert.deepEqual(parseComputeServersCommandArgs(''), { ok: true, action: 'open' });
    assert.deepEqual(parseComputeServersCommandArgs('status'), { ok: true, action: 'status' });
    assert.deepEqual(parseComputeServersCommandArgs('on colab-g4 --vm'), { ok: true, action: 'on', id: 'colab-g4', launchVm: true });
    assert.deepEqual(parseComputeServersCommandArgs('off colab-g4'), { ok: true, action: 'off', id: 'colab-g4' });
    assert.deepEqual(parseComputeServersCommandArgs('sync colab-g4'), { ok: true, action: 'sync', id: 'colab-g4' });
    assert.deepEqual(parseComputeServersCommandArgs('attach colab-g4'), { ok: true, action: 'attach', id: 'colab-g4' });
    assert.deepEqual(parseComputeServersCommandArgs('vm colab-g4'), { ok: true, action: 'launch-agent', id: 'colab-g4' });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('REST /api/compute-servers ON/OFF toggle syncs mirror before stop, reuses live slot, and protects alwaysOn local host', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cs-toggle-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cs-toggle-w-'));
  const bridgeCalls = [];
  saveComputeServersConfig(stateDir, {
    defaultBridgeCommand: '/fake/compute-bridge',
    servers: [
      {
        id: 'cloud-g4',
        name: 'Cloud G4 Node',
        provider: 'colab',
        hardware: 'Cloud 96 GB GPU',
        vramGb: 96,
        ramGb: 180,
        diskGb: 235,
        slot: 'auto',
        target: 'g4',
        vmWorkspaceCapable: true,
        mirrorSyncEnabled: true,
        previewPorts: [3000, 8080],
      },
      {
        id: 'local-always-on',
        name: 'Local Workstation',
        provider: 'local',
        hardware: 'Local 16 GB GPU',
        vramGb: 16,
        ramGb: 32,
        diskGb: 256,
        alwaysOn: true,
        status: 'on',
      },
    ],
  });

  const liveState = { 'cloud-g4': 'off', 'local-always-on': 'on' };
  const srv = createHarnessServer({
    stateDir,
    workspaceDir: workDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'preview',
    probeVersionsOnStart: false,
    attachConnectors: false,
    computeServerExecImpl: async (_cmd, argv) => {
      bridgeCalls.push(argv);
      const sub = argv[0];
      if (sub === 'status') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            servers: {
              'cloud-g4': { status: liveState['cloud-g4'], healthy: liveState['cloud-g4'] === 'on', vmReady: liveState['cloud-g4'] === 'on', activeSlot: liveState['cloud-g4'] === 'on' ? 1 : null },
              'local-always-on': { status: 'on', healthy: true, gpuLive: 'Generic Local GPU', sshReady: true },
            },
          }),
        };
      }
      if (sub === 'on') {
        liveState['cloud-g4'] = 'on';
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            id: 'cloud-g4',
            status: 'on',
            healthy: true,
            gpuLive: 'Cloud 96 GB GPU',
            endpointUrl: 'http://127.0.0.1:19110/v1',
            sshReady: true,
            vmReady: true,
            vmWorkdir: '/content/vm-workspaces/ws-main',
            activeSlot: 1,
            reusedAllocation: true,
          }),
        };
      }
      if (sub === 'sync') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            id: 'cloud-g4',
            mirrorSynced: true,
            mirrorSyncedAt: '2026-12-08T21:20:00Z',
            summary: 'Synced 3 changed files from cloud-g4',
          }),
        };
      }
      if (sub === 'off') {
        const idIdx = argv.indexOf('--id');
        const id = idIdx >= 0 ? argv[idIdx + 1] : '';
        if (id === 'local-always-on') {
          return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, id, status: 'on', alwaysOn: true, note: 'Kept running' }) };
        }
        liveState['cloud-g4'] = 'off';
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            id: 'cloud-g4',
            status: 'off',
            alwaysOn: false,
            mirrorSynced: argv.includes('--sync-mirror'),
            mirrorSyncedAt: '2026-12-08T21:21:00Z',
          }),
        };
      }
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });

  const { url: base } = await srv.listen();
  try {
    const headers = { 'Content-Type': 'application/json' };
    const list1 = await (await localFetch(`${base}/api/compute-servers`, { headers })).json();
    assert.equal(list1.ok, true);
    assert.equal(list1.servers.length, 2);
    assert.equal(list1.servers.find((s) => s.id === 'local-always-on').gpuLive, 'Generic Local GPU');

    // Turn ON cloud-g4 -> passes --vm, --slot, --target and reuses live slot
    const onRes = await (await localFetch(`${base}/api/compute-servers/cloud-g4/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'on', launchVm: true }),
    })).json();
    assert.equal(onRes.ok, true);
    assert.equal(onRes.server.status, 'on');
    assert.equal(onRes.reusedAllocation, true);
    assert.equal(onRes.server.vmReady, true);
    assert.ok(bridgeCalls.some((a) => a[0] === 'on' && a.includes('--vm') && a.includes('--target') && a.includes('g4')));

    // On-demand mirror sync
    const syncRes = await (await localFetch(`${base}/api/compute-servers/cloud-g4/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'sync' }),
    })).json();
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.mirrorSynced, true);
    assert.equal(syncRes.server.lastSyncAt, '2026-12-08T21:20:00Z');

    // Turn OFF cloud-g4 -> automatically passes --sync-mirror before stopping!
    const offRes = await (await localFetch(`${base}/api/compute-servers/cloud-g4/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'off' }),
    })).json();
    assert.equal(offRes.ok, true);
    assert.equal(offRes.server.status, 'off');
    assert.equal(offRes.mirrorSynced, true);
    assert.ok(bridgeCalls.some((a) => a[0] === 'off' && a.includes('--sync-mirror')));

    // Turn OFF alwaysOn local server -> stays ON and never shuts down host!
    const localOff = await (await localFetch(`${base}/api/compute-servers/local-always-on/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'off' }),
    })).json();
    assert.equal(localOff.ok, true);
    assert.equal(localOff.alwaysOn, true);
    assert.equal(localOff.server.status, 'on');
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Strict workspace attachment isolation, one-click Google Compute workspace, and VM agent launch', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cs-ws-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cs-ws-w-'));
  saveComputeServersConfig(stateDir, {
    defaultBridgeCommand: '/fake/compute-bridge',
    servers: [
      {
        id: 'cloud-g4',
        name: 'Cloud G4 Blackwell',
        provider: 'colab',
        hardware: 'Cloud 96 GB GPU',
        vramGb: 96,
        ramGb: 180,
        diskGb: 235,
        status: 'on',
        target: 'g4',
        slot: 1,
        endpointUrl: 'http://127.0.0.1:19110/v1',
        vmWorkspaceCapable: true,
        mirrorSyncEnabled: true,
        previewPorts: [3000, 5173],
      },
    ],
  });

  const srv = createHarnessServer({
    stateDir,
    workspaceDir: workDir,
    port: 0,
    host: '127.0.0.1',
    execMode: 'preview',
    probeVersionsOnStart: false,
    attachConnectors: false,
    computeServerExecImpl: async (_cmd, argv) => {
      const sub = argv[0];
      if (sub === 'on') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            id: 'cloud-g4',
            status: 'on',
            healthy: true,
            gpuLive: 'Cloud 96 GB GPU',
            endpointUrl: 'http://127.0.0.1:19110/v1',
            vmReady: true,
            vmWorkdir: '/content/vm-workspaces/google-compute',
            activeSlot: 1,
            reusedAllocation: true,
            previewPorts: [3000, 5173],
          }),
        };
      }
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, servers: { 'cloud-g4': { status: 'on', healthy: true, vmReady: true } } }) };
    },
  });

  const { url: base } = await srv.listen();
  try {
    const headers = { 'Content-Type': 'application/json' };
    const snap0 = await (await localFetch(`${base}/api/state`, { headers })).json();
    const defaultWsId = snap0.defaultWorkspaceId;

    // 1. Create & attach dedicated "Google Compute" workspace with one call
    const gcAtt = await (await localFetch(`${base}/api/compute-servers/cloud-g4/workspaces`, {
      method: 'POST',
      headers: { ...headers, ...workspaceAdminHeaders(stateDir) },
      body: JSON.stringify({ createWorkspaceName: 'Google Compute', attached: true }),
    })).json();
    assert.equal(gcAtt.ok, true);
    assert.equal(gcAtt.workspace.name, 'Google Compute');
    const gcWsId = gcAtt.workspace.id;
    assert.notEqual(gcWsId, defaultWsId);

    // 2. Strict workspace isolation: Google Compute sees cloud-g4; unattached default workspace sees ZERO!
    const gcServers = listWorkspaceComputeServers(stateDir, gcWsId, { onlyOn: true });
    const defServers = listWorkspaceComputeServers(stateDir, defaultWsId, { onlyOn: true });
    assert.equal(gcServers.length, 1);
    assert.equal(gcServers[0].id, 'cloud-g4');
    assert.equal(defServers.length, 0, 'Unattached workspace must NEVER see sibling workspace compute server');

    const gcPrompt = buildComputeServerAgentInstructions(gcServers, gcWsId);
    const defPrompt = buildComputeServerAgentInstructions(gcServers, defaultWsId);
    assert.match(gcPrompt, /computerId="cloud-g4"/);
    assert.match(gcPrompt, /workstation_run/);
    assert.equal(defPrompt, '', 'Unattached workspace prompt must not mention compute server');

    const filteredGc = await (await localFetch(`${base}/api/compute-servers?quick=1&workspaceId=${encodeURIComponent(gcWsId)}`, { headers })).json();
    const filteredDef = await (await localFetch(`${base}/api/compute-servers?quick=1&workspaceId=${encodeURIComponent(defaultWsId)}`, { headers })).json();
    assert.equal(filteredGc.servers.length, 1);
    assert.equal(filteredDef.servers.length, 0);

    // 3. Launch VM Agent targeting cloud-g4 in Google Compute workspace
    const launched = await (await localFetch(`${base}/api/compute-servers/cloud-g4/launch-agent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: gcWsId, title: 'Colab VM Builder', useVm: true, mirrorSync: true }),
    })).json();
    assert.equal(launched.ok, true);
    assert.equal(launched.lead.name, 'Colab VM Builder');
    assert.equal(launched.lead.workspaceId, gcWsId);
    assert.equal(launched.lead.computeServer.id, 'cloud-g4');
    assert.equal(launched.lead.computeServer.vmReady, true);
    assert.equal(launched.lead.computeServer.vmWorkdir, '/content/vm-workspaces/google-compute');
    assert.deepEqual(launched.lead.computeServer.previewPorts, [3000, 5173]);
    assert.equal(launched.lead.modelInstance.endpointUrl, 'http://127.0.0.1:19110/v1');

    // 4. Detach workspace cleans up isolation immediately
    const det = await (await localFetch(`${base}/api/compute-servers/cloud-g4/workspaces`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: gcWsId, attached: false }),
    })).json();
    assert.equal(det.ok, true);
    assert.equal(listWorkspaceComputeServers(stateDir, gcWsId).length, 0);

    // 5. /api/state stays compact (under 64 KB feature-lock budget)
    const stateRaw = await (await localFetch(`${base}/api/state`, { headers })).text();
    assert.ok(Buffer.byteLength(stateRaw, 'utf8') < 64_000, 'State payload must remain under 64 KB');
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Bridge exec & status merge helpers and the TUI\'s /compute-servers', async () => {
  // 1. invokeComputeServerBridge & mergeComputeServerBridgeStatus
  const srvObj = { id: 'node-1', name: 'Node 1', provider: 'ssh', status: 'off', bridgeCommand: '/fake/bridge', vramGb: 24, ramGb: 64, diskGb: 500, attachedWorkspaces: ['ws1'] };
  const execRes = await invokeComputeServerBridge(srvObj, {}, ['exec', '--id', 'node-1', '--cwd', '/work', '--cmd', 'echo hi'], {
    execImpl: async (_cmd, argv) => {
      assert.deepEqual(argv, ['exec', '--id', 'node-1', '--cwd', '/work', '--cmd', 'echo hi']);
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, exitCode: 0, stdout: 'hi\n', stderr: '', durationMs: 12 }) };
    },
  });
  assert.equal(execRes.ok, true);
  assert.equal(execRes.stdout, 'hi\n');
  const merged = mergeComputeServerBridgeStatus([srvObj], { servers: { 'node-1': { status: 'on', healthy: true, vmReady: true, gpuLive: 'Ada 24GB' } } });
  assert.equal(merged[0].status, 'on');
  assert.equal(merged[0].vmReady, true);
  assert.match(formatComputeServerRow(merged[0]), /\[ON\] Node 1 \(node-1\)/);

  // 2. TUI VM modal opens on /compute-servers and renders server list + compute-servers.json hint
  const tui = loadTui({
    fetch: async (url) => {
      const s = String(url);
      if (s.includes('/api/compute-servers')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            configured: true,
            activeWorkspaceId: 'ws-1',
            workspaces: [{ id: 'ws-1', name: 'Google Compute' }],
            servers: [
              { id: 'cloud-g4', name: 'Cloud G4', provider: 'colab', hardware: '96G GPU', vramGb: 96, ramGb: 180, diskGb: 235, status: 'on', vmReady: true, mirrorSyncEnabled: true, activeSlot: 1, attachedWorkspaces: ['ws-1'], billingHint: '~6-9 CU/hr' },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await tui.handleSlashCommand('/compute-servers');
  assert.equal(tui.ui.modal, 'compute-servers');
  const frame = tui.stripAnsi(tui.buildFrame(120, 40));
  assert.match(frame, /COMPUTE SERVERS/);
  assert.match(frame, /Cloud G4/);
  assert.match(frame, /compute-servers\.json/);
});
