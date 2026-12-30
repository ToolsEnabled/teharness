// Regression tests for TEHarness v0.4.1 Lane C:
//   #1 (TUI) Connect relay toggle + live status / peer count / lastPeerError in Alt+A & /connect on|off|status
//   #6 First-run & in-TUI sign-in UX (/login, teharness login, persistent copyable /connect modal, Alt+A L key & 80-col key bar)
//   #9 Non-blocking 24h-cached startup update check (self-update.mjs + TUI header badge & TEHARNESS_NO_UPDATE_CHECK=1)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkForUpdateCached,
  formatUpdateBannerNotice,
  isUpdateCheckDisabled,
  readUpdateCheckCache,
  UPDATE_CHECK_TTL_MS,
  updateCheckCachePath,
  writeUpdateCheckCache,
} from '../server/lib/self-update.mjs';
import { loadTui } from './ui-vm.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT_DIR, 'bin', 'teharness.mjs');

const settle = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function makeOnboardingTui({
  env = {},
  platform = 'linux',
  spawnImpl = null,
  connectStatus = null,
  pairing = null,
  launchLoginResult = null,
  launchLoginError = null,
  accounts = null,
} = {}) {
  const calls = [];
  const spawned = [];
  const stdoutWrites = [];
  const state = {
    connectEnabled: Boolean(connectStatus?.relay?.enabled),
    connectMode: connectStatus?.relay?.mode || 'self-hosted',
    connectStatus: connectStatus || {
      thisComputer: { status: 'connected' },
      pairing: null,
      relay: {
        enabled: false,
        mode: 'self-hosted',
        running: false,
        url: null,
        needsRelayUrl: false,
        peerCount: 0,
        lastPeerError: null,
      },
    },
  };
  const acctList = accounts || [
    { id: 'acc-codex-work', provider: 'codex', short: 'CDX', label: 'Codex work', enabled: true, cliDetected: true, authKind: 'local-cli', profileDir: '/tmp/cli-profiles/codex/work', priority: 1 },
    { id: 'tl-claude', provider: 'claude', short: 'CLD', label: 'Claude Code', enabled: true, cliDetected: true, authKind: 'local-cli', profileDir: null, priority: 2 },
    { id: 'tl-antigravity', provider: 'antigravity', short: 'AGY', label: 'Antigravity', enabled: true, cliDetected: true, authKind: 'local-cli', profileDir: null, priority: 3 },
  ];

  const fakeSpawn = spawnImpl || ((bin, args, opts) => {
    spawned.push({ bin, args, opts });
    return { once() {}, on() {}, unref() {} };
  });

  const tui = loadTui({
    fetch: async (url, opts = {}) => {
      const u = new URL(String(url));
      const method = opts.method || 'GET';
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ path: u.pathname, method, body });

      if (u.pathname === '/api/connect' && method === 'POST') {
        state.connectEnabled = Boolean(body?.enabled);
        state.connectMode = body?.mode || 'managed';
        state.connectStatus = {
          ...state.connectStatus,
          relay: {
            ...(state.connectStatus.relay || {}),
            enabled: state.connectEnabled,
            mode: state.connectMode,
            running: state.connectEnabled,
            url: state.connectEnabled ? 'wss://relay.toolsenabled.ai/v1/rendezvous' : null,
          },
        };
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, connect: { enabled: state.connectEnabled, mode: state.connectMode } }),
        };
      }
      if (u.pathname === '/api/connect/this-computer' && method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ok: true, ...state.connectStatus }) };
      }
      if (u.pathname === '/api/connect/this-computer' && method === 'POST') {
        const p = pairing || {
          code: 'ABCD1234',
          approveUrl: 'https://toolsenabled.ai/connect/approve?code=ABCD1234',
          deviceName: 'test-laptop',
          state: 'waiting',
          expiresAtMs: Date.now() + 300_000,
        };
        return { ok: true, status: 200, json: async () => ({ ok: true, pairing: p }) };
      }
      if (u.pathname === '/api/telogins' && method === 'POST') {
        if (body?.action === 'launch_login') {
          if (launchLoginError) {
            return {
              ok: false,
              status: launchLoginError.status || 404,
              json: async () => ({ ok: false, error: launchLoginError.code, message: launchLoginError.message || launchLoginError.code }),
            };
          }
          const res = launchLoginResult || {
            spawned: Boolean(body.spawn),
            command: 'codex',
            args: ['login'],
            profileDir: '/tmp/cli-profiles/codex/work',
            env: { HOME: '/tmp/cli-profiles/codex/work', CODEX_HOME: '/tmp/cli-profiles/codex/work/.codex' },
          };
          return { ok: true, status: 200, json: async () => ({ ok: true, ...res, result: res }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, result: {}, telogins: { accounts: acctList } }) };
      }
      if (u.pathname === '/api/telogins' && method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            accounts: acctList,
            connect: { enabled: state.connectEnabled, mode: state.connectMode },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    globals: {
      Buffer,
      spawn: fakeSpawn,
      process: {
        argv: ['node', 'tui', '--url', 'http://fixture.invalid'],
        env: { DISPLAY: ':0', ...env },
        platform,
        stdin: {},
        stdout: { write: (s) => { stdoutWrites.push(String(s)); return true; } },
      },
    },
  });

  tui.ui.connected = true;
  tui.ui.view = 'leads';
  tui.ui.server = {
    execMode: 'live-cli',
    leads: [],
    workspaces: [],
    telogins: {
      accounts: acctList,
      connect: { enabled: state.connectEnabled, mode: state.connectMode },
    },
  };
  tui.ui.teloginsData = tui.ui.server.telogins;
  return { ...tui, calls, spawned, stdoutWrites, state };
}

