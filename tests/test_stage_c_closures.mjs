import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { computerRuntimeDir } from '../bin/computer-command.mjs';
import {
  resolveOverlayPath,
  loadRuntimeOverlayConfig,
} from '../server/lib/runtime-overlay.mjs';
import { installedStateDirectory, userStateDirectory } from '../server/lib/state-migration.mjs';
import { defaultHostKnowledgeConfig } from '../server/lib/workspace-knowledge.mjs';
import { resolveMicroVmGuestImage } from '../server/lib/workspace-microvm.mjs';
import { resolveRuntimeDir } from '../server/lib/passkey-sharing.mjs';
import { defaultSpendPolicy } from '../server/vendor/connectors/tevault/src/spend-policy.js';
import { readHardwareFidoRelay } from '../server/vendor/connectors/tevault/src/browser-chrome.js';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(ROOT_DIR, 'bin', 'teharness.mjs');

function mkTempDir(t, prefix = 'teh-stage-c-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('computerRuntimeDir and resolveRuntimeDir work cleanly across Windows, macOS, and Linux without requiring process.getuid or a hardcoded UID', () => {
  const cardId = 'a'.repeat(32);

  // Windows: process.getuid is undefined and XDG_RUNTIME_DIR is unset
  const winDir = computerRuntimeDir(cardId, { platform: 'win32', env: { USERNAME: 'alice' }, getuid: undefined });
  assert.ok(winDir.endsWith(path.join('teharness-runtime-alice', 'teharness-computer', cardId)));
  assert.ok(!winDir.includes('/run/user/'), 'Windows must never construct /run/user/<uid>');

  // macOS: XDG_RUNTIME_DIR unset, never uses Linux-only /run/user/<uid>
  const macDir = computerRuntimeDir(cardId, { platform: 'darwin', env: {}, getuid: () => 501 });
  assert.ok(macDir.endsWith(path.join('teharness-runtime-501', 'teharness-computer', cardId)));
  assert.ok(!macDir.includes('/run/user/'), 'macOS must never construct /run/user/<uid>');

  // macOS/Windows with explicit XDG_RUNTIME_DIR honors it
  const customDir = computerRuntimeDir(cardId, { platform: 'darwin', env: { XDG_RUNTIME_DIR: '/tmp/custom-xdg' }, getuid: () => 501 });
  assert.equal(customDir, path.join('/tmp/custom-xdg', 'teharness-computer', cardId));

  // Linux without XDG bus socket uses /run/user/<uid> dynamically (never hardcoded 1000)
  const linuxDir = computerRuntimeDir(cardId, { platform: 'linux', env: {}, getuid: () => 2345 });
  assert.equal(linuxDir, path.join('/run/user/2345', 'teharness-computer', cardId));

  // Linux fallback if getuid is absent
  const linuxNoUid = computerRuntimeDir(cardId, { platform: 'linux', env: { USER: 'bob' }, getuid: undefined });
  assert.ok(linuxNoUid.endsWith(path.join('teharness-runtime-bob', 'teharness-computer', cardId)));

  // passkey-sharing resolveRuntimeDir honors XDG_RUNTIME_DIR cleanly
  assert.equal(resolveRuntimeDir({ XDG_RUNTIME_DIR: '/tmp/pk-xdg' }), '/tmp/pk-xdg');

  // Verify every cross-OS runtime helper uses per-user `teharness-runtime-<suffix>` (never bare `teharness-runtime`)
  for (const rel of [
    'bin/computer-command.mjs',
    'server/lib/website-sign-in.mjs',
    'tui/computer/browser-sign-in.mjs',
    'server/lib/passkey-sharing.mjs',
    'server/lib/passkey-ctaphid.py',
    'server/vendor/connectors/tevault/src/browser-chrome.js',
  ]) {
    const src = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    assert.ok(/teharness-runtime-|computerRuntimeDir/.test(src), `${rel} must use per-user teharness-runtime-<suffix>`);
    assert.equal(/['"]teharness-runtime['"]/.test(src), false, `${rel} must not use bare shared teharness-runtime`);
  }
});

test('installedStateDirectory protects macOS/Linux standalone bundles and Homebrew installs from upgrade data loss (#66 #10)', (t) => {
  const prevStateEnv = process.env.TEHARNESS_STATE_DIR;
  delete process.env.TEHARNESS_STATE_DIR;
  t.after(() => {
    if (prevStateEnv === undefined) delete process.env.TEHARNESS_STATE_DIR;
    else process.env.TEHARNESS_STATE_DIR = prevStateEnv;
  });

  // Standalone bundle layout: <bundle>/app with sibling <bundle>/runtime -> MUST resolve to userStateDirectory()!
  const bundleRoot = mkTempDir(t, 'TEHarness-0.1.0-macos-arm64-');
  const appDir = path.join(bundleRoot, 'app');
  const runtimeDir = path.join(bundleRoot, 'runtime');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  assert.equal(installedStateDirectory(appDir), userStateDirectory(),
    'standalone bundle app/ with sibling runtime/ must store state in userStateDirectory() so upgrades never delete user state');

  // Homebrew prefix layout -> MUST resolve to userStateDirectory()!
  assert.equal(installedStateDirectory('/opt/homebrew/Cellar/teharness/0.1.0/libexec/app'), userStateDirectory(),
    'Homebrew Cellar prefix must store state in userStateDirectory()');
  assert.equal(installedStateDirectory('/usr/local/Cellar/teharness/0.1.0/libexec/app'), userStateDirectory());
});

test('portability defaults never hardcode owner knowledge revisions, microvm paths, device names, or internal ports (#66 #1-#4, #9)', (t) => {
  const emptyHome = mkTempDir(t, 'teh-empty-home-');

  // #1: build-microvm-image.sh contains zero personal home paths or private deploy dir names
  const vmScript = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'build-microvm-image.sh'), 'utf8');
  assert.ok(!/\/home\/[a-z0-9_-]+\//i.test(vmScript), 'build-microvm-image.sh must not hardcode a personal home directory');
  assert.ok(!vmScript.includes(['teharness', 'live'].join('-')), 'build-microvm-image.sh must not hardcode a private deploy directory');

  // #2: resolveMicroVmGuestImage honors clean env.HOME and never leaks host os.userInfo().homedir or private deploy dir
  const vmImg = resolveMicroVmGuestImage(null, { HOME: emptyHome });
  assert.equal(vmImg.ready, false);
  assert.ok(!String(vmImg.dir || '').includes(['teharness', 'live'].join('-')));

  // #3: defaultHostKnowledgeConfig is strictly opt-in via TEHARNESS_HOST_KNOWLEDGE_CONFIG
  assert.equal(defaultHostKnowledgeConfig({ HOME: emptyHome }), null);
  const customKnowledgeCfg = path.join(emptyHome, 'knowledge-server.json');
  fs.writeFileSync(customKnowledgeCfg, '{}');
  assert.equal(defaultHostKnowledgeConfig({ TEHARNESS_HOST_KNOWLEDGE_CONFIG: customKnowledgeCfg }), path.resolve(customKnowledgeCfg));

  // #4: readHardwareFidoRelay uses generic teharness-passkey-relay device name (never hardware-specific vendor names)
  const envRelay = readHardwareFidoRelay({ TEVAULT_HARDWARE_SECURITY_KEY: '1' });
  assert.equal(envRelay.connected, true);
  assert.equal(envRelay.device, 'teharness-passkey-relay');

  // #9: spend-policy defaultSpendPolicy has null approvalWebhookUrl unless env configured (no hardcoded loopback port)
  const prevHook = process.env.TEVAULT_APPROVAL_WEBHOOK_URL;
  delete process.env.TEVAULT_APPROVAL_WEBHOOK_URL;
  try {
    assert.equal(defaultSpendPolicy().approvalWebhookUrl, null);
  } finally {
    if (prevHook !== undefined) process.env.TEVAULT_APPROVAL_WEBHOOK_URL = prevHook;
  }
});

