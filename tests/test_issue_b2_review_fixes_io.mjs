import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

import WebSocket from '../tui/computer/ws/index.js';
import { guardBrokenPipeStream } from '../bin/connect-command.mjs';
import { createComputerCardViewer } from '../server/lib/computer-card-viewer.mjs';
import { sanitizeProviderSeats } from '../server/lib/connected-computers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { serveGuestMcp } from '../server/vendor/fleet/connected-computer/guest-connected-computer.mjs';
import { guardStdioBrokenPipe } from '../server/vendor/fleet/connected-computer/guest-connected-work.mjs';
import { healthyResources } from './fixture-resources.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN_ENTRY = path.join(ROOT, 'bin', 'teharness.mjs');
const SERVER_ENTRY = path.join(ROOT, 'server', 'teharness-server.mjs');
const FRAME_JS_PATH = path.join(ROOT, 'tui', 'computer', 'frame.js');

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

async function until(probe, { timeoutMs = 15_000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

test('Finding 5: sanitizeProviderSeats drops all credential-shaped probe values and never serves them from /api/computers/resources', async (t) => {
  const googleApiKey = 'AIz' + 'aSyD-1234567890abcdef1234567890abcde';
  const githubClassicPat = 'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyz';
  const githubFinePat = 'github_pat_' + '11ABCDEF0123456789_abcdefghijklmnopqrstuvwxyz';
  const awsAccessKey = 'AKI' + 'A1234567890ABCDEF';
  const operatorToken = 'thop_' + 'A'.repeat(43);
  const workerRunToken = 'thrun_' + 'B'.repeat(43);
  const teciCapToken = 'thteci_' + 'C'.repeat(43);
  const googleRefreshToken = '1//0g' + 'x'.repeat(40);
  const xaiApiKey = 'xai-' + 'k'.repeat(28);
  const stripeRestrictedKey = 'rk_live_' + 's'.repeat(24);
  const teciApiKey = 'teci_live_' + 't'.repeat(20);
  const privateKeyPem = '-----BEGIN ' + 'PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-----END PRIVATE KEY-----';

  assert.equal(sanitizeProviderSeats({
    gemini: googleApiKey,
    claude: githubClassicPat,
    codex: awsAccessKey,
    grok: operatorToken,
  }), null);

  assert.equal(sanitizeProviderSeats({
    gemini: { seatKey: googleRefreshToken },
    claude: { seatId: githubFinePat },
    codex: { id: workerRunToken },
    grok: { seatKey: teciCapToken },
  }), null);

  assert.equal(sanitizeProviderSeats({
    gemini: xaiApiKey,
    claude: stripeRestrictedKey,
    codex: teciApiKey,
    grok: privateKeyPem,
  }), null);

  const mixed = sanitizeProviderSeats({
    gemini: googleApiKey,
    claude: 'seat-clean-alpha',
    codex: { seatKey: 'work-seat-2' },
    grok: githubClassicPat,
  });
  assert.deepEqual(mixed, {
    claude: 'seat-clean-alpha',
    codex: 'work-seat-2',
  });

  const dir = makeTempDir('th-b2-f5-');
  const tokenFile = path.join(dir, 'connect.token');
  fs.writeFileSync(tokenFile, 'test-connect-token\n', { mode: 0o600 });
  const pairId = 'pair-' + '5'.repeat(32);

  const broker = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/v1/device/call' && body.op === 'status') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            computers: [{
              pairId,
              computerId: 'device-peer-1',
              name: 'Peer-Box',
              state: 'connected',
              folder: '/home/user/Work',
              platform: 'linux',
              allowWorkers: true,
              workAllowed: true,
              clis: ['agy', 'claude', 'codex'],
            }],
          },
        }));
        return;
      }
      if (req.url === '/v1/device/call' && body.op === 'probe') {
        res.end(JSON.stringify({
          ok: true,
          value: {
            platform: 'linux',
            arch: 'x64',
            cliCapabilities: { gemini: true, claude: true, codex: true },
            providerSeats: {
              gemini: googleApiKey,
              claude: githubClassicPat,
              codex: 'seat-clean-1',
              grok: googleRefreshToken,
            },
            resources: {
              cpuCount: 8,
              cpuBusyPercent: 10,
              totalMemBytes: 16 * (1024 ** 3),
              availMemBytes: 12 * (1024 ** 3),
              freeDiskBytes: 80 * (1024 ** 3),
            },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    tesiProfile: null,
    execMode: 'live-cli',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    disableExternalPasskeyRelay: true,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: false }),
    connectConfig: {
      workspaceId: 'ws-f5',
      workspaceIds: ['ws-f5'],
      brokerUrl: `http://127.0.0.1:${broker.address().port}/`,
      tokenFile,
    },
  });
  t.after(async () => {
    try { await hub.close(); } catch {}
    broker.closeAllConnections?.();
    await new Promise((resolve) => broker.close(resolve));
    removeTempDir(dir);
  });

  const { url } = await hub.listen();
  const res = await fetch(`${url}/api/computers/resources?refresh=1`);
  assert.equal(res.status, 200);
  const payloadText = await res.text();
  assert.equal(payloadText.includes(googleApiKey), false, 'Google API key must never appear in /api/computers/resources');
  assert.equal(payloadText.includes(githubClassicPat), false, 'GitHub PAT must never appear in /api/computers/resources');
  assert.equal(payloadText.includes(googleRefreshToken), false, 'OAuth refresh token must never appear in /api/computers/resources');
  const payload = JSON.parse(payloadText);
  const peerDevice = (payload.devices || []).find((d) => d.id === pairId || d.connectedPairId === pairId);
  assert.deepEqual(peerDevice?.providerSeats, { codex: 'seat-clean-1' });
  assert.deepEqual(payload.resourcesById?.[pairId]?.providerSeats, { codex: 'seat-clean-1' });
});

