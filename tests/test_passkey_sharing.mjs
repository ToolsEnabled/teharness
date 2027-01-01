import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createMachineBridge } from '../server/lib/connect-relay.mjs';
import {
  PASSKEY_CTAPHID_SCRIPT_PATH,
  createPasskeySharingManager,
  createViewPasskeyClientBridge,
  createWireFrameReader,
  encodeWireFrame,
  executeLocalPasskeyCtap,
  isPasskeyTargetAllowedBySource,
  probeLocalPasskeySource,
  readViewPasskeyConfig,
  writeViewPasskeyConfig,
} from '../server/lib/passkey-sharing.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { workspaceAdminHeaders } from './helpers/hub.mjs';
import { resolveWorkspaceVault, vaultEnvironment } from '../server/lib/workspace-vault.mjs';
import { readHardwareFidoRelay } from '../server/vendor/connectors/tevault/src/browser-chrome.js';
import { runPasskeyCommand } from '../bin/passkey-command.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal valid CTAP2 GetAssertion (0x02) CBOR map: {1: "example.com", 2: h'01020304'}
// 0xa2 (map of 2) 0x01 (key 1) 0x6b "example.com" 0x02 (key 2) 0x44 0x01020304
const SAMPLE_GET_ASSERTION = Buffer.concat([
  Buffer.from([0x02, 0xa2, 0x01, 0x6b]),
  Buffer.from('example.com', 'utf8'),
  Buffer.from([0x02, 0x44, 0x01, 0x02, 0x03, 0x04]),
]);

