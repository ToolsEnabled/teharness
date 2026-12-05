import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const RELEASE_ROOT = path.resolve(
  process.env.TEHARNESS_TEST_RELEASE_ROOT || path.join(path.dirname(new URL(import.meta.url).pathname), '..')
);
const { createPasskeySharingManager } = await import(pathToFileURL(
  path.join(RELEASE_ROOT, 'server', 'lib', 'passkey-sharing.mjs')
));
const { createMachineBridge } = await import(pathToFileURL(
  path.join(RELEASE_ROOT, 'server', 'lib', 'connect-relay.mjs')
));

const SURFACE_ID = 'pair-11111111111111111111111111111111';
const SURFACE_DEVICE_ID = 'device-111111111111111111111111';
const DESKTOP_ID = 'pair-22222222222222222222222222222222';
const DESKTOP_DEVICE_ID = 'device-222222222222222222222222';

const surfacePeer = {
  id: SURFACE_ID,
  deviceId: SURFACE_DEVICE_ID,
  name: 'Mobile-Viewer',
  status: 'connected',
  transport: 'ToolsEnabled Connect',
  workAllowed: false,
  platform: 'linux',
  passkeyShare: { enabled: false, keyPresent: false, allowedTargets: [] },
  passkeyTarget: { supported: true, mode: 'uhid' },
};

const desktopPeer = {
  id: DESKTOP_ID,
  deviceId: DESKTOP_DEVICE_ID,
  name: 'Desktop-Alpha',
  status: 'connected',
  transport: 'ToolsEnabled Connect',
  workAllowed: true,
  platform: 'linux',
  passkeyShare: null,
  passkeyTarget: { supported: true, mode: 'uhid' },
};

function makeManager({
  config = {},
  computers = [],
  peers = [],
  workspaces = [],
  host = null,
} = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-connect-rows-'));
  fs.writeFileSync(path.join(stateDir, 'passkey-sharing.json'), JSON.stringify({
    version: 1,
    enabled: false,
    scopeMode: 'computers',
    sourceComputerId: 'auto',
    targetComputerIds: [],
    targetWorkspaceIds: [],
    ...config,
  }));
  const manager = createPasskeySharingManager({
    stateDir,
    getComputers: () => computers,
    getWorkspaces: () => workspaces,
    getDefaultWorkspaceId: () => workspaces[0]?.id || null,
    getConnectDevices: async () => peers,
    getConnectHost: () => host,
    getLocalComputerName: () => 'Local-Laptop',
    allowExternalRelay: false,
    env: {
      ...process.env,
      TEHARNESS_IGNORE_EXTERNAL_RELAY: '1',
      TEHARNESS_NO_TOUCH_OVERLAY: '1',
      TEHARNESS_PASSKEY_MOCK_TARGET: '1',
    },
  });
  return { manager, stateDir };
}

async function closeManager(manager, stateDir) {
  await manager.stop();
  fs.rmSync(stateDir, { recursive: true, force: true });
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return null;
}

test('Connect pair and View-TUI session for Surface merge into one stable computer row', async () => {
  const { manager, stateDir } = makeManager({ peers: [surfacePeer] });
  try {
    manager.handleBridgeHeartbeat({
      clientId: 'view-reconnect-a',
      clientName: 'viewer-tablet-mobile',
      stableComputerId: SURFACE_ID,
      stableDeviceId: SURFACE_DEVICE_ID,
      stableComputerName: 'Mobile-Viewer',
      enabled: true,
      keyPresent: true,
      allowedTargets: [],
    });
    await manager.reconcile({ refreshConnect: true });
    const detail = await manager.getDetailedStatus({ refreshConnect: false });
    const surfaceRows = detail.devices.filter((d) =>
      d.id === SURFACE_ID || /surface/i.test(d.name)
    );
    assert.equal(surfaceRows.length, 1);
    assert.equal(surfaceRows[0].id, SURFACE_ID);
    assert.ok(!detail.devices.some((d) => d.id.startsWith('view-')));
  } finally {
    await closeManager(manager, stateDir);
  }
});

