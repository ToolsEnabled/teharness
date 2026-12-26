import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  detectLocalHubHost,
  resolveConnectRemoteStateDir,
  runConnectCommand,
} from '../bin/connect-command.mjs';
import { connectStateDir, ensureIdentity } from '../server/lib/connect-pairing.mjs';
import { readRemoteHubConfig } from '../server/lib/remote-tui.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'teharness.mjs');

function makeStream() {
  let buf = '';
  return {
    write(chunk) { buf += String(chunk); return true; },
    on() {},
    text() { return buf; },
  };
}

function seedGrant(connectDir, origin = 'https://toolsenabled.ai') {
  fs.mkdirSync(connectDir, { recursive: true, mode: 0o700 });
  const id = ensureIdentity({ stateDir: connectDir, name: 'test-box' });
  fs.writeFileSync(path.join(connectDir, 'device.json'), JSON.stringify({
    deviceToken: 'dt_' + 'a'.repeat(48),
    origin,
    pairId: 'pair-' + '0'.repeat(32),
    deviceId: id.deviceId,
    account: 'tester@example.com',
    name: 'test-box',
    claimedAtMs: Date.now(),
  }, null, 2), { mode: 0o600 });
}

test('resolveConnectRemoteStateDir keeps remote-hub.json under TEHARNESS_CONNECT_STATE_DIR when set', () => {
  const custom = resolveConnectRemoteStateDir('/tmp/connect-state', '/tmp/harness-state', {
    TEHARNESS_CONNECT_STATE_DIR: '/tmp/connect-state',
  });
  assert.equal(custom, '/tmp/connect-state');

  const normal = resolveConnectRemoteStateDir('/tmp/connect-state', '/tmp/harness-state', {});
  assert.equal(normal, '/tmp/harness-state');
});

test('teharness connect --pair-only on a computer with local hub state NEVER writes remote-hub.json', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-d71-hubstate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hubState = path.join(root, 'hub-state');
  const connectDir = path.join(root, 'connect-state');
  fs.mkdirSync(hubState, { recursive: true });
  fs.writeFileSync(path.join(hubState, 'harness-state.json'), '{"workspaces":[]}\n', { mode: 0o600 });
  seedGrant(connectDir);

  const prevState = process.env.TEHARNESS_STATE_DIR;
  process.env.TEHARNESS_STATE_DIR = hubState;
  t.after(() => {
    if (prevState === undefined) delete process.env.TEHARNESS_STATE_DIR;
    else process.env.TEHARNESS_STATE_DIR = prevState;
  });

  const out = makeStream();
  const err = makeStream();
  const code = await runConnectCommand(['--pair-only'], {
    stdout: out,
    stderr: err,
    env: { ...process.env, TEHARNESS_STATE_DIR: hubState, TEHARNESS_CONNECT_STATE_DIR: connectDir },
    probeLocalHub: async () => ({ ok: false }),
  });
  assert.equal(code, 0, err.text());
  assert.equal(readRemoteHubConfig(hubState), null, 'hub state must not receive remote-hub.json');
  assert.equal(readRemoteHubConfig(connectDir), null, 'connect state must not auto-configure remote-hub.json on a hub host');
  assert.match(out.text(), /Local TEHarness hub detected/i);
});

test('teharness connect --pair-only while a local hub is actively listening NEVER writes remote-hub.json', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-d71-livehub-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const liveHubDir = path.join(root, 'live-hub');
  const emptyHarnessDir = path.join(root, 'empty-harness-state');
  const connectDir = path.join(root, 'connect-state');
  fs.mkdirSync(liveHubDir, { recursive: true });
  fs.mkdirSync(emptyHarnessDir, { recursive: true });
  seedGrant(connectDir);

  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: liveHubDir, execMode: 'preview', enableFleetHub: false, attachConnectors: false, probeVersionsOnStart: false, quiet: true });
  const bound = await hub.listen();
  t.after(() => hub.close());

  const det = await detectLocalHubHost({
    harnessStateDir: emptyHarnessDir,
    env: { TEHARNESS_PORT: String(bound.port) },
  });
  assert.equal(det.isHubHost, true);
  assert.match(det.reason || '', /listening/i);

  const prevState = process.env.TEHARNESS_STATE_DIR;
  process.env.TEHARNESS_STATE_DIR = emptyHarnessDir;
  t.after(() => {
    if (prevState === undefined) delete process.env.TEHARNESS_STATE_DIR;
    else process.env.TEHARNESS_STATE_DIR = prevState;
  });

  const out = makeStream();
  const err = makeStream();
  const code = await runConnectCommand(['--pair-only'], {
    stdout: out,
    stderr: err,
    env: { ...process.env, TEHARNESS_STATE_DIR: emptyHarnessDir, TEHARNESS_CONNECT_STATE_DIR: connectDir, TEHARNESS_PORT: String(bound.port) },
  });
  assert.equal(code, 0, err.text());
  assert.equal(readRemoteHubConfig(emptyHarnessDir), null);
  assert.equal(readRemoteHubConfig(connectDir), null);
});