test('Finding 8: Computer Card frame.js avoids navigating to a refused port, preserves noVNC retry loop, keeps Reconnect visible after failed attempts, and preserves query parameters', async (t) => {
  let viewOk = true;
  const readyPosts = [];
  let server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.endsWith('/ready')) {
      readyPosts.push(req.url);
      res.writeHead(204);
      res.end();
      return;
    }
    if (!viewOk) {
      res.writeHead(503);
      res.end('unavailable');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>noVNC</title>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseOrigin = `http://127.0.0.1:${port}`;
  const baseHref = `${baseOrigin}/computer/v/${'a'.repeat(48)}/`;

  t.after(async () => {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  function makeElem(initial = {}) {
    const listeners = new Map();
    const attrs = new Map(Object.entries(initial.attrs || {}));
    return {
      dataset: { ...(initial.dataset || {}) },
      textContent: initial.textContent || '',
      hidden: Boolean(initial.hidden),
      listeners,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() {
        for (const fn of listeners.get('click') || []) fn();
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
      },
    };
  }

  const stage = makeElem({ dataset: { state: 'connecting' } });
  const status = makeElem({ textContent: 'Preparing your computer…' });
  const hudStatus = makeElem({ textContent: 'Preparing your computer…' });
  const reconnect = makeElem({ hidden: true });
  const touch = makeElem({ textContent: 'Direct touch' });
  const full = makeElem({ textContent: 'Full screen' });
  const hud = makeElem({ dataset: { open: 'false' } });
  const hudToggle = makeElem({ attrs: { 'aria-expanded': 'false' } });

  const initialSrc = 'novnc/view.html?work=0&space=ws-alpha&zoom=1';
  let currentSrc = initialSrc;
  const srcNavigations = [];
  let noticeText = 'Preparing your computer…';
  const childWindow = {
    postMessage() {},
  };
  const frame = {
    contentWindow: childWindow,
    contentDocument: {
      querySelector(sel) {
        return sel === '#notice' ? { get textContent() { return noticeText; } } : null;
      },
    },
    getAttribute(name) {
      return name === 'src' ? currentSrc : null;
    },
    get src() {
      return currentSrc;
    },
    set src(val) {
      currentSrc = String(val);
      srcNavigations.push(currentSrc);
    },
    focus() {},
  };

  let nextTimerId = 1;
  const activeTimers = new Map();
  const winListeners = new Map();
  const context = {
    document: {
      fullscreenElement: null,
      documentElement: { async requestFullscreen() {} },
      async exitFullscreen() {},
      addEventListener() {},
      querySelector(sel) {
        const map = {
          '.computer-stage': stage,
          iframe: frame,
          '#status': status,
          '#hud-status': hudStatus,
          '#reconnect': reconnect,
          '#touch': touch,
          '#fullscreen': full,
          '.computer-hud': hud,
          '#hud-toggle': hudToggle,
        };
        return map[sel] || null;
      },
    },
    location: {
      origin: baseOrigin,
      href: baseHref,
      search: '',
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    fetch: (input, init) => {
      const targetUrl = new URL(String(input), baseHref).href;
      return fetch(targetUrl, init);
    },
    URL,
    URLSearchParams,
    AbortController,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      activeTimers.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      activeTimers.delete(id);
    },
  };

  const frameJsSource = fs.readFileSync(FRAME_JS_PATH, 'utf8');
  vm.runInNewContext(frameJsSource, context, { filename: FRAME_JS_PATH });

  const postFromFrame = (data) => {
    for (const fn of winListeners.get('message') || []) {
      fn({ origin: baseOrigin, source: childWindow, data });
    }
  };
  const fireNextTimer = () => {
    const first = activeTimers.values().next().value;
    assert.ok(first, 'Expected a scheduled timer in frame.js');
    activeTimers.delete(first.id);
    first.fn();
    return first;
  };

  // Initial connected state
  noticeText = '';
  postFromFrame({ type: 'tesi-display-connected' });
  await until(() => readyPosts.length === 1, { label: 'initial POST /ready' });
  assert.equal(stage.dataset.state, 'ready');
  assert.equal(reconnect.hidden, true);

  // 1. Disconnect while noVNC's own retry loop is actively running AND hub port goes down (ECONNREFUSED).
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));

  noticeText = 'Connection lost. Reconnecting to your computer…';
  postFromFrame({ type: 'tesi-display-disconnected' });
  assert.equal(stage.dataset.state, 'disconnected');
  assert.equal(reconnect.hidden, false, 'Reconnect control must be visible when disconnected');

  // Firing the 1-second timer while noVNC's own retry loop is alive must NOT reload frame.src or hide Reconnect.
  fireNextTimer();
  await sleep(40);
  assert.equal(srcNavigations.length, 0, 'Must not reload iframe while noVNC retry loop is active');
  assert.equal(reconnect.hidden, false, 'Reconnect control must stay visible');

  // 2. Now simulate noVNC having exhausted its own retry loop while the hub port is STILL refused,
  //    and verify neither background retry nor manual Reconnect click navigates frame.src to the refused port.
  noticeText = 'Connection closed. Use Reconnect to return to your computer.';
  fireNextTimer();
  await until(() => stage.dataset.state === 'disconnected' && reconnect.hidden === false && activeTimers.size > 0, {
    label: 'failed auto-reconnect probe kept state disconnected and scheduled next retry',
  });
  assert.equal(srcNavigations.length, 0, 'Auto-reconnect must not assign frame.src while port is refused');
  assert.equal(reconnect.hidden, false, 'Reconnect button must remain visible after failed auto-reconnect');

  // Manual click on #reconnect while port is refused must ALSO keep frame.src untouched and restore #reconnect visible!
  reconnect.click();
  await until(() => stage.dataset.state === 'disconnected' && reconnect.hidden === false, {
    label: 'failed manual reconnect returned to disconnected with Reconnect visible',
  });
  assert.equal(srcNavigations.length, 0, 'Manual reconnect must not navigate frame to a refused port');
  assert.equal(reconnect.hidden, false, 'Reconnect control must be visible after failed manual reconnect');

  // 3. Bring HTTP server back on the same port and trigger next reconnect:
  //    frame.src must reload WITH its original query parameters (?work=0&space=ws-alpha&zoom=1),
  //    and if tesi-display-connected does not arrive before the connect watchdog fires, Reconnect becomes visible again.
  viewOk = true;
  server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.endsWith('/ready')) {
      readyPosts.push(req.url);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>noVNC</title>');
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  fireNextTimer();
  await until(() => srcNavigations.length === 1, { label: 'frame.src reloaded once HTTP probe succeeded' });
  assert.equal(srcNavigations[0], initialSrc, 'Frame reload must preserve original query parameters');
  assert.equal(stage.dataset.state, 'connecting');

  // Simulate bounded connect timeout expiring before tesi-display-connected arrives: Reconnect must reappear.
  fireNextTimer();
  assert.equal(stage.dataset.state, 'disconnected', 'Timed-out reconnect attempt must return to disconnected state');
  assert.equal(reconnect.hidden, false, 'Reconnect control must be visible again after connect timeout');

  // Finally, tesi-display-connected clears timers and marks ready.
  postFromFrame({ type: 'tesi-display-connected' });
  assert.equal(stage.dataset.state, 'ready');
  assert.equal(reconnect.hidden, true);
  assert.equal(activeTimers.size, 0);
});