test('CTAP2 helper enforces command allowlist, parses RP ID touch cues, and blocks PIN/reset commands', async () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-ctap-'));
  try {
    const env = {
      ...process.env,
      XDG_RUNTIME_DIR: tmpRun,
      TEHARNESS_NO_TOUCH_OVERLAY: '1',
      TEHARNESS_PASSKEY_MOCK_SERVER: '1',
      TEHARNESS_PASSKEY_MOCK_TOUCH: '1',
    };

    const probe = await probeLocalPasskeySource({ env, force: true });
    assert.equal(probe.ok, true);
    assert.equal(probe.keyPresent, true);

    const keepalives = [];
    const assertion = await executeLocalPasskeyCtap({
      ident: 'a1b2c3d4',
      cborBase64: SAMPLE_GET_ASSERTION.toString('base64'),
      program: 'firefox',
      host: 'dev-workstation',
      env,
      onKeepalive: (ka) => keepalives.push(ka),
    });
    assert.equal(assertion.ok, true);
    assert.equal(assertion.kind, 'reply');
    assert.ok(keepalives.length >= 1, 'expected UPNEEDED keepalive callback');
    assert.equal(keepalives[0].status, 2);
    assert.equal(
      keepalives[0].touchLine,
      'Security key: sign in to example.com, requested by firefox on dev-workstation'
    );

    // ClientPIN (0x06) and Reset (0x07) must be rejected fail-closed
    for (const forbiddenCmd of [0x06, 0x07]) {
      const denied = await executeLocalPasskeyCtap({
        ident: 'deadbeef',
        cborBase64: Buffer.from([forbiddenCmd, 0xa0]).toString('base64'),
        env,
      });
      assert.equal(denied.ok, false);
      assert.equal(denied.code, 0x01);
    }
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test('TEVault readHardwareFidoRelay honors TEHarness passkey sharing ON/OFF and legacy fallback', () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-vault-'));
  try {
    const legacyPath = path.join(tmpRun, 'external-key-relay.json');
    const thPath = path.join(tmpRun, 'teharness-passkey-relay.json');
    fs.writeFileSync(legacyPath, JSON.stringify({ connected: true, completed_operations: 3 }), { mode: 0o600 });

    // 1. Legacy relay works when TEHarness has not written a status override
    const fallback = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
    assert.equal(fallback.connected, true);
    assert.equal(fallback.completedOperations, 3);

    // 2. TEHarness explicit OFF overrides even an active legacy status file
    fs.writeFileSync(thPath, JSON.stringify({ enabled: false, disabledByUser: true, connected: false }), { mode: 0o600 });
    const disabled = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
    assert.equal(disabled.connected, false);
    assert.equal(disabled.source, 'teharness_disabled');

    // 3. TEHarness ON + connected reports live hardware passkey
    fs.unlinkSync(legacyPath);
    fs.writeFileSync(thPath, JSON.stringify({
      enabled: true,
      disabledByUser: false,
      connected: true,
      device: 'teharness-passkey-relay',
      completed_operations: 7,
    }), { mode: 0o600 });
    const active = readHardwareFidoRelay({ XDG_RUNTIME_DIR: tmpRun });
    assert.equal(active.connected, true);
    assert.equal(active.device, 'teharness-passkey-relay');
    assert.equal(active.completedOperations, 7);
    assert.equal(active.source, 'teharness_passkey_relay');
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test('Viewer-only Connect machine bridge shares passkeys selectively without allowing command execution', async () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-bridge-'));
  try {
    let shareCfg = { enabled: true, allowedTargets: ['local', 'work-linux-1'] };
    const env = {
      ...process.env,
      XDG_RUNTIME_DIR: tmpRun,
      TEHARNESS_NO_TOUCH_OVERLAY: '1',
      TEHARNESS_PASSKEY_MOCK_SERVER: '1',
    };
    const bridge = createMachineBridge({
      allowWork: false,
      name: 'Mobile View Tablet',
      env,
      passkeyShare: () => shareCfg,
    });

    // Viewer-only computer MUST still reject /exec
    const execRes = await bridge.fetch('/teharness/v1/exec', {
      method: 'POST',
      body: JSON.stringify({ argv: ['echo', 'hi'] }),
    });
    assert.equal(execRes.status, 403);

    // Probe advertises passkeyShare enabled + keyPresent
    const probeRes = await bridge.fetch('/teharness/v1/probe', { method: 'GET' });
    assert.equal(probeRes.status, 200);
    const probeJson = await probeRes.json();
    assert.equal(probeJson.allowWork, false);
    assert.equal(probeJson.passkeyShare.enabled, true);
    assert.equal(probeJson.passkeyShare.keyPresent, true);

    // Allowed target computer succeeds
    const okCtap = await bridge.fetch('/teharness/v1/passkey/ctap', {
      method: 'POST',
      body: JSON.stringify({
        ident: '00000001',
        cborBase64: Buffer.from([0x04]).toString('base64'),
        program: 'chrome',
        host: 'work-linux-1',
        targetId: 'work-linux-1',
      }),
    });
    assert.equal(okCtap.status, 200);
    const okData = await okCtap.json();
    assert.equal(okData.ok, true);
    assert.equal(Buffer.from(okData.dataBase64, 'base64')[0], 0x00);

    // Unselected target computer is denied
    const deniedTarget = await bridge.fetch('/teharness/v1/passkey/ctap', {
      method: 'POST',
      body: JSON.stringify({
        ident: '00000002',
        cborBase64: Buffer.from([0x04]).toString('base64'),
        targetId: 'untrusted-box',
        host: 'untrusted-box',
      }),
    });
    assert.equal(deniedTarget.status, 403);

    // Turning passkey sharing OFF on view computer denies all requests immediately
    shareCfg = { enabled: false, allowedTargets: [] };
    const offRes = await bridge.fetch('/teharness/v1/passkey/ctap', {
      method: 'POST',
      body: JSON.stringify({
        ident: '00000003',
        cborBase64: Buffer.from([0x04]).toString('base64'),
        targetId: 'local',
      }),
    });
    assert.equal(offRes.status, 403);
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test('Hub passkey sharing API, selectable targets, on/off switches, View-Client bridge, CLI, and TUI modal', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-hub-'));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-hubrun-'));
  const passkeyEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: tmpRun,
    TEHARNESS_IGNORE_EXTERNAL_RELAY: '1',
    TEHARNESS_NO_TOUCH_OVERLAY: '1',
    TEHARNESS_PASSKEY_MOCK_SERVER: '1',
    TEHARNESS_PASSKEY_MOCK_TOUCH: '1',
    TEHARNESS_PASSKEY_MOCK_TARGET: '1',
  };

  let hub = null;
  let viewBridge = null;
  try {
    const viewDir = path.join(tmpState, 'view-client');
    const savedView = writeViewPasskeyConfig(viewDir, { enabled: true, allowedTargets: ['local', 'work-alpha'] });
    assert.equal(savedView.enabled, true);
    assert.deepEqual(readViewPasskeyConfig(viewDir).allowedTargets, ['local', 'work-alpha']);
    assert.equal(isPasskeyTargetAllowedBySource(savedView.allowedTargets, 'work-alpha', 'Work Alpha'), true);
    assert.equal(isPasskeyTargetAllowedBySource(savedView.allowedTargets, 'work-beta', 'Work Beta'), false);

    hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: tmpState,
      execMode: 'live-cli',
      disableExternalPasskeyRelay: true,
      connectConfig: {},
      tesiProfile: null,
      passkeyEnv,
    });
    const { url } = await hub.listen();

    const postApi = async (pathname, body) => {
      const r = await fetch(`${url}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: url, ...workspaceAdminHeaders(tmpState) },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };

    // Add two remote computers
    const c1 = await postApi('/api/computers', { action: 'upsert', name: 'Work Alpha', sshTarget: 'alpha.example' });
    const c2 = await postApi('/api/computers', { action: 'upsert', name: 'Work Beta', sshTarget: 'beta.example' });
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);

    // Connect a View-Client bridge (simulating user's view computer running `teharness tui --share-passkey`)
    const touchEvents = [];
    viewBridge = createViewPasskeyClientBridge({
      hubUrl: url,
      clientId: 'view-surface-sim',
      clientName: 'View Laptop',
      getConfig: () => readViewPasskeyConfig(viewDir),
      onTouchChange: (ev) => touchEvents.push(ev),
      env: passkeyEnv,
      pollIntervalMs: 60,
      heartbeatIntervalMs: 1000,
    });
    viewBridge.start();

    // Wait for view client heartbeat to register
    let detail = null;
    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${url}/api/passkey-sharing`, { headers: { origin: url } });
      const d = await r.json();
      if (d.passkeySharing?.devices?.some((x) => x.id === 'view-surface-sim')) {
        detail = d.passkeySharing;
        break;
      }
      await new Promise((r2) => setTimeout(r2, 60));
    }
    assert.ok(detail, 'view client registered in /api/passkey-sharing');
    assert.equal(detail.enabled, false, 'starts disabled by default');

    // Enable passkey sharing via CLI (`teharness passkey on`) and select targets (`local` ON, `work-alpha` ON, `work-beta` OFF)
    const cliOut = [];
    const writeCapture = { write: (s) => cliOut.push(s) };
    assert.equal(await runPasskeyCommand(['on', '--url', url], { stdout: writeCapture }), 0);
    assert.equal(await runPasskeyCommand(['target', 'work-alpha', 'on', '--url', url], { stdout: writeCapture }), 0);
    assert.equal(await runPasskeyCommand(['target', 'work-beta', 'off', '--url', url], { stdout: writeCapture }), 0);

    const statusAfterOn = await (await fetch(`${url}/api/passkey-sharing`, { headers: { origin: url } })).json();
    assert.equal(statusAfterOn.passkeySharing.enabled, true);
    assert.equal(statusAfterOn.passkeySharing.resolvedSource?.id, 'view-surface-sim');
    assert.deepEqual(statusAfterOn.passkeySharing.targetComputerIds.sort(), ['local', 'work-alpha']);
    assert.equal(statusAfterOn.passkeySharing.connected, true);

    // Render TUI `--modal passkey` and `--modal computers` snapshots against the live hub
    const snapPasskey = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [
        path.join(ROOT_DIR, 'tui', 'teharness-tui.mjs'),
        '--url', url,
        '--modal', 'passkey',
        '--snapshot-ansi', '128x36',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (c) => { out += c; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`TUI exited ${code}`))));
    });
    assert.match(snapPasskey, /PASSKEY SHARING/);
    assert.match(snapPasskey, /PASSKEY ON/);

    // Turn passkey sharing OFF via CLI and verify local relay status file marks disabledByUser=true
    assert.equal(await runPasskeyCommand(['off', '--url', url], { stdout: writeCapture }), 0);
    const stOff = await (await fetch(`${url}/api/state`)).json();
    assert.equal(stOff.passkeySharing.enabled, false);
    assert.equal(stOff.passkeySharing.connected, false);
  } finally {
    if (viewBridge) await viewBridge.stop().catch(() => {});
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test('Passkey sharing supports Per-Workspace OR Per-Computer scope and enforces per-workspace isolation on shared computers', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-ws-'));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-wsrun-'));
  const passkeyEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: tmpRun,
    TEHARNESS_IGNORE_EXTERNAL_RELAY: '1',
    TEHARNESS_NO_TOUCH_OVERLAY: '1',
    TEHARNESS_PASSKEY_MOCK_SERVER: '1',
    TEHARNESS_PASSKEY_MOCK_TOUCH: '1',
    TEHARNESS_PASSKEY_MOCK_TARGET: '1',
  };

  let hub = null;
  let viewBridge = null;
  try {
    const viewDir = path.join(tmpState, 'view-client');
    writeViewPasskeyConfig(viewDir, { enabled: true, allowedTargets: ['local', 'work-alpha', 'work-beta'] });

    hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: tmpState,
      execMode: 'live-cli',
      disableExternalPasskeyRelay: true,
      connectConfig: {},
      tesiProfile: null,
      passkeyEnv,
    });
    const { url } = await hub.listen();

    const postApi = async (pathname, body) => {
      const r = await fetch(`${url}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: url, ...workspaceAdminHeaders(tmpState) },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };

    const c1 = await postApi('/api/computers', { action: 'upsert', name: 'Work Alpha', sshTarget: 'alpha.example' });
    const c2 = await postApi('/api/computers', { action: 'upsert', name: 'Work Beta', sshTarget: 'beta.example' });
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);

    // Create three workspaces sharing `local` (plus `work-alpha` on Trusted Team)
    const wsTrustedRes = await postApi('/api/workspaces', {
      action: 'upsert',
      id: 'ws-trusted',
      name: 'Trusted Team',
      computerId: 'local',
      passkeySharing: 'inherit',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: 'work-alpha', allowWorkers: true },
      ],
    });
    const wsIsolatedRes = await postApi('/api/workspaces', {
      action: 'upsert',
      id: 'ws-isolated',
      name: 'Untrusted Sandbox',
      computerId: 'local',
      passkeySharing: 'inherit',
      computers: [{ computerId: 'local', allowWorkers: true }],
    });
    const wsBlockedRes = await postApi('/api/workspaces', {
      action: 'upsert',
      id: 'ws-blocked',
      name: 'Strict No-Key',
      computerId: 'local',
      passkeySharing: 'off',
      computers: [{ computerId: 'local', allowWorkers: true }],
    });
    assert.equal(wsTrustedRes.status, 200);
    assert.equal(wsIsolatedRes.status, 200);
    assert.equal(wsBlockedRes.status, 200);
    assert.equal(wsBlockedRes.json.workspace.passkeySharing, 'off');

    viewBridge = createViewPasskeyClientBridge({
      hubUrl: url,
      clientId: 'view-ws-sim',
      clientName: 'View Laptop',
      getConfig: () => readViewPasskeyConfig(viewDir),
      env: passkeyEnv,
      pollIntervalMs: 60,
      heartbeatIntervalMs: 1000,
    });
    viewBridge.start();

    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${url}/api/passkey-sharing`, { headers: { origin: url } });
      const d = await r.json();
      if (d.passkeySharing?.devices?.some((x) => x.id === 'view-ws-sim')) break;
      await new Promise((r2) => setTimeout(r2, 60));
    }

    const cliOut = [];
    const writeCapture = { write: (s) => cliOut.push(s) };
    assert.equal(await runPasskeyCommand(['on', '--url', url], { stdout: writeCapture }), 0);
    assert.equal(await runPasskeyCommand(['mode', 'workspaces', '--url', url], { stdout: writeCapture }), 0);
    assert.equal(await runPasskeyCommand(['workspace', 'Trusted Team', 'on', '--url', url], { stdout: writeCapture }), 0);

    const pkWs = (await (await fetch(`${url}/api/passkey-sharing`, { headers: { origin: url } })).json()).passkeySharing;
    assert.equal(pkWs.scopeMode, 'workspaces');
    assert.deepEqual(pkWs.targetWorkspaceIds, ['ws-trusted']);
    assert.deepEqual([...pkWs.effectiveTargetComputerIds].sort(), ['local', 'work-alpha']);

    const byWsId = new Map(pkWs.workspaces.map((w) => [w.id, w]));
    assert.equal(byWsId.get('ws-trusted')?.effectiveAllowed, true);
    assert.equal(byWsId.get('ws-isolated')?.effectiveAllowed, false);
    assert.equal(byWsId.get('ws-blocked')?.effectiveAllowed, false);

    // Simulate active physical relay status file on `local`, then verify workspace-level isolation!
    fs.writeFileSync(
      path.join(tmpRun, 'teharness-passkey-relay.json'),
      JSON.stringify({ enabled: true, disabledByUser: false, connected: true, device: 'teharness-passkey-relay' }),
      { mode: 0o600 }
    );
    const stateWorkspaces = (await (await fetch(`${url}/api/state`)).json()).workspaces;
    const trustedVaultScope = resolveWorkspaceVault({
      stateDir: tmpState,
      workspaces: stateWorkspaces,
      workspaceId: 'ws-trusted',
      passkeyAllowed: byWsId.get('ws-trusted').effectiveAllowed,
    });
    const isolatedVaultScope = resolveWorkspaceVault({
      stateDir: tmpState,
      workspaces: stateWorkspaces,
      workspaceId: 'ws-isolated',
      passkeyAllowed: byWsId.get('ws-isolated').effectiveAllowed,
    });
    const trustedEnv = vaultEnvironment(trustedVaultScope, passkeyEnv);
    const isolatedEnv = vaultEnvironment(isolatedVaultScope, passkeyEnv);
    assert.equal(readHardwareFidoRelay(trustedEnv).connected, true, 'enabled workspace sees live hardware passkey');
    assert.equal(isolatedEnv.TEVAULT_HARDWARE_SECURITY_KEY, '0');
    assert.equal(readHardwareFidoRelay(isolatedEnv).connected, false, 'disabled workspace on SAME computer is isolated from passkey');

    // Render TUI `--modal passkey` in Per-Workspace mode
    const snapWsPasskey = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [
        path.join(ROOT_DIR, 'tui', 'teharness-tui.mjs'),
        '--url', url,
        '--modal', 'passkey',
        '--snapshot-ansi', '128x36',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (c) => { out += c; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`TUI exited ${code}`))));
    });
    assert.match(snapWsPasskey, /Per Workspace/);
    assert.match(snapWsPasskey, /Trusted Team/);
    assert.match(snapWsPasskey, /Untrusted Sandbox/);
    assert.match(snapWsPasskey, /BLOCKED \(WS POLICY\)/);

    // Switch back to Per-Computer mode (`local` enabled, `work-beta` disabled):
    // `ws-blocked` (`passkeySharing: 'off'`) must STILL block passkey, while a workspace with `passkeySharing: 'on'` on `work-beta` activates `work-beta`.
    assert.equal(await runPasskeyCommand(['mode', 'computers', '--url', url], { stdout: writeCapture }), 0);
    assert.equal(await runPasskeyCommand(['targets', 'local', '--url', url], { stdout: writeCapture }), 0);
    await postApi('/api/workspaces', {
      action: 'upsert',
      id: 'ws-beta-explicit',
      name: 'Beta Always-On',
      computerId: 'work-beta',
      passkeySharing: 'on',
      computers: [{ computerId: 'work-beta', allowWorkers: true }],
    });

    const pkComp = (await (await fetch(`${url}/api/passkey-sharing`, { headers: { origin: url } })).json()).passkeySharing;
    assert.equal(pkComp.scopeMode, 'computers');
    assert.deepEqual([...pkComp.effectiveTargetComputerIds].sort(), ['local', 'work-beta']);
    const compWsMap = new Map(pkComp.workspaces.map((w) => [w.id, w]));
    assert.equal(compWsMap.get('ws-isolated')?.effectiveAllowed, true, 'inherits enabled local computer');
    assert.equal(compWsMap.get('ws-blocked')?.effectiveAllowed, false, 'explicit off policy overrides enabled local computer');
    assert.equal(compWsMap.get('ws-beta-explicit')?.effectiveAllowed, true, 'explicit on policy enables workspace even when computer not in targetComputerIds');

    const blockedScope = resolveWorkspaceVault({
      stateDir: tmpState,
      workspaces: (await (await fetch(`${url}/api/state`)).json()).workspaces,
      workspaceId: 'ws-blocked',
      passkeyAllowed: compWsMap.get('ws-blocked').effectiveAllowed,
    });
    assert.equal(readHardwareFidoRelay(vaultEnvironment(blockedScope, passkeyEnv)).connected, false);
  } finally {
    if (viewBridge) await viewBridge.stop().catch(() => {});
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test('Interactive PTY: /passkey, /computers, /settings, and /accounts menus update live in-place without reopening', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-pty-'));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-ptyrun-'));
  const passkeyEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: tmpRun,
    TEHARNESS_IGNORE_EXTERNAL_RELAY: '1',
    TEHARNESS_NO_TOUCH_OVERLAY: '1',
    TEHARNESS_PASSKEY_MOCK_SERVER: '1',
    TEHARNESS_PASSKEY_MOCK_TOUCH: '1',
    TEHARNESS_PASSKEY_MOCK_TARGET: '1',
  };

  let hub = null;
  try {
    hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: tmpState,
      execMode: 'preview',
      disableExternalPasskeyRelay: true,
      connectConfig: {},
      tesiProfile: null,
      passkeyEnv,
    });
    const { url } = await hub.listen();

    const postApi = async (pathname, body) => {
      const r = await fetch(`${url}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: url, ...workspaceAdminHeaders(tmpState) },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };

    await postApi('/api/computers', { action: 'upsert', name: 'Work Alpha', sshTarget: 'alpha.example' });
    await postApi('/api/workspaces', {
      action: 'upsert',
      id: 'ws-live-menu',
      name: 'Live Menu Workspace',
      computerId: 'local',
      passkeySharing: 'inherit',
      computers: [
        { computerId: 'local', allowWorkers: true },
        { computerId: 'work-alpha', allowWorkers: true },
      ],
    });

    const ptyScript = `
import fcntl, os, pty, re, select, signal, struct, subprocess, sys, termios, time

url = sys.argv[1]
node_bin = sys.argv[2]
tui_path = sys.argv[3]

ANSI_RE = re.compile(r'\\x1b(?:\\[[0-9;?]*[A-Za-z]|\\].*?(?:\\x07|\\x1b\\\\))')
buf = ''

master_fd, slave_fd = pty.openpty()
fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack('HHHH', 42, 144, 0, 0))
proc = subprocess.Popen(
    [node_bin, tui_path, '--url', url],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    env={**os.environ, 'TERM': 'xterm-256color'},
    close_fds=True,
    preexec_fn=os.setsid,
)
os.close(slave_fd)

class Child:
    def send(self, text):
        time.sleep(0.05)
        os.write(master_fd, text.encode('utf-8'))
    def close(self, force=True):
        try:
            os.close(master_fd)
        except OSError:
            pass
        if proc.poll() is None:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except OSError:
                proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                if force:
                    try:
                        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                    except OSError:
                        proc.kill()
                    proc.wait(timeout=2)

child = Child()

def wait_plain(substr, timeout=5.0):
    global buf
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        r, _, _ = select.select([master_fd], [], [], min(0.08, max(0.01, deadline - time.monotonic())))
        if r:
            try:
                chunk = os.read(master_fd, 16384)
                if chunk:
                    buf += chunk.decode('utf-8', errors='replace')
            except OSError:
                pass
        plain = ANSI_RE.sub('', buf)
        if substr in plain:
            return plain
    raise AssertionError(f'Timed out waiting for {substr!r} in TUI output; tail={ANSI_RE.sub("", buf)[-600:]!r}')

try:
    wait_plain('MAIN LEAD')

    # 1. Open /passkey ONCE and verify live in-place updates for master ON/OFF, scope switch, and workspace toggle!
    buf = ''
    child.send('/passkey\\r')
    wait_plain('PASSKEY SHARING')
    wait_plain('Per Computer')

    buf = ''
    child.send('t')
    wait_plain('ON')

    buf = ''
    child.send('m')
    wait_plain('Live Menu Workspace')
    wait_plain('PASSKEY OFF')

    # Select Live Menu Workspace and toggle ON without closing /passkey!
    state_pk = __import__('json').load(__import__('urllib.request').request.urlopen(url + '/api/passkey-sharing'))['passkeySharing']
    ws_idx = next(i for i, w in enumerate(state_pk['workspaces']) if w['id'] == 'ws-live-menu')
    for _ in range(ws_idx):
        child.send('\\x1b[B')
    buf = ''
    child.send('\\r')
    wait_plain('PASSKEY ON')

    def close_modal():
        global buf
        child.send('\\x1b')
        time.sleep(0.35)
        drain_until = time.monotonic() + 0.15
        while time.monotonic() < drain_until:
            r, _, _ = select.select([master_fd], [], [], 0.05)
            if not r:
                break
            try:
                chunk = os.read(master_fd, 16384)
                if not chunk:
                    break
            except OSError:
                break
        buf = ''

    # 2. Close /passkey, open /computers ONCE, verify KEY ON (WS) badge AND live Work <-> Viewer Only toggle in-place!
    close_modal()
    child.send('/computers\\r')
    wait_plain('COMPUTERS & FLEET ROLE')
    wait_plain('KEY ON (WS)')

    child.send('\\x1b[B')  # Move to Work Alpha
    buf = ''
    child.send('w')
    wait_plain('VIEWER ONLY')
    buf = ''
    child.send('w')
    wait_plain('WORK COMPUTER')

    # 3. Open /settings ONCE and verify in-place toggle of Exec Mode (preview -> live-cli) without reopening!
    close_modal()
    child.send('/settings\\r')
    wait_plain('TEHARNESS SETTINGS')
    wait_plain('Per Workspace')
    buf = ''
    child.send(' ')
    wait_plain('Live CLI')
    buf = ''
    child.send('y')
    wait_plain('LIVE CLI')

    # 4. Open /accounts ONCE and verify in-place toggle of account ON -> OFF without reopening!
    close_modal()
    child.send('/accounts\\r')
    wait_plain('LOCAL TELOGINS')
    buf = ''
    child.send(' ')
    wait_plain('OFF')

    print('PTY_LIVE_MENUS_OK')
finally:
    child.close(force=True)
`;
    const ptyOut = await new Promise((resolve, reject) => {
      const p = spawn('python3', ['-I', '-B', '-c', ptyScript, url, process.execPath, path.join(ROOT_DIR, 'tui', 'teharness-tui.mjs')], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      p.stdout.setEncoding('utf8');
      p.stderr.setEncoding('utf8');
      p.stdout.on('data', (c) => { out += c; });
      p.stderr.on('data', (c) => { err += c; });
      p.on('error', reject);
      p.on('close', (rc) => (rc === 0 ? resolve(out) : reject(new Error(err || out || `rc=${rc}`))));
    });
    assert.match(ptyOut, /PTY_LIVE_MENUS_OK/);
  } finally {
    if (hub) await hub.close().catch(() => {});
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test('Real Linux kernel /dev/uhid <-> /dev/hidraw* FIDO2 virtual security key round-trip', async (t) => {
  try {
    fs.accessSync('/dev/uhid', fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    t.skip('/dev/uhid not writable on this runner');
    return;
  }
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-uhid-'));
  const statusFile = path.join(tmpRun, 'teharness-passkey-relay.json');
  writeViewPasskeyConfig(tmpRun, { enabled: true }); // the view computer's own opt-in for its SSH source
  const env = {
    ...process.env,
    TEHARNESS_STATE_DIR: tmpRun,
    XDG_RUNTIME_DIR: tmpRun,
    TEHARNESS_IGNORE_EXTERNAL_RELAY: '1',
    TEHARNESS_NO_TOUCH_OVERLAY: '1',
    TEHARNESS_PASSKEY_MOCK_SERVER: '1',
    TEHARNESS_PASSKEY_MOCK_TOUCH: '1',
  };

  // Wire `--stdio-server` <-> `--uhid-stdio` directly and exercise the real kernel /dev/hidrawN node!
  const srv = spawn('python3', ['-I', '-B', PASSKEY_CTAPHID_SCRIPT_PATH, '--stdio-server'], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const uhid = spawn('python3', [
    '-I', '-B', PASSKEY_CTAPHID_SCRIPT_PATH,
    '--uhid-stdio',
    '--no-avoid-duplicate',
    '--host-label', 'kernel-test-host',
    '--source-label', 'view-test-host',
    '--status-path', statusFile,
  ], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });

  srv.stdout.pipe(uhid.stdin);
  uhid.stdout.pipe(srv.stdin);

  try {
    // Wait for statusFile to report connected: true and kernel /dev/hidrawN to appear
    let hidrawPath = null;
    for (let i = 0; i < 40; i += 1) {
      try {
        const st = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        if (st.connected === true) {
          for (const entry of fs.readdirSync('/sys/class/hidraw')) {
            const uev = fs.readFileSync(`/sys/class/hidraw/${entry}/device/uevent`, 'utf8');
            if (uev.includes('HID_NAME=TEHarness Passkey Relay')) {
              const cand = `/dev/${entry}`;
              try {
                fs.accessSync(cand, fs.constants.R_OK | fs.constants.W_OK);
                hidrawPath = cand;
                break;
              } catch {}
            }
          }
        }
      } catch {}
      if (hidrawPath) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    if (!hidrawPath) {
      t.skip('Kernel created /dev/uhid node without user uaccess ACL in this session');
      return;
    }

    // Drive a real CTAPHID_INIT + CTAPHID_CBOR GetAssertion over the kernel /dev/hidrawN device!
    const pyCheck = await new Promise((resolve, reject) => {
      const code = `
import json, sys
sys.path.insert(0, ${JSON.stringify( path.dirname(PASSKEY_CTAPHID_SCRIPT_PATH) )})
import importlib.util
spec = importlib.util.spec_from_file_location("pk", ${JSON.stringify(PASSKEY_CTAPHID_SCRIPT_PATH)})
pk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pk)
ch = pk.DirectHidrawChannel(${JSON.stringify(hidrawPath)})
ka_seen = []
info = ch.call_cbor(b"\\x04", on_keepalive=lambda s: ka_seen.append(int(s)), timeout=5.0)
assertion = ch.call_cbor(bytes.fromhex(${JSON.stringify(SAMPLE_GET_ASSERTION.toString('hex'))}), on_keepalive=lambda s: ka_seen.append(int(s)), timeout=5.0)
ch.close()
print(json.dumps({"infoHex": info.hex(), "assertStatus": assertion[0], "keepalives": ka_seen}))
`;
      const p = spawn('python3', ['-I', '-B', '-c', code], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.setEncoding('utf8');
      p.stderr.setEncoding('utf8');
      p.stdout.on('data', (c) => { out += c; });
      p.stderr.on('data', (c) => { err += c; });
      p.on('error', reject);
      p.on('close', (rc) => (rc === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(err || `rc=${rc}`))));
    });

    assert.equal(pyCheck.infoHex.startsWith('00'), true, 'GetInfo returned CTAP2_OK (0x00)');
    assert.equal(pyCheck.assertStatus, 0x00, 'GetAssertion returned CTAP2_OK (0x00)');
    assert.ok(pyCheck.keepalives.includes(2), 'Kernel hidraw client received CTAPHID_KEEPALIVE UPNEEDED (2)');

    const stAfter = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    assert.equal(stAfter.completed_operations, 2);
  } finally {
    try { srv.kill('SIGTERM'); } catch {}
    try { uhid.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 120));
    try { if (srv.exitCode === null) srv.kill('SIGKILL'); } catch {}
    try { if (uhid.exitCode === null) uhid.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test('Passkey sharing auto-rebinds stale ephemeral view-* source IDs and propagates external relay + touch-cue state', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-rebind-'));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pk-rebind-run-'));
  try {
    fs.writeFileSync(path.join(tmpState, 'passkey-sharing.json'), JSON.stringify({
      version: 1,
      enabled: true,
      scopeMode: 'computers',
      sourceComputerId: 'view-deadbeef',
      targetComputerIds: ['local'],
      targetWorkspaceIds: [],
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(tmpRun, 'external-key-relay.json'), JSON.stringify({
      connected: true,
      operation_pending: false,
      completed_operations: 0,
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(tmpRun, 'key-touch-cue.json'), JSON.stringify({
      touch: false,
    }), { mode: 0o600 });

    let stateChanges = 0;
    const mgr = createPasskeySharingManager({
      stateDir: tmpState,
      accessPath: (p) => p,
      getComputers: () => [{ id: 'local', name: 'This computer', local: true }],
      getWorkspaces: () => [{ id: 'ws-main', name: 'Main', computerId: 'local' }],
      getDefaultWorkspaceId: () => 'ws-main',
      allowExternalRelay: true,
      onStateChanged: () => { stateChanges += 1; },
      env: { ...process.env, XDG_RUNTIME_DIR: tmpRun, TEHARNESS_PASSKEY_MOCK_TARGET: '1' },
    });
    try {
      mgr.start();
      // Register reconnected view TUI client with a fresh ephemeral view-* ID.
      mgr.handleBridgeHeartbeat({
        clientId: 'view-99887766',
        clientName: 'Viewer-Laptop',
        enabled: true,
        keyPresent: true,
        deviceName: 'Security Key',
      });
      const detail = await mgr.getDetailedStatus({ refreshConnect: false });
      assert.equal(detail.connected, true);
      assert.equal(detail.resolvedSource?.id, 'view-99887766');
      assert.equal(detail.resolvedSource?.keyPresent, true);
      assert.ok(detail.activeTargets.includes('local'));

      // Flipping local key-touch-cue.json notifies listeners and sets touchRequired=true.
      const beforeChanges = stateChanges;
      fs.writeFileSync(path.join(tmpRun, 'key-touch-cue.json'), JSON.stringify({
        touch: true,
        rp: 'example.test',
      }), { mode: 0o600 });
      for (let i = 0; i < 20 && stateChanges === beforeChanges; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const pub = mgr.getPublicState();
      assert.equal(pub.touchRequired, true);
      assert.ok(stateChanges > beforeChanges, 'touch-cue flip triggered state notification');
    } finally {
      await mgr.stop();
    }
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});