test('TEHARNESS_CONNECT_STATE_DIR isolates remote-hub.json away from harness state dir on a client computer', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-d71-isolated-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const harnessState = path.join(root, 'harness-state');
  const connectDir = path.join(root, 'connect-state');
  fs.mkdirSync(harnessState, { recursive: true });
  seedGrant(connectDir);

  const prevState = process.env.TEHARNESS_STATE_DIR;
  process.env.TEHARNESS_STATE_DIR = harnessState;
  t.after(() => {
    if (prevState === undefined) delete process.env.TEHARNESS_STATE_DIR;
    else process.env.TEHARNESS_STATE_DIR = prevState;
  });

  const out = makeStream();
  const err = makeStream();
  const code = await runConnectCommand(['--pair-only'], {
    stdout: out,
    stderr: err,
    env: { ...process.env, TEHARNESS_STATE_DIR: harnessState, TEHARNESS_CONNECT_STATE_DIR: connectDir },
    probeLocalHub: async () => ({ ok: false }),
  });
  assert.equal(code, 0, err.text());
  assert.equal(readRemoteHubConfig(harnessState), null, 'harness state dir must stay untouched when TEHARNESS_CONNECT_STATE_DIR is set');
  const isolated = readRemoteHubConfig(connectDir);
  assert.equal(isolated?.transport, 'connect');
  assert.equal(isolated?.origin, 'https://toolsenabled.ai');
});

test('clean client computer without local hub auto-configures remote-hub.json and CLI hub host never flips to remote mode', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-d71-e2e-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Part A: clean client auto-configures remote-hub.json in harness state dir
  const clientHome = path.join(root, 'client-home');
  const clientHarnessState = path.join(root, 'client-harness-state');
  const clientEnv = {
    HOME: clientHome,
    LOCALAPPDATA: path.join(clientHome, 'AppData', 'Local'),
    PATH: process.env.PATH,
    TEHARNESS_STATE_DIR: clientHarnessState,
  };
  const clientConnectDefault = connectStateDir(clientEnv);
  fs.mkdirSync(clientHarnessState, { recursive: true });
  seedGrant(clientConnectDefault);

  const prevState = process.env.TEHARNESS_STATE_DIR;
  process.env.TEHARNESS_STATE_DIR = clientHarnessState;
  t.after(() => {
    if (prevState === undefined) delete process.env.TEHARNESS_STATE_DIR;
    else process.env.TEHARNESS_STATE_DIR = prevState;
  });

  const out = makeStream();
  const err = makeStream();
  const code = await runConnectCommand(['--pair-only'], {
    stdout: out,
    stderr: err,
    env: clientEnv,
    probeLocalHub: async () => ({ ok: false }),
  });
  assert.equal(code, 0, err.text());
  assert.equal(readRemoteHubConfig(clientHarnessState)?.transport, 'connect');

  // Part B: real CLI `teharness connect --pair-only` on a hub host leaves remote-hub.json absent so `teharness start` stays local
  const hubHome = path.join(root, 'hub-home');
  const hubState = path.join(root, 'hub-state');
  const hubConnect = path.join(root, 'hub-connect');
  fs.mkdirSync(hubHome, { recursive: true });
  fs.mkdirSync(hubState, { recursive: true });
  fs.writeFileSync(path.join(hubState, 'operator-token'), '0'.repeat(64) + '\n', { mode: 0o600 });
  seedGrant(hubConnect);

  const res = await execFileAsync(process.execPath, [CLI_PATH, 'connect', '--pair-only'], {
    env: {
      PATH: process.env.PATH,
      HOME: hubHome,
      TEHARNESS_STATE_DIR: hubState,
      TEHARNESS_CONNECT_STATE_DIR: hubConnect,
      TEHARNESS_PORT: '9',
    },
    timeout: 15000,
  });
  assert.match(res.stdout, /Local TEHarness hub detected/i);
  assert.equal(readRemoteHubConfig(hubState), null, 'CLI connect on hub host must not write remote-hub.json');
  assert.equal(readRemoteHubConfig(hubConnect), null, 'CLI connect on hub host must not write remote-hub.json in connect dir');
});