test('legacy View source and target IDs migrate to stable Surface identity and survive reconnect', async () => {
  const { manager, stateDir } = makeManager({
    config: {
      enabled: true,
      sourceComputerId: 'view-dead-session',
      targetComputerIds: ['view-dead-session'],
    },
    peers: [surfacePeer],
  });
  try {
    await manager.reconcile({ refreshConnect: true });
    manager.handleBridgeHeartbeat({
      clientId: 'view-live-a',
      clientName: 'viewer-tablet-mobile',
      stableComputerId: SURFACE_ID,
      stableDeviceId: SURFACE_DEVICE_ID,
      enabled: true,
      keyPresent: true,
      allowedTargets: [],
    });
    await manager.reconcile({ refreshConnect: false });
    let detail = await manager.getDetailedStatus({ refreshConnect: false });
    assert.equal(detail.sourceComputerId, SURFACE_ID);
    assert.deepEqual(detail.targetComputerIds, [SURFACE_ID]);
    assert.equal(detail.resolvedSource?.id, SURFACE_ID);

    manager.handleBridgeHeartbeat({ clientId: 'view-live-a', enabled: false });
    manager.handleBridgeHeartbeat({
      clientId: 'view-live-b',
      clientName: 'viewer-tablet-mobile',
      stableComputerId: SURFACE_ID,
      stableDeviceId: SURFACE_DEVICE_ID,
      enabled: true,
      keyPresent: true,
      allowedTargets: [],
    });
    await manager.reconcile({ refreshConnect: false });
    detail = await manager.getDetailedStatus({ refreshConnect: false });
    assert.equal(detail.sourceComputerId, SURFACE_ID);
    assert.equal(detail.resolvedSource?.id, SURFACE_ID);
    assert.ok(!JSON.stringify(detail).includes('view-live-b'));

    const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'passkey-sharing.json'), 'utf8'));
    assert.equal(saved.sourceComputerId, SURFACE_ID);
    assert.deepEqual(saved.targetComputerIds, [SURFACE_ID]);
  } finally {
    await closeManager(manager, stateDir);
  }
});

test('paired legacy SSH computer is one ToolsEnabled Connect target, never an SSH-labelled duplicate', async () => {
  const { manager, stateDir } = makeManager({
    computers: [{
      id: 'desktop-alpha-ssh',
      name: 'Desktop-Alpha',
      sshTarget: 'desktop-alpha',
      allowWorkers: true,
    }],
    peers: [desktopPeer],
  });
  try {
    await manager.reconcile({ refreshConnect: true });
    const detail = await manager.getDetailedStatus({ refreshConnect: false });
    const desktops = detail.devices.filter((d) => /desktop/i.test(d.name));
    assert.equal(desktops.length, 1);
    assert.equal(desktops[0].id, DESKTOP_ID);
    assert.equal(desktops[0].transport, 'ToolsEnabled Connect');
    assert.equal(desktops[0].canBeTarget, true);
    assert.ok(!detail.devices.some((d) => /^SSH/.test(d.transport)));
  } finally {
    await closeManager(manager, stateDir);
  }
});