test('#1 TUI Accounts (Alt+A): shows Connect relay status, peer count, lastPeerError, and toggles via POST /api/connect', async () => {
  const tui = makeOnboardingTui({
    connectStatus: {
      thisComputer: { status: 'connected' },
      relay: {
        enabled: false,
        mode: 'self-hosted',
        running: false,
        peerCount: 0,
        lastPeerError: '401 NO_SESSION',
      },
    },
  });
  tui.ui.modal = 'accounts';
  tui.ui.connectStatusData = tui.state.connectStatus;

  const beforePlain = tui.stripAnsi(tui.buildFrame(120, 34).join("\n"));
  assert.match(beforePlain, /Connect:/);
  assert.match(beforePlain, /relay off/);
  assert.match(beforePlain, /0 peers/);
  assert.match(beforePlain, /401 NO_SESSION/);

  // Press c to toggle Connect ON -> POST /api/connect { enabled: true, mode: 'managed' }
  tui.handleKey('c', { name: 'c' });
  await settle();

  const connectPost = tui.calls.find((c) => c.path === '/api/connect' && c.method === 'POST');
  assert.ok(connectPost, 'c key must call POST /api/connect');
  assert.deepEqual(connectPost.body, { enabled: true, mode: 'managed' });

  // Simulate Lane A live SSE peer count & cleared error
  tui.ui.connectStatusData = {
    thisComputer: { status: 'connected' },
    relay: { enabled: true, mode: 'managed', running: true, peerCount: 2, lastPeerError: null },
  };
  const afterPlain = tui.stripAnsi(tui.buildFrame(120, 34).join("\n"));
  assert.match(afterPlain, /relay on/);
  assert.match(afterPlain, /2 peers/);
});

test('#1 TUI slash commands: /connect on, /connect off, and /connect status with peer count & lastPeerError', async () => {
  const tui = makeOnboardingTui({
    connectStatus: {
      thisComputer: { status: 'connected' },
      relay: {
        enabled: true,
        mode: 'managed',
        running: true,
        url: 'wss://relay.toolsenabled.ai/v1/rendezvous',
        peerCount: 3,
        lastPeerError: 'peer list 401',
      },
    },
  });

  await tui.handleSlashCommand('/connect status');
  assert.ok(tui.ui.toast, '/connect status sets toast');
  assert.match(tui.ui.toast.msg, /3 peers/);
  assert.match(tui.ui.toast.msg, /peer list 401/);

  await tui.handleSlashCommand('/connect off');
  const offCall = tui.calls.findLast((c) => c.path === '/api/connect' && c.method === 'POST');
  assert.deepEqual(offCall?.body, { enabled: false, mode: 'managed' });

  await tui.handleSlashCommand('/connect on');
  const onCall = tui.calls.findLast((c) => c.path === '/api/connect' && c.method === 'POST');
  assert.deepEqual(onCall?.body, { enabled: true, mode: 'managed' });
});