test('server close() finishes within bounded deadline even with live keep-alive socket and open SSE stream (D278)', async (t) => {
  const stateDir = mkTempDir(t, 'teh-close-bound-');
  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'preview',
    enableFleetHub: false,
    attachConnectors: false,
    probeVersionsOnStart: false,
    localLlmUrl: '',
    apiUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    closeTimeoutMs: 600,
  });
  const { port, url } = await harness.listen();

  // Create a state change so shutdown must flush durable state cleanly
  const leadRes = await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Bounded Close Lead', provider: 'claude', folder: stateDir }),
  });
  assert.equal(leadRes.status, 201);

  // Hold open a raw HTTP keep-alive socket AND a live SSE /api/stream connection
  const keepAliveSock = net.createConnection({ host: '127.0.0.1', port });
  t.after(() => keepAliveSock.destroy());
  await new Promise((resolve, reject) => {
    keepAliveSock.once('connect', resolve);
    keepAliveSock.once('error', reject);
  });
  keepAliveSock.write('GET /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
  await new Promise((resolve) => keepAliveSock.once('data', resolve));

  const sseReq = http.get(`${url}/api/stream`);
  t.after(() => sseReq.destroy());
  await new Promise((resolve, reject) => {
    sseReq.once('response', (res) => {
      res.resume();
      resolve();
    });
    sseReq.once('error', reject);
  });

  // Call close() while both sockets are still open -> must finish well under 2.5s (never 90s SIGKILL!)
  const started = Date.now();
  await harness.close();
  const elapsedMs = Date.now() - started;
  assert.ok(elapsedMs < 2500, `expected bounded close() < 2500ms, took ${elapsedMs}ms`);

  // Verify durable state was still persisted cleanly during bounded close
  const persisted = JSON.parse(fs.readFileSync(harness.stateFile, 'utf8'));
  assert.ok(Array.isArray(persisted.leads) && persisted.leads.some((l) => l.name === 'Bounded Close Lead'));
});