test('Finding 9: computer-card-viewer validates saved timestamps, refuses expired/closed cards on HTTP and WS, throttles and flushes activity saves, enforces 0600, and cleans up failed temp writes', async (t) => {
  const dir = makeTempDir('th-b2-f9-');
  const sessionsFile = path.join(dir, 'computer-viewer-sessions.json');
  const cardOpen = new Map([
    ['a'.repeat(32), true],
    ['b'.repeat(32), true],
  ]);

  let fakeNow = 1_797_500_000_000;
  const realDateNow = Date.now;
  Date.now = () => fakeNow;

  const activeServers = [];
  const activeViewers = [];
  t.after(async () => {
    Date.now = realDateNow;
    for (const v of activeViewers) {
      try { v.closeAll(); } catch {}
    }
    for (const s of activeServers) {
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(resolve));
    }
    removeTempDir(dir);
  });

  function makeCookie(idx) {
    const suffix = String(idx).padStart(16, '0');
    return `teharness_comp_${suffix}=${String(idx).padStart(64, 'a')}`;
  }
  function makeMount(idx) {
    return String(idx).padStart(48, '0');
  }

  // 1. Seed computer-viewer-sessions.json with null, 0, negative, NaN, stale (>30m), future, and one valid recent row.
  const seededRows = [
    { cardId: 'a'.repeat(32), mountId: makeMount(1), cookiePair: makeCookie(1), lastActiveAt: null },
    { cardId: 'a'.repeat(32), mountId: makeMount(2), cookiePair: makeCookie(2), lastActiveAt: 0 },
    { cardId: 'a'.repeat(32), mountId: makeMount(3), cookiePair: makeCookie(3), lastActiveAt: -100 },
    { cardId: 'a'.repeat(32), mountId: makeMount(4), cookiePair: makeCookie(4), lastActiveAt: 'not-a-timestamp' },
    { cardId: 'a'.repeat(32), mountId: makeMount(5), cookiePair: makeCookie(5), lastActiveAt: fakeNow - (31 * 60_000) },
    { cardId: 'a'.repeat(32), mountId: makeMount(6), cookiePair: makeCookie(6), lastActiveAt: fakeNow + 15_000 },
    { cardId: 'a'.repeat(32), mountId: makeMount(7), cookiePair: makeCookie(7), lastActiveAt: fakeNow - (5 * 60_000) },
  ];
  fs.writeFileSync(sessionsFile, JSON.stringify({ sessions: seededRows }) + '\n', { mode: 0o644 });
  fs.chmodSync(sessionsFile, 0o644);

  const bootViewerServer = async () => {
    const viewer = createComputerCardViewer({
      rootDir: ROOT,
      stateDir: dir,
      cardExists: (id) => Boolean(cardOpen.get(id)),
      streamSpawner: () => {
        const proc = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          kill() {
            try { this.stdin.end(); } catch {}
            try { this.stdout.end(); } catch {}
            this.emit('exit', 0);
          },
        });
        queueMicrotask(() => proc.stdout.write('RFB 003.008\n'));
        return proc;
      },
    });
    activeViewers.push(viewer);
    const srv = http.createServer((req, res) => {
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      if (viewer.handleHttp(req, res, pathname)) return;
      res.writeHead(404);
      res.end();
    });
    srv.on('upgrade', (req, socket, head) => {
      if (!viewer.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    activeServers.push(srv);
    return { viewer, srv, baseUrl: `http://127.0.0.1:${srv.address().port}` };
  };

  const first = await bootViewerServer();
  // Invalid, stale, and future rows must all be refused (403).
  for (const rejectedIdx of [1, 2, 3, 4, 5, 6]) {
    const r = await fetch(`${first.baseUrl}/computer/v/${makeMount(rejectedIdx)}/frame.js`, {
      headers: { cookie: makeCookie(rejectedIdx) },
    });
    assert.equal(r.status, 403, `Row ${rejectedIdx} with invalid/stale/future timestamp must not be loaded`);
  }
  // Valid recent row (7) loads and serves 200.
  const okLoaded = await fetch(`${first.baseUrl}/computer/v/${makeMount(7)}/frame.js`, {
    headers: { cookie: makeCookie(7) },
  });
  assert.equal(okLoaded.status, 200);

  // 2. Closed card must be refused on BOTH HTTP and WebSocket.
  cardOpen.set('a'.repeat(32), false);
  const closedHttp = await fetch(`${first.baseUrl}/computer/v/${makeMount(7)}/frame.js`, {
    headers: { cookie: makeCookie(7) },
  });
  assert.equal(closedHttp.status, 403, 'Closed card must be refused over HTTP');
  await assert.rejects(async () => {
    const ws = new WebSocket(`${first.baseUrl.replace(/^http/, 'ws')}/computer/v/${makeMount(7)}/api/computer/socket`, {
      origin: first.baseUrl,
      headers: { cookie: makeCookie(7) },
    });
    await once(ws, 'open');
  }, 'Closed card must be refused over WebSocket');

  // Reopen card 'a' and test idle expiration (> 30 minutes without activity) on BOTH HTTP and WebSocket.
  cardOpen.set('a'.repeat(32), true);
  fakeNow += (30 * 60_000) + 5_000;
  const expiredWsUrl = `${first.baseUrl.replace(/^http/, 'ws')}/computer/v/${makeMount(7)}/api/computer/socket`;
  await assert.rejects(async () => {
    const ws = new WebSocket(expiredWsUrl, {
      origin: first.baseUrl,
      headers: { cookie: makeCookie(7) },
    });
    await once(ws, 'open');
  }, 'Idle-expired session must be refused over WebSocket');
  const expiredHttp = await fetch(`${first.baseUrl}/computer/v/${makeMount(7)}/frame.js`, {
    headers: { cookie: makeCookie(7) },
  });
  assert.equal(expiredHttp.status, 403, 'Idle-expired session must be refused over HTTP');

  // 3. Mint a fresh session on card 'b', verify mode 0600 even though sessionsFile existed as 0644,
  //    verify 1-minute activity throttling, and verify active session > 30m old survives restart via closeAll().
  fs.chmodSync(sessionsFile, 0o644);
  const ticket = first.viewer.mintTicket('b'.repeat(32));
  assert.equal(ticket.ok, true);
  const openRes = await fetch(`${first.baseUrl}${ticket.openPath}`);
  assert.equal(openRes.status, 200);
  const liveCookie = (openRes.headers.get('set-cookie') || '').split(';')[0];
  assert.equal(fs.statSync(sessionsFile).mode & 0o777, 0o600, 'Saved sessions file must be mode 0600 even if it existed as 0644');

  const tMint = fakeNow;
  const readDiskActiveAt = () => {
    const data = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
    const row = (data.sessions || []).find((s) => `/computer/v/${s.mountId}` === ticket.mount);
    return row?.lastActiveAt ?? null;
  };
  assert.equal(readDiskActiveAt(), tMint);

  // Within 60s (at +20s), HTTP activity updates memory but is throttled on disk.
  fakeNow = tMint + 20_000;
  assert.equal((await fetch(`${first.baseUrl}${ticket.mount}/frame.js`, { headers: { cookie: liveCookie } })).status, 200);
  assert.equal(readDiskActiveAt(), tMint, 'Activity save must be throttled to at most once per minute per session');

  // At +65s (>= 60s), HTTP activity persists to disk.
  fakeNow = tMint + 65_000;
  assert.equal((await fetch(`${first.baseUrl}${ticket.mount}/frame.js`, { headers: { cookie: liveCookie } })).status, 200);
  assert.equal(readDiskActiveAt(), tMint + 65_000, 'Activity at >= 60s must persist updated lastActiveAt');

  // Keep using the viewer across 35 minutes total (past the original 30m creation timestamp),
  // ending with activity 15s after the previous disk save, then call closeAll() (twice to test idempotence).
  fakeNow = tMint + (20 * 60_000);
  assert.equal((await fetch(`${first.baseUrl}${ticket.mount}/frame.js`, { headers: { cookie: liveCookie } })).status, 200);
  fakeNow = tMint + (35 * 60_000);
  assert.equal((await fetch(`${first.baseUrl}${ticket.mount}/frame.js`, { headers: { cookie: liveCookie } })).status, 200);
  fakeNow = tMint + (35 * 60_000) + 15_000;
  assert.equal((await fetch(`${first.baseUrl}${ticket.mount}/frame.js`, { headers: { cookie: liveCookie } })).status, 200);

  first.viewer.closeAll();
  first.viewer.closeAll();
  assert.equal(readDiskActiveAt(), fakeNow, 'closeAll() must flush latest in-memory activity without wiping on double close');

  const second = await bootViewerServer();
  const afterRestart = await fetch(`${second.baseUrl}${ticket.mount}/frame.js`, {
    headers: { cookie: liveCookie },
  });
  assert.equal(afterRestart.status, 200, 'Actively used viewer > 30m old must survive restart');

  // 4. Temp file cleanup when renameSync fails (removing only its own temp file, leaving existing files untouched).
  const bystanderFile = path.join(dir, 'keep-unrelated.tmp.file');
  fs.writeFileSync(bystanderFile, 'keep\n', { mode: 0o600 });
  const origRenameSync = fs.renameSync;
  fs.renameSync = () => {
    throw Object.assign(new Error('simulated rename failure'), { code: 'EACCES' });
  };
  try {
    fakeNow += 65_000;
    await fetch(`${second.baseUrl}${ticket.mount}/frame.js`, { headers: { cookie: liveCookie } });
  } finally {
    fs.renameSync = origRenameSync;
  }
  const leftoverViewerTmps = fs.readdirSync(dir).filter((name) => name.startsWith('computer-viewer-sessions.json.tmp.'));
  assert.deepEqual(leftoverViewerTmps, [], 'Failed rename must unlink its own temp file');
  assert.equal(fs.existsSync(bystanderFile), true, 'Unrelated files must never be removed');
  assert.equal(fs.existsSync(sessionsFile), true, 'Existing sessions file must remain intact on failed rename');
});