test('#6 TUI /connect: opens local browser and renders persistent copyable modal (never a disappearing 4s toast)', async () => {
  const tui = makeOnboardingTui({ env: { DISPLAY: ':0' }, platform: 'linux' });
  await tui.handleSlashCommand('/connect');

  assert.equal(tui.ui.modal, 'connect-pair', '/connect must open persistent connect-pair modal');
  assert.equal(tui.spawned.length, 1, 'local desktop session must open approveUrl in browser');
  assert.equal(tui.spawned[0].bin, 'xdg-open');
  assert.equal(tui.spawned[0].args[0], 'https://toolsenabled.ai/connect/approve?code=ABCD1234');

  const frame = tui.stripAnsi(tui.buildFrame(100, 30).join('\n'));
  assert.match(frame, /CONNECT THIS COMPUTER/);
  assert.match(frame, /ABCD-1234/);
  assert.match(frame, /https:\/\/toolsenabled\.ai\/connect\/approve\?code=ABCD1234/);

  // Pressing c copies approval URL to clipboard
  tui.handleKey('c', { name: 'c' });
  assert.ok(tui.stdoutWrites.some((w) => w.includes('\x1b]52;c;')), 'c key must emit OSC-52 clipboard copy');

  // Remote SSH session must NOT spawn hub browser, still renders persistent modal
  const remoteTui = makeOnboardingTui({ env: { SSH_TTY: '/dev/pts/1' }, platform: 'linux' });
  await remoteTui.handleSlashCommand('/connect');
  assert.equal(remoteTui.ui.modal, 'connect-pair');
  assert.equal(remoteTui.spawned.length, 0, 'remote SSH session must not open browser on hub');

  // Connected pairing state shows active relay completion (never old "Turn on TEHarness Connect in Accounts")
  const connectedTui = makeOnboardingTui({
    pairing: {
      code: 'ABCD1234',
      approveUrl: 'https://toolsenabled.ai/connect/approve?code=ABCD1234',
      state: 'connected',
    },
  });
  await connectedTui.handleSlashCommand('/connect');
  await settle();
  assert.ok(connectedTui.ui.toast?.msg, 'connected state sets completion toast');
  assert.doesNotMatch(connectedTui.ui.toast.msg, /Turn on TEHarness Connect in Accounts/i);
  assert.match(connectedTui.ui.toast.msg, /connected/i);
});

test('#1 Lane A SSE live connect.relay snapshot surfaces peerCount & lastPeerError in Alt+A without extra polling', () => {
  const tui = makeOnboardingTui();
  tui.ui.modal = 'accounts';
  tui.ui.connectStatusData = null;
  tui.applyHubState({
    execMode: 'live-cli',
    leads: [],
    workspaces: [],
    telogins: tui.ui.teloginsData,
    connect: {
      relay: {
        running: true,
        url: 'wss://relay.toolsenabled.ai/v1/rendezvous',
        peerCount: 4,
        connectedPeerCount: 4,
        lastPeerError: 'timeout syncing peers',
        peersRevision: 2,
      },
    },
  });
  const plain = tui.stripAnsi(tui.buildFrame(120, 34).join("\n"));
  assert.match(plain, /relay on/);
  assert.match(plain, /4 peers/);
  assert.match(plain, /timeout syncing peers/);
});