test('passkey rows contain one named computer row per workspace with role and Connect transport', async () => {
  const workspaces = [
    {
      id: 'ws-business',
      name: 'Business',
      computerId: 'desktop-alpha-ssh',
      computers: [
        { computerId: 'desktop-alpha-ssh', allowWorkers: true },
        { computerId: DESKTOP_ID, allowWorkers: true },
        { computerId: SURFACE_ID, allowWorkers: false },
      ],
    },
    {
      id: 'ws-personal',
      name: 'Personal',
      computerId: 'desktop-alpha-ssh',
      computers: [
        { computerId: DESKTOP_ID, allowWorkers: true },
        { computerId: SURFACE_ID, allowWorkers: false },
      ],
    },
  ];
  const { manager, stateDir } = makeManager({
    config: { enabled: true, sourceComputerId: SURFACE_ID },
    computers: [{ id: 'desktop-alpha-ssh', name: 'Desktop-Alpha', sshTarget: 'desktop-alpha', allowWorkers: true }],
    peers: [surfacePeer, desktopPeer],
    workspaces,
  });
  try {
    manager.handleBridgeHeartbeat({
      clientId: 'view-workspace-source',
      clientName: 'viewer-tablet-mobile',
      stableComputerId: SURFACE_ID,
      stableDeviceId: SURFACE_DEVICE_ID,
      enabled: true,
      keyPresent: true,
      allowedTargets: [],
    });
    await manager.reconcile({ refreshConnect: true });
    const detail = await manager.getDetailedStatus({ refreshConnect: false });
    assert.ok(Array.isArray(detail.rows));
    assert.equal(detail.rows.filter((r) => r.computerId === DESKTOP_ID).length, 2);
    assert.equal(detail.rows.filter((r) => r.computerId === SURFACE_ID).length, 2);
    assert.equal(new Set(detail.rows.map((r) => r.rowId)).size, detail.rows.length);
    assert.ok(detail.rows.some((r) => r.label === 'Mobile-Viewer · Business · Viewer · ToolsEnabled Connect · key source'));
    assert.ok(detail.rows.some((r) => r.label === 'Desktop-Alpha · Personal · Work · ToolsEnabled Connect'));
    assert.ok(detail.rows.every((r) => !/pair-[0-9a-f]{32}/.test(r.label)));
  } finally {
    await closeManager(manager, stateDir);
  }
});

test('Linux target starts the existing virtual-FIDO runner through a simulated Connect relay', async () => {
  const calls = [];
  const fakeHost = {
    async request(pairId, method, requestPath, { body } = {}) {
      calls.push({ pairId, method, requestPath, body });
      if (requestPath.endsWith('/start')) {
        return { status: 200, body: Buffer.from(JSON.stringify({ ok: true, active: true, mode: 'uhid' })) };
      }
      if (requestPath.endsWith('/exchange')) {
        return { status: 200, body: Buffer.from(JSON.stringify({ ok: true, active: true, frames: [] })) };
      }
      if (requestPath.endsWith('/stop')) {
        return { status: 200, body: Buffer.from(JSON.stringify({ ok: true, stopped: true })) };
      }
      return { status: 404, body: Buffer.from('{}') };
    },
  };
  const { manager, stateDir } = makeManager({
    config: {
      enabled: true,
      sourceComputerId: SURFACE_ID,
      targetComputerIds: [DESKTOP_ID],
    },
    peers: [surfacePeer, desktopPeer],
    host: fakeHost,
  });
  try {
    manager.handleBridgeHeartbeat({
      clientId: 'view-connect-source',
      clientName: 'Mobile-Viewer',
      stableComputerId: SURFACE_ID,
      stableDeviceId: SURFACE_DEVICE_ID,
      enabled: true,
      keyPresent: true,
      allowedTargets: [DESKTOP_ID],
    });
    await manager.reconcile({ refreshConnect: true });
    const heartbeatCall = await waitFor(() => calls.find((c) =>
      c.pairId === DESKTOP_ID && c.requestPath.endsWith('/exchange')
      && Array.isArray(c.body?.frames)
      && c.body.frames.some((raw) => Buffer.from(raw, 'base64').equals(Buffer.from([0x48, 0x01])))
    ));
    assert.ok(heartbeatCall, 'expected Connect target exchange carrying key-present heartbeat');
    assert.ok(calls.some((c) => c.pairId === DESKTOP_ID && c.requestPath.endsWith('/start')));

    const detail = await manager.getDetailedStatus({ refreshConnect: false });
    const desktop = detail.devices.find((d) => d.id === DESKTOP_ID);
    assert.equal(desktop?.transport, 'ToolsEnabled Connect');
    assert.equal(desktop?.relayMode, 'connect');
    assert.equal(desktop?.relayConnected, true);
  } finally {
    await closeManager(manager, stateDir);
  }
});