test('Finding 10: stdio guards ignore only broken-pipe codes, re-surface non-pipe errors, stop serveGuestMcp on any output error, and filter shutdown uncaught exceptions strictly to closed stdio pipes', async (t) => {
  // 1. Unit checks on guardBrokenPipeStream and guardStdioBrokenPipe.
  for (const guardFn of [guardBrokenPipeStream, guardStdioBrokenPipe]) {
    const stream = new PassThrough();
    guardFn(stream);
    for (const pipeCode of ['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ECONNRESET']) {
      assert.doesNotThrow(() => {
        stream.emit('error', Object.assign(new Error(`pipe ${pipeCode}`), { code: pipeCode }));
      }, `${guardFn.name} must ignore ${pipeCode}`);
    }
    for (const nonPipeCode of ['ENOSPC', 'EBADF', 'EIO', 'EOF']) {
      assert.throws(() => {
        stream.emit('error', Object.assign(new Error(`disk ${nonPipeCode}`), { code: nonPipeCode }));
      }, (err) => err?.code === nonPipeCode, `${guardFn.name} must rethrow non-pipe code ${nonPipeCode}`);
    }
  }

  // 2. serveGuestMcp stops reading input and running tool calls after ANY output error (including EBADF/ENOSPC),
  //    while re-surfacing non-pipe errors and ignoring broken-pipe errors including ERR_STREAM_WRITE_AFTER_END.
  {
    let toolCalls = 0;
    const mcpIn = new PassThrough();
    const mcpOut = new PassThrough();
    const waitWork = serveGuestMcp({
      tools: [{ name: 'side_effect_tool' }],
      async call() {
        toolCalls += 1;
        return { isError: false, content: [{ type: 'text', text: 'ran' }] };
      },
    }, mcpIn, mcpOut);

    assert.throws(() => {
      mcpOut.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }));
    }, (err) => err?.code === 'EBADF', 'serveGuestMcp must rethrow non-pipe EBADF on output');

    assert.equal(mcpIn.destroyed, true, 'serveGuestMcp must destroy input stream after non-pipe output error');
    try {
      mcpIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'side_effect_tool', arguments: {} } }) + '\n');
    } catch {}
    await sleep(30);
    await waitWork().catch(() => {});
    assert.equal(toolCalls, 0, 'serveGuestMcp must execute zero tool calls after output error');

    const mcpIn2 = new PassThrough();
    const mcpOut2 = new PassThrough();
    serveGuestMcp({ tools: [], async call() { return {}; } }, mcpIn2, mcpOut2);
    assert.doesNotThrow(() => {
      mcpOut2.emit('error', Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' }));
    });
    assert.equal(mcpIn2.destroyed, true);
  }

  // 3. Process-level checks on bin/teharness.mjs and server/teharness-server.mjs:
  //    (a) ENOSPC on process.stdout is NOT swallowed (exits 1 with Fatal uncaught exception).
  //    (b) Non-stdio uncaught ECONNRESET during shutdown is NOT ignored (exits 1 with Fatal uncaught exception).
  const dir = makeTempDir('th-b2-f10-');
  t.after(() => removeTempDir(dir));

  const preloadPath = path.join(dir, 'stdio-probe-preload.mjs');
  fs.writeFileSync(preloadPath, [
    "process.on('SIGUSR1', () => {",
    "  const mode = process.env.TH_STDIO_TEST_MODE;",
    "  if (mode === 'stdout_enospc') {",
    "    process.stdout.emit('error', Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC' }));",
    "  }",
    "});",
    "if (process.env.TH_STDIO_TEST_MODE === 'non_stdio_econnreset_during_shutdown') {",
    "  process.on('SIGTERM', () => {",
    "    setImmediate(() => {",
    "      throw Object.assign(new Error('upstream socket read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' });",
    "    });",
    "  });",
    "}",
  ].join('\n') + '\n', { mode: 0o600 });
  const preloadUrl = pathToFileURL(preloadPath).href;

  for (const [label, entryArgs, bannerRe] of [
    ['bin/teharness.mjs', [BIN_ENTRY, 'serve', '--host', '127.0.0.1', '--port', '0', '--llm-url', 'http://127.0.0.1:1'], /http:\/\/127\.0\.0\.1:(\d+)/i],
    ['server/teharness-server.mjs', [SERVER_ENTRY, '--host', '127.0.0.1', '--port', '0', '--llm-url', 'http://127.0.0.1:1'], /listening on (http:\/\/127\.0\.0\.1:(\d+))/i],
  ]) {
    // (a) ENOSPC on stdout -> fatal exit 1
    const stateA = path.join(dir, `state-enospc-${label.replace(/\W+/g, '_')}`);
    fs.mkdirSync(stateA, { recursive: true });
    const childA = spawn(process.execPath, ['--import', preloadUrl, ...entryArgs], {
      env: {
        ...process.env,
        TEHARNESS_STATE_DIR: stateA,
        TEHARNESS_FLEET_HUB: '0',
        TH_STDIO_TEST_MODE: 'stdout_enospc',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let outA = '';
    let errA = '';
    childA.stdout.on('data', (c) => { outA += c.toString('utf8'); });
    childA.stderr.on('data', (c) => { errA += c.toString('utf8'); });
    try {
      await until(() => bannerRe.test(outA), { label: `${label} listening (enospc)` });
      childA.kill('SIGUSR1');
      const [codeA] = await Promise.race([
        once(childA, 'exit'),
        sleep(4000).then(() => [null]),
      ]);
      assert.equal(codeA, 1, `${label} must exit with code 1 on stdout ENOSPC (got ${codeA}; stderr=${errA})`);
      assert.match(errA, /Fatal uncaught exception[\s\S]*ENOSPC/);
    } finally {
      if (childA.exitCode === null && childA.signalCode === null) {
        try { childA.kill('SIGKILL'); } catch {}
      }
    }

    // (b) Non-stdio ECONNRESET during shuttingDown (with keep-alive socket holding close > 20ms) -> fatal exit 1
    const stateB = path.join(dir, `state-reset-${label.replace(/\W+/g, '_')}`);
    fs.mkdirSync(stateB, { recursive: true });
    const childB = spawn(process.execPath, ['--import', preloadUrl, ...entryArgs], {
      env: {
        ...process.env,
        TEHARNESS_STATE_DIR: stateB,
        TEHARNESS_FLEET_HUB: '0',
        TH_STDIO_TEST_MODE: 'non_stdio_econnreset_during_shutdown',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let outB = '';
    let errB = '';
    childB.stdout.on('data', (c) => { outB += c.toString('utf8'); });
    childB.stderr.on('data', (c) => { errB += c.toString('utf8'); });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
    try {
      const m = await until(() => outB.match(/http:\/\/127\.0\.0\.1:(\d+)/i), { label: `${label} listening (econnreset)` });
      const childPort = Number(m[1]);
      await new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: childPort, path: '/health', agent }, (res) => {
          res.resume();
          res.on('end', resolve);
        });
        req.on('error', reject);
        req.end();
      });
      childB.stdout.destroy();
      childB.kill('SIGTERM');
      const [codeB] = await once(childB, 'exit');
      assert.equal(codeB, 1, `${label} must NOT ignore non-stdio ECONNRESET during shutdown (got code=${codeB}, stderr=${errB})`);
      assert.match(errB, /Fatal uncaught exception[\s\S]*ECONNRESET/);
    } finally {
      agent.destroy();
      if (childB.exitCode === null && childB.signalCode === null) {
        try { childB.kill('SIGKILL'); } catch {}
      }
    }
  }
});