test('#6 TUI Accounts (Alt+A): n add + L login never clip at 80x24; L triggers launch_login (local & remote) without shadowing l', async () => {
  const tui = makeOnboardingTui({ env: { DISPLAY: ':0' } });
  tui.ui.modal = 'accounts';
  tui.ui.modalIdx = 0;

  // Verify 80x24 key bar includes BOTH `n add` and `L login` and `c connect`
  const frame80 = tui.stripAnsi(tui.buildFrame(80, 24).join('\n'));
  assert.match(frame80, /\bn add\b/, '80x24 Accounts key bar must show `n add`');
  assert.match(frame80, /\bL login\b/, '80x24 Accounts key bar must show `L login`');
  assert.match(frame80, /\bc connect\b/, '80x24 Accounts key bar must show `c connect`');

  // Local Shift+L launches login with spawn: true
  tui.handleKey('L', { name: 'l', shift: true });
  await settle();
  const localLogin = tui.calls.find((c) => c.path === '/api/telogins' && c.body?.action === 'launch_login');
  assert.deepEqual(localLogin?.body, { action: 'launch_login', id: 'acc-codex-work', spawn: true });

  // Lowercase l still invokes clear_limit (never shadowed by L)
  tui.handleKey('l', { name: 'l', shift: false });
  await settle();
  const clearLimit = tui.calls.find((c) => c.path === '/api/telogins' && c.body?.action === 'clear_limit');
  assert.deepEqual(clearLimit?.body, { action: 'clear_limit', id: 'acc-codex-work' });

  // Remote SSH Shift+L passes spawn: false and opens copyable device-auth instructions modal
  const remoteTui = makeOnboardingTui({ env: { SSH_TTY: '/dev/pts/2' } });
  remoteTui.ui.modal = 'accounts';
  remoteTui.ui.modalIdx = 0;
  remoteTui.handleKey('L', { name: 'l', shift: true });
  await settle();
  const remoteLogin = remoteTui.calls.find((c) => c.path === '/api/telogins' && c.body?.action === 'launch_login');
  assert.deepEqual(remoteLogin?.body, { action: 'launch_login', id: 'acc-codex-work', spawn: false });
  assert.equal(remoteTui.ui.modal, 'textInfo', 'remote L must open copyable sign-in instructions modal');
  const remoteModal = remoteTui.stripAnsi(remoteTui.buildFrame(100, 30).join('\n'));
  assert.match(remoteModal, /--device-auth/, 'remote Codex sign-in must surface --device-auth command');

  // Default CLI account (profile_not_enrolled 404) falls back cleanly to copyable default command modal
  const defaultAcctTui = makeOnboardingTui({
    env: { SSH_TTY: '/dev/pts/3' },
    launchLoginError: { status: 404, code: 'profile_not_enrolled' },
  });
  defaultAcctTui.ui.modal = 'accounts';
  defaultAcctTui.ui.modalIdx = 1; // Claude default profile
  defaultAcctTui.handleKey('L', { name: 'l', shift: true });
  await settle();
  assert.equal(defaultAcctTui.ui.modal, 'textInfo');
  const claudeModal = defaultAcctTui.stripAnsi(defaultAcctTui.buildFrame(100, 30).join('\n'));
  assert.match(claudeModal, /claude auth login/);
});