test('clean-customer-machine boot (env -i fresh HOME) starts cleanly with zero owner overlays, zero local GPU probe, and zero leaked paths/hostnames', async (t) => {
  const freshHome = mkTempDir(t, 'teh-clean-home-');
  const freshTmp = mkTempDir(t, 'teh-clean-tmp-');
  const freshState = path.join(freshHome, '.local', 'state', 'teharness');

  // 1. Runtime overlay is strictly a no-op when unconfigured and absent
  assert.equal(resolveOverlayPath({ stateDir: freshState, env: {} }), null);
  assert.equal(loadRuntimeOverlayConfig({ stateDir: freshState, env: {} }), null);

  // 2. Spawn an isolated clean-env node child starting a fresh hub with REAL DEFAULTS (no localLlmUrl override!)
  const nodeDir = path.dirname(process.execPath);
  const cleanEnv = {
    PATH: `${nodeDir}:/usr/bin:/bin`,
    HOME: freshHome,
    USER: 'customer',
    TMPDIR: freshTmp,
    TEHARNESS_STATE_DIR: freshState,
    NODE_ENV: 'test',
  };

  const probeScript = `
    import { createHarnessServer } from ${JSON.stringify(path.join(ROOT_DIR, 'server', 'teharness-server.mjs'))};
    const srv = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir: ${JSON.stringify(freshState)},
      execMode: 'live-cli',
      enableFleetHub: false,
      attachConnectors: false,
      probeVersionsOnStart: false,
      apiUrl: 'http://127.0.0.1:9',
      closeTimeoutMs: 1000,
    });
    const { url } = await srv.listen();
    try {
      const [state, settings, computers, workspaces] = await Promise.all([
        fetch(url + '/api/state').then(r => r.json()),
        fetch(url + '/api/settings').then(r => r.json()),
        fetch(url + '/api/computers').then(r => r.json()),
        fetch(url + '/api/workspaces').then(r => r.json()),
      ]);
      console.log(JSON.stringify({ state, settings, computers, workspaces }));
    } finally {
      await srv.close();
    }
  `;

  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript], {
    env: cleanEnv,
    timeout: 20000,
    maxBuffer: 4 * 1024 * 1024,
  });

  const payload = JSON.parse(stdout.trim());
  assert.equal(payload.settings.ok, true);
  const localGpuPort = ':' + String(18088);
  assert.equal(payload.state.teciApiEnabled, false, 'fresh customer starts with TECI API opt-in OFF');
  assert.equal(payload.state.telemetry?.localLlmReachable, false, 'fresh customer NEVER probes or hits a local GPU endpoint by default (D251)');
  assert.notEqual(payload.state.apiStatus, 'local-gpu', 'fresh customer apiStatus must never flip to local-gpu by default');
  assert.equal(payload.state.offloadPolicy?.localEndpoint, '', 'default localEndpoint must be empty (off by default)');
  assert.equal(payload.state.leads.length, 0, 'fresh live-cli customer starts with 0 stale leads');
  assert.equal(payload.workspaces.workspaces.length, 1, 'fresh customer starts with single Personal workspace');
  assert.equal(payload.workspaces.workspaces[0].name, 'Personal');

  // Verify ZERO leaked personal paths, owner handles, private hostnames, Tailscale IPs, or local GPU ports in entire response
  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes(os.homedir()), false, 'clean customer state must never leak real host os.homedir()');
  assert.equal(/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b/.test(serialized), false, 'clean customer state must not leak Tailscale CGNAT IP');
  assert.equal(serialized.includes(localGpuPort), false, 'clean customer state must not leak local GPU port');
  assert.equal(serialized.includes(['teharness', 'live'].join('-')), false, 'clean customer state must not leak private deploy dir');

  // 3. Verify `teharness doctor --json` runs cleanly under env -i with ZERO local GPU probe
  const doctorOut = await execFileAsync(process.execPath, [BIN_PATH, 'doctor', '--json'], {
    env: cleanEnv,
    timeout: 15000,
  });
  const docJson = JSON.parse(doctorOut.stdout.trim());
  assert.equal(docJson.ok, true);
  assert.equal(docJson.api?.localLlmReachable, false, 'teharness doctor --json must NOT probe a local GPU port by default');
  assert.equal(docJson.api?.localLlmUrl, '', 'teharness doctor --json default localLlmUrl must be empty');
  assert.notEqual(docJson.api?.apiStatus, 'local-gpu');
  assert.ok(!doctorOut.stdout.includes(localGpuPort), 'doctor --json output must not contain hardcoded local GPU port');
});