test('machine bridge exposes bounded Linux target sessions and truthfully blocks Windows without a virtual-FIDO driver', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-target-bridge-'));
  const sessionId = '0123456789abcdef01234567';
  try {
    const linuxBridge = createMachineBridge({
      allowWork: true,
      folder,
      platform: 'linux',
      env: { ...process.env, TEHARNESS_PASSKEY_MOCK_TARGET: '1' },
    });
    const probe = await (await linuxBridge.fetch('/teharness/v1/probe')).json();
    assert.equal(probe.passkeyTarget?.supported, true);
    assert.equal(probe.passkeyTarget?.mode, 'uhid');

    const started = await linuxBridge.fetch('/teharness/v1/passkey/target/start', {
      method: 'POST',
      body: JSON.stringify({ sessionId, hostLabel: 'Linux target', sourceLabel: 'Surface' }),
    });
    assert.equal(started.status, 200);
    assert.equal((await started.json()).active, true);

    const exchanged = await linuxBridge.fetch('/teharness/v1/passkey/target/exchange', {
      method: 'POST',
      body: JSON.stringify({ sessionId, frames: [Buffer.from([0x48, 0x01]).toString('base64')] }),
    });
    assert.equal(exchanged.status, 200);
    assert.equal((await exchanged.json()).active, true);

    const stopped = await linuxBridge.fetch('/teharness/v1/passkey/target/stop', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    });
    assert.equal(stopped.status, 200);
    assert.equal((await stopped.json()).stopped, true);

    const windowsBridge = createMachineBridge({
      allowWork: true,
      folder,
      platform: 'win32',
      env: { ...process.env, TEHARNESS_PASSKEY_MOCK_TARGET: '1' },
    });
    const winProbe = await (await windowsBridge.fetch('/teharness/v1/probe')).json();
    assert.equal(winProbe.passkeyTarget?.supported, false);
    assert.equal(winProbe.passkeyTarget?.reason, 'windows_virtual_fido_driver_required');
    const winStart = await windowsBridge.fetch('/teharness/v1/passkey/target/start', {
      method: 'POST',
      body: JSON.stringify({ sessionId, hostLabel: 'Windows target', sourceLabel: 'Surface' }),
    });
    assert.equal(winStart.status, 409);
    assert.equal((await winStart.json()).error, 'windows_virtual_fido_driver_required');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('a relay child that exits before a heartbeat write does not crash the hub (EPIPE on stdin)', async () => {
  const { EventEmitter } = await import('node:events');
  const { Writable, PassThrough } = await import('node:stream');
  const spawned = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new Writable({
      write(_chunk, _enc, cb) {
        const err = new Error('write EPIPE');
        err.code = 'EPIPE';
        cb(err);
      },
    });
    child.kill = () => {
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
      return true;
    };
    spawned.push(child);
    return child;
  };
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-epipe-'));
  fs.writeFileSync(path.join(stateDir, 'passkey-sharing.json'), JSON.stringify({
    version: 1,
    enabled: true,
    scopeMode: 'computers',
    sourceComputerId: 'auto',
    targetComputerIds: ['c-alpha'],
    targetWorkspaceIds: [],
  }));
  const uncaught = [];
  const onUncaught = (err) => { uncaught.push(err); };
  process.on('uncaughtException', onUncaught);
  const manager = createPasskeySharingManager({
    stateDir,
    getComputers: () => [{ id: 'c-alpha', name: 'Work Alpha', sshTarget: 'alpha.example' }],
    getConnectDevices: async () => [],
    getLocalComputerName: () => 'Local-Laptop',
    allowExternalRelay: false,
    spawnImpl,
    env: { ...process.env, TEHARNESS_IGNORE_EXTERNAL_RELAY: '1', TEHARNESS_NO_TOUCH_OVERLAY: '1' },
  });
  try {
    await manager.reconcile({ refreshConnect: true });
    assert.ok(spawned.length >= 1, 'the SSH target runner should have spawned a relay child');
    await manager.reconcile({ refreshConnect: false });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(uncaught.map((e) => e.code || e.message), []);
  } finally {
    process.off('uncaughtException', onUncaught);
    await manager.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