test('#6 TUI /login & CLI `teharness login`: guides ToolsEnabled Connect + AI CLIs cleanly', async () => {
  const tui = makeOnboardingTui();
  await tui.handleSlashCommand('/login');
  assert.equal(tui.ui.modal, 'login');
  const loginFrame = tui.stripAnsi(tui.buildFrame(100, 30).join('\n'));
  assert.match(loginFrame, /SIGN IN & ONBOARDING/);
  assert.match(loginFrame, /ToolsEnabled Connect/);
  assert.match(loginFrame, /Codex CLI/);
  assert.match(loginFrame, /Claude Code/);

  // Pressing 'a' in /login modal switches to Alt+A Accounts
  tui.handleKey('a', { name: 'a' });
  assert.equal(tui.ui.modal, 'accounts');

  // CLI: `teharness login --help` & `teharness login status --json`
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'th-login-cli-'));
  try {
    const helpRes = spawnSync(process.execPath, [CLI_PATH, 'login', '--help'], {
      encoding: 'utf8',
      env: { ...process.env, TEHARNESS_STATE_DIR: tmpState, TEHARNESS_CONNECT_STATE_DIR: tmpState, TEHARNESS_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /teharness login \[target\]/);
    assert.match(helpRes.stdout, /--device-auth/);

    const statusRes = spawnSync(process.execPath, [CLI_PATH, 'login', 'status', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, TEHARNESS_STATE_DIR: tmpState, TEHARNESS_CONNECT_STATE_DIR: tmpState, TEHARNESS_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const parsed = JSON.parse(statusRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.connect.paired, false);
    assert.ok(Array.isArray(parsed.clis) && parsed.clis.some((c) => c.id === 'codex'));

    const codexDevRes = spawnSync(process.execPath, [CLI_PATH, 'login', 'codex', '--device-auth', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, TEHARNESS_STATE_DIR: tmpState, TEHARNESS_CONNECT_STATE_DIR: tmpState, TEHARNESS_NO_UPDATE_CHECK: '1' },
    });
    const codexParsed = JSON.parse(codexDevRes.stdout);
    assert.equal(codexParsed.target, 'codex');
    assert.match(codexParsed.command, /codex login --device-auth/);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('#9 Non-blocking 24h-cached startup update check: caches latest.json, respects TEHARNESS_NO_UPDATE_CHECK=1 & offline mode, renders TUI badge', async (t) => {
  let hits = 0;
  let servedVersion = '0.9.0';
  const server = http.createServer((req, res) => {
    if (req.url === '/download/teharness/latest.json') {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: servedVersion }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'th-upd-cache-'));
  t.after(() => fs.rmSync(tmpState, { recursive: true, force: true }));

  // 1. TEHARNESS_NO_UPDATE_CHECK=1 -> zero network calls, zero cache writes
  assert.equal(isUpdateCheckDisabled({ TEHARNESS_NO_UPDATE_CHECK: '1', TEHARNESS_UPDATE_BASE_URL: baseUrl }), true);
  const disabled = await checkForUpdateCached({
    currentVersion: '0.4.0',
    stateDir: tmpState,
    env: { TEHARNESS_NO_UPDATE_CHECK: '1', TEHARNESS_UPDATE_BASE_URL: baseUrl },
  });
  assert.equal(disabled.skipped, true);
  assert.equal(disabled.updateAvailable, false);
  assert.equal(hits, 0);
  assert.equal(fs.existsSync(updateCheckCachePath(tmpState)), false);

  // 2. Offline/test default (no TEHARNESS_UPDATE_BASE_URL) -> zero network calls
  assert.equal(isUpdateCheckDisabled({ NODE_ENV: 'test' }), true);
  assert.equal(isUpdateCheckDisabled({ TEHARNESS_OFFLINE: '1', TEHARNESS_UPDATE_BASE_URL: baseUrl }), true);

  // 3. First real check hits loopback latest.json once and caches for 24h
  let clock = 1_767_000_000_000;
  const first = await checkForUpdateCached({
    currentVersion: '0.4.0',
    stateDir: tmpState,
    env: { TEHARNESS_UPDATE_BASE_URL: baseUrl },
    now: () => clock,
  });
  assert.equal(first.ok, true);
  assert.equal(first.fromCache, false);
  assert.equal(first.updateAvailable, true);
  assert.equal(first.latestVersion, '0.9.0');
  assert.equal(first.notice, 'Update v0.9.0 available — run teharness update');
  assert.equal(hits, 1);
  assert.equal(fs.existsSync(updateCheckCachePath(tmpState)), true);

  // 4. Second check within 24h uses cache with ZERO network calls
  clock += 12 * 60 * 60 * 1000;
  const second = await checkForUpdateCached({
    currentVersion: '0.4.0',
    stateDir: tmpState,
    env: { TEHARNESS_UPDATE_BASE_URL: baseUrl },
    now: () => clock,
  });
  assert.equal(second.ok, true);
  assert.equal(second.fromCache, true);
  assert.equal(second.updateAvailable, true);
  assert.equal(second.latestVersion, '0.9.0');
  assert.equal(hits, 1, 'must not refetch inside 24h TTL');

  // 5. After 24h TTL, refreshes cleanly and detects up-to-date state
  servedVersion = '0.9.1';
  clock += UPDATE_CHECK_TTL_MS + 1000;
  const third = await checkForUpdateCached({
    currentVersion: '0.9.1',
    stateDir: tmpState,
    env: { TEHARNESS_UPDATE_BASE_URL: baseUrl },
    now: () => clock,
  });
  assert.equal(third.ok, true);
  assert.equal(third.fromCache, false);
  assert.equal(third.updateAvailable, false);
  assert.equal(third.notice, null);
  assert.equal(hits, 2);

  // 6. Cache helper & banner formatting
  writeUpdateCheckCache({ stateDir: tmpState, latestVersion: '0.9.9', checkedAt: clock });
  const reread = readUpdateCheckCache({ stateDir: tmpState, currentVersion: '0.4.0', now: clock + 1000 });
  assert.equal(reread?.updateAvailable, true);
  assert.equal(formatUpdateBannerNotice(reread), 'Update v0.9.9 available — run teharness update');

  // 7. TUI renders subtle header badge when TEHARNESS_UPDATE_AVAILABLE is set, suppressed when TEHARNESS_NO_UPDATE_CHECK=1
  const tuiWithBadge = makeOnboardingTui({ env: { TEHARNESS_UPDATE_AVAILABLE: '0.9.9' } });
  const headerWithBadge = tuiWithBadge.stripAnsi(tuiWithBadge.buildFrame(144, 40)[0]);
  assert.match(headerWithBadge, /↑ v0\.9\.9/, 'TUI header must show subtle update version pill');

  const tuiNoCheck = makeOnboardingTui({ env: { TEHARNESS_UPDATE_AVAILABLE: '0.9.9', TEHARNESS_NO_UPDATE_CHECK: '1' } });
  const headerNoCheck = tuiNoCheck.stripAnsi(tuiNoCheck.buildFrame(144, 40)[0]);
  assert.doesNotMatch(headerNoCheck, /↑ v0\.9\.9/, 'TEHARNESS_NO_UPDATE_CHECK=1 must suppress update badge');
});
