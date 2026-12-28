// This computer's TEHarness, opened on the website: server/lib/online-window.mjs, its route in the hub, its question in
// `teharness connect`, and the sealed GUI loopback bridge (`{ open: { mode: 'gui' } }`).
// The website is played by a small web socket server, the browser by the other end of window-seal.mjs.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runConnectCommand } from '../bin/connect-command.mjs';
import { jsonRequest, readPreviewToken, temporaryState, waitFor, withPreview } from '../scripts/lib/feature-lock-preview.mjs';
import { ensureIdentity, privateWrite } from '../server/lib/connect-pairing.mjs';
import { allowBrowser, allowedBrowsers, browserAllowed, createOnlineWindows } from '../server/lib/online-window.mjs';
import { fromBrowser, newBrowserKey } from '../server/lib/window-seal.mjs';
import { VTScreen } from '../tui/lib/vt-screen.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const { WebSocketServer } = createRequire(import.meta.url)('../tui/computer/ws/index.js');
const ACCOUNT = 'person@example.com';
const POLL = 'pt_' + 'a'.repeat(43);

async function website(t) {
  const server = http.createServer(), sockets = new WebSocketServer({ noServer: true }), site = { line: null, lines: 0, says: null, tickets: new Map(), opened: new Set() };
  server.on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head, (ws) => {
    if (req.url === '/api/connect/device/window') return site.tickets.get(req.headers['x-connect-window'])(ws, req.headers.authorization);
    assert.equal(req.url, '/api/connect/device/socket');
    const nonce = crypto.randomBytes(24).toString('base64url');
    ws.send(JSON.stringify({ t: 'challenge', v: 1, nonce }));
    ws.on('message', (data) => {
      const frame = JSON.parse(data);
      if (frame.t === 'state') site.says = frame;
      if (frame.t === 'opened') site.opened.add(frame.ticket);
      if (frame.t !== 'hello') return;
      const said = ['tesi-device-v1', site.grant.pairId, crypto.createHash('sha256').update(site.grant.deviceToken).digest('hex'), nonce].join('\n');
      if (!crypto.verify(null, said, site.publicKey, Buffer.from(frame.signature, 'base64'))) return ws.close(4401);
      site.line = ws; site.lines += 1;
      ws.send(JSON.stringify({ t: 'ready', v: 1 }));
    });
    ws.on('close', () => { if (site.line === ws) site.line = null; });
  }));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { for (const ws of sockets.clients) ws.terminate(); server.close(); });

  /** What approving the code on the website leaves on this computer. */
  site.connect = (stateDir) => {
    site.publicKey = ensureIdentity({ stateDir }).publicKey;
    site.grant = { deviceToken: 'dt_' + crypto.randomBytes(32).toString('base64url'), origin: `http://127.0.0.1:${server.address().port}`,
      pairId: 'pair-' + crypto.randomBytes(16).toString('hex'), deviceId: 'dev-' + '0'.repeat(24), account: ACCOUNT, name: 'laptop', claimedAtMs: 1 };
    privateWrite(path.join(stateDir, 'device.json'), JSON.stringify(site.grant));
  };
  /** A browser opens this computer. Null when the computer does not answer. */
  site.open = async ({ account = ACCOUNT, id = crypto.randomBytes(16).toString('hex'), publicKey = site.publicKey, ms = 20_000, own, mode = 'tui', lead = '' } = {}) => {
    own ??= site.own ??= await newBrowserKey();
    const ticket = crypto.randomBytes(32).toString('base64url'), screen = new VTScreen(120, 30), win = { id, said: [], bytes: 0, wire: 0 };
    const answered = new Promise((done) => { site.tickets.set(ticket, (ws, credential) => done({ ws, credential })); });
    site.line.send(JSON.stringify({ t: 'window', v: 1, ticket, account, browser: 'Firefox on Android' }));
    const { ws, credential } = await Promise.race([answered, sleep(ms, {}, { ref: false })]);
    if (!ws) return null;
    assert.equal(credential, 'Device ' + site.grant.deviceToken);
    win.closed = new Promise((done) => { ws.on('close', done); });
    const hear = await fromBrowser({ computer: site.grant.pairId, publicKey, own, send: (data) => ws.send(data), fail: (error) => { win.failed = error.message; ws.close(); },
      ready: (seal, digits) => { win.digits = digits; win.tell = (message) => seal(JSON.stringify(message)); },
      receive: (data) => {
        if (typeof data === 'string') {
          const message = JSON.parse(data);
          win.said.push(message);
          if (message.allowed) {
            if (mode === 'gui') win.tell({ open: { mode: 'gui' } });
            else win.tell({ open: { id, cols: 120, rows: 30, ...(lead ? { lead } : {}) } });
          }
          return;
        }
        win.bytes += data.byteLength;
        screen.write(new Uint8Array(data));
        win.tell({ seen: win.bytes });
      } });
    ws.on('message', (data) => { win.wire += data.length; hear(data); });
    win.shows = (text) => waitFor(() => screen.buf.grid.some((row) => row.map((cell) => cell.ch).join('').includes(text)), `"${text}" in the browser`, 30_000);
    win.hears = (word) => waitFor(() => win.said.find((message) => word in message), `"${word}" from the computer`, 5000);
    win.hearsType = (tName, idMatch = null) => waitFor(
      () => win.said.find((m) => m.t === tName && (idMatch === null || m.id === idMatch)),
      `"t=${tName}" from the computer`,
      10_000,
    );
    win.leave = (code) => ws.close(code);
    win.freeze = () => ws._socket.pause();
    return win;
  };
  return site;
}

test('a browser opens this computer only after a yes that was given on it, for this connection and this TEHarness', async (t) => {
  await temporaryState(async (dir) => {
    const site = await website(t), stateDir = path.join(dir, 'connect'), quiet = { log: () => {}, tui: () => assert.fail('no window was allowed') };
    site.connect(stateDir);
    const online = createOnlineWindows({ ...quiet, folder: path.join(dir, 'windows'), home: dir, stateDir }); t.after(() => online.stop());
    online.start();
    await sleep(300);
    assert.equal(site.lines, 0, 'not asked yet: the website hears nothing of this computer');
    assert.deepEqual(online.status(), { allowed: null, account: ACCOUNT, asking: [], browsers: [], online: false, taken: false, address: site.grant.origin + '/app/', windows: [] });

    assert.equal(online.allow(false), true);
    await waitFor(() => site.says, 'the first word to the website', 5000);
    assert.equal(site.says.window, false); assert.equal(site.says.workAllowed, false);
    assert.equal(await site.open({ ms: 500 }), null);

    online.allow(true);
    await waitFor(() => site.says.window === true, 'the yes', 5000);
    assert.equal(online.status().online, true);
    assert.equal(await site.open({ account: 'other@example.com', ms: 500 }), null, 'the website names another account');

    site.line.close(4409);
    await waitFor(() => online.status().taken, 'another program in its place', 5000);
    online.allow(true); await waitFor(() => online.status().online, 'its own connection again', 5000);
    assert.equal(online.status().taken, false);

    // The computer sleeps for an hour: nobody tells it that its connection is dead.
    const clock = Date.now, before = site.line; let slept = 0;
    t.mock.method(Date, 'now', () => clock() + slept); slept = 3_600_000;
    await waitFor(() => site.line && site.line !== before, 'the computer to be back after its sleep', 8000);

    const second = createOnlineWindows({ ...quiet, folder: path.join(dir, 'second'), home: path.join(dir, 'connect'), stateDir }); t.after(() => second.stop());
    second.start(); await sleep(300);
    assert.equal(site.lines, 3, 'another TEHarness on this computer leaves the connection alone');
    assert.equal(second.status().allowed, null);

    site.connect(stateDir);   // connected anew, perhaps to another account
    assert.equal(browserAllowed({ stateDir }), null);
    await waitFor(() => !site.line, 'the old connection to end', 5000);
    assert.equal(online.status().allowed, null);
  });
});

test('the browser gets a TUI of its own through the website; a no, a restart of the website and the hub’s end', async (t) => {
  await temporaryState(async (dir) => {
    const site = await website(t), stateDir = path.join(dir, 'connect');
    await withPreview(ROOT, dir, async (url) => {
      const post = (address, body) => jsonRequest(url, address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const allow = (allowed) => post('/api/connect/browser', { allowed });
      await post('/api/telogins', { action: 'add_custom_provider', id: 'slow', label: 'Slow', kind: 'custom-cli', command: process.execPath, argsTemplate: ['-e', 'setTimeout(() => {}, 30_000)', '{prompt}'], enabled: true });
      const { lead } = (await post('/api/leads', { name: 'Slow answers', provider: 'custom', customProviderId: 'slow', workspace: dir, mode: 'READ' })).json;
      const windows = async () => (await jsonRequest(url, '/api/state')).json.onlineWindows;
      assert.equal((await allow(true)).status, 409, 'not connected to an account');
      site.connect(stateDir);
      assert.equal((await allow('yes')).status, 400);
      assert.equal((await allow(true)).json.allowed, true);
      await waitFor(() => site.says?.window, 'the computer on the website', 10_000);

      const wrong = await site.open({ publicKey: crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) });
      await wrong.closed; assert.equal(wrong.failed, 'not_this_computer');

      // A browser that is new here gets nothing before its digits are typed on this computer.
      const first = await site.open();
      await first.hears('asking');
      assert.match(first.digits, /^\d{6}$/);
      const state = (await jsonRequest(url, '/api/state')).json;
      assert.deepEqual([state.onlineAsking.map(({ browser, account }) => [browser, account]), state.onlineWindows], [[['Firefox on Android', ACCOUNT]], []]);
      assert.equal((await post('/api/connect/browser', { digits: first.digits === '000000' ? '000001' : '000000' })).status, 409);
      assert.equal((await post('/api/connect/browser', { digits: first.digits })).json.browser, 'Firefox on Android');
      assert.equal(site.opened.size, 1);
      await first.shows('Message "Slow answers');
      assert.ok(first.wire < first.bytes / 3, `a picture gets smaller before it travels: ${first.bytes} became ${first.wire}`);
      first.tell({ keys: 'typed far away' }); await first.shows('typed far away');
      assert.deepEqual((await windows()).map((win) => win.browser), ['Firefox on Android']);
      assert.ok(first.said.some((message) => message.build));

      // The website restarts: this computer is back within seconds, because it is in use, and the browser finds its TUI again.
      const from = Date.now(); site.says = null; site.line.close(1012); first.leave(1012);
      await waitFor(() => site.says, 'the computer after the restart', 5000);
      t.diagnostic(`back after ${Date.now() - from} ms`);
      const again = await site.open({ id: first.id }); await again.shows('typed far away');

      again.leave(1001);          // the person leaves: nobody comes back to this window
      await waitFor(async () => (await windows()).length === 0, 'the browser to be gone', 5000);

      // A message typed there while an answer is running waits, and the model is told that a person sent it, and from where.
      const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8')).leads.find((one) => one.id === lead.id);
      const last = await site.open(); await last.shows('Message "Slow answers');
      last.tell({ keys: '\x1bq' });   // Alt+Q: Enter now lets a message wait
      last.tell({ keys: 'first message\r' });
      await waitFor(() => saved().status === 'working' || saved().queue?.length, 'the first message in the hub', 10_000);
      last.tell({ keys: 'second message' }); await last.shows('second message');
      const waiting = () => saved().queue?.find((item) => item.text === 'second message');
      for (let tries = 0; tries < 20 && !waiting(); tries++) { last.tell({ keys: '\r' }); await sleep(500); }
      assert.equal(waiting()?.from, 'the browser window');

      assert.equal((await allow(false)).json.windows.length, 1, 'it is closing');
      assert.equal(await last.closed, 1000);
      await waitFor(() => site.says.window === false, 'the no', 5000);
      assert.equal((await jsonRequest(url, '/api/connect/browser')).json.allowed, false);
    }, { args: ['--live'], env: { TEHARNESS_CONNECT_STATE_DIR: stateDir } });
    await waitFor(() => !site.line, 'the connection to end with the hub', 5000);
  });
});

test('sealed online GUI bridge: HTTP, SSE, path/header isolation, chunking, and seamless GUI <-> TUI switching on one browser key', async (t) => {
  await temporaryState(async (dir) => {
    const site = await website(t), stateDir = path.join(dir, 'connect');
    site.connect(stateDir);
    await withPreview(ROOT, dir, async (url) => {
      const hubToken = await readPreviewToken(dir);
      const post = (address, body) => jsonRequest(url, address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal((await post('/api/connect/browser', { allowed: true })).json.allowed, true);
      await waitFor(() => site.says?.window, 'the computer on the website', 10_000);

      // First open GUI mode: requires 6-digit approval once for this browser key.
      const gui = await site.open({ mode: 'gui' });
      await gui.hears('asking');
      assert.equal((await post('/api/connect/browser', { digits: gui.digits })).json.browser, 'Firefox on Android');
      const ready = await gui.hearsType('ready');
      assert.equal(ready.mode, 'gui');

      // Ping/pong keepalive.
      gui.tell({ t: 'ping' });
      await gui.hearsType('pong');

      // HTTP GET /health and /api/state work with server-side operator token and never leak token or cookies.
      gui.tell({ t: 'http', id: 'h1', method: 'GET', path: '/health' });
      const h1 = await gui.hearsType('http_res', 'h1');
      assert.equal(h1.status, 200);
      assert.equal(JSON.parse(h1.body).ok, true);
      assert.equal(h1.headers['set-cookie'], undefined);

      gui.tell({ t: 'http', id: 's1', method: 'GET', path: '/api/state', headers: { cookie: 'bad=1', authorization: 'Bearer bogus', 'x-teharness-operator': 'bogus' } });
      const s1 = await gui.hearsType('http_res', 's1');
      assert.equal(s1.status, 200);
      const stateJson = JSON.parse(s1.body);
      assert.ok(Array.isArray(stateJson.leads) && stateJson.leads.length >= 2);
      assert.doesNotMatch(s1.body + JSON.stringify(s1.headers), new RegExp(hubToken), 'hub operator token must never leak to online GUI');

      // Blocked paths & methods: /api/operator*, /api/window, /computer/*, protocol-relative paths, POST /health.
      for (const [idx, reqSpec] of [
        { method: 'POST', path: '/api/operator/login-code' },
        { method: 'GET', path: '/api/operator/auth' },
        { method: 'GET', path: '/api/window' },
        { method: 'GET', path: '/computer/open/ticket' },
        { method: 'GET', path: '//evil.invalid/api/state' },
        { method: 'POST', path: '/health' },
      ].entries()) {
        const rid = `blk_${idx}`;
        gui.tell({ t: 'http', id: rid, ...reqSpec });
        const res = await gui.hearsType('http_res', rid);
        assert.ok(res.status === 403 || res.status === 404, `${reqSpec.method} ${reqSpec.path} should be blocked, got ${res.status}`);
      }

      // SSE stream receives live initial state and subsequent patch frames.
      gui.tell({ t: 'sse_open', id: 'ev1', path: '/api/events?patch=1' });
      const opened = await gui.hearsType('sse_open', 'ev1');
      assert.equal(opened.status, 200);
      await waitFor(() => gui.said.some((m) => m.t === 'sse_data' && m.id === 'ev1' && m.chunk.includes('event: state')), 'initial SSE state frame', 10_000);

      // Mutating via GUI HTTP triggers an SSE event and persists cleanly.
      const leadId = stateJson.leads[0].id;
      gui.tell({
        t: 'http',
        id: 'm1',
        method: 'POST',
        path: `/api/leads/${leadId}/message`,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Hello from sealed online GUI' }),
      });
      const m1 = await gui.hearsType('http_res', 'm1');
      assert.ok(m1.status < 300, m1.body);
      await waitFor(() => gui.said.filter((m) => m.t === 'sse_data' && m.id === 'ev1').map((m) => m.chunk).join('').includes('Hello from sealed online GUI'), 'live SSE update from GUI send', 10_000);
      gui.tell({ t: 'sse_close', id: 'ev1' });

      // Same already-approved browser key seamlessly switches to TUI mode (with ?lead=) and back to GUI without re-entering digits!
      const secondLead = stateJson.leads[1].id;
      const tui = await site.open({ mode: 'tui', lead: secondLead });
      await tui.hears('allowed');
      await tui.shows('Message "');
      assert.equal((await jsonRequest(url, '/api/state')).json.activeLeadId, secondLead, 'switching online GUI -> TUI honors lead selection');

      // Revoking browser access closes BOTH GUI and TUI sessions cleanly.
      await post('/api/connect/browser', { allowed: false });
      await Promise.all([gui.closed, tui.closed]);
    }, { env: { TEHARNESS_CONNECT_STATE_DIR: stateDir } });
  });
});

test('sealed online GUI bridge chunks responses larger than 384 KiB cleanly', async (t) => {
  await temporaryState(async (dir) => {
    const site = await website(t), stateDir = path.join(dir, 'connect');
    site.connect(stateDir);
    const bigPayload = JSON.stringify({ ok: true, blob: 'A'.repeat(550_000) });
    const fakeHub = http.createServer((req, res) => {
      assert.equal(req.headers.authorization, 'Bearer thop_secret_test');
      assert.equal(req.headers['x-teharness-client'], 'browser window');
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'leak=1' });
      res.end(bigPayload);
    });
    await new Promise((done) => fakeHub.listen(0, '127.0.0.1', done));
    t.after(() => fakeHub.close());

    const online = createOnlineWindows({
      folder: path.join(dir, 'windows'),
      home: dir,
      stateDir,
      log: () => {},
      tui: () => assert.fail('not TUI'),
      hub: () => ({ url: `http://127.0.0.1:${fakeHub.address().port}`, operatorToken: 'thop_secret_test' }),
    });
    t.after(() => online.stop());
    online.start();
    online.allow(true);
    await waitFor(() => site.says?.window, 'computer online', 5000);

    const gui = await site.open({ mode: 'gui' });
    await gui.hears('asking');
    online.allowDigits(gui.digits);
    await gui.hearsType('ready');

    gui.tell({ t: 'http', id: 'big1', method: 'GET', path: '/api/state' });
    const start = await gui.hearsType('http_start', 'big1');
    assert.equal(start.status, 200);
    assert.equal(start.headers['set-cookie'], undefined);
    await gui.hearsType('http_end', 'big1');
    const chunks = gui.said.filter((m) => m.t === 'http_chunk' && m.id === 'big1');
    assert.ok(chunks.length >= 2, `expected chunked transfer, got ${chunks.length} chunks`);
    assert.equal(chunks.map((c) => c.chunk).join(''), bigPayload);
    gui.leave(1001);
  });
});

/** Online windows whose TUI is not started: the page's `open` ends at a program that is not there. */
async function gate(t, dir) {
  const site = await website(t), stateDir = path.join(dir, 'connect'), started = [];
  site.connect(stateDir);
  const online = createOnlineWindows({ folder: path.join(dir, 'windows'), home: dir, stateDir, log: () => {}, tui: () => { started.push(1); return { script: path.join(ROOT, 'tui/teharness-tui.mjs'), args: ['--help'], env: process.env }; } });
  t.after(() => online.stop());
  online.start(); online.allow(true);
  await waitFor(() => site.says?.window, 'the computer on the website', 5000);
  return { site, stateDir, online, started };
}

test('finding 1: the website alone cannot open this computer, whatever it says about the account', async (t) => {
  await temporaryState(async (dir) => {
    const { site, stateDir, online, started } = await gate(t, dir);
    // The website names the right account, as it can for anybody. Nobody typed anything on the computer.
    const forged = await site.open();
    await forged.hears('asking');
    forged.tell({ open: { id: forged.id, cols: 120, rows: 30 } }); forged.tell({ keys: 'id\r' }); await sleep(300);
    assert.deepEqual([started.length, online.status().windows, site.opened.size, forged.bytes], [0, [], 0, 0]);

    // A browser that was allowed is known again; another one is not, though the website says the same about it.
    assert.equal(online.allowDigits(`${forged.digits.slice(0, 3)} ${forged.digits.slice(3)}`), 'Firefox on Android');
    await forged.hears('allowed'); forged.leave(1001);
    const again = await site.open(); await again.hears('allowed'); again.leave(1001);
    const other = await site.open({ own: await newBrowserKey() }); await other.hears('asking'); other.leave(1001);
    await waitFor(() => !online.status().asking.length, 'it stopped asking', 3000);

    // Its permission belongs to this connection, and ends when it is taken back.
    const [{ id }] = online.status().browsers;
    const last = await site.open(); await last.hears('allowed');
    assert.equal(online.forget(id), true); await last.closed;
    const gone = await site.open(); await gone.hears('asking'); online.refuseAsking(); assert.equal((await gone.hears('refused')).refused, 'no');
    const next = await site.open(); await next.hears('asking'); online.allowDigits(next.digits);
    assert.equal(allowedBrowsers({ stateDir }).length, 1);
    site.connect(stateDir); assert.equal(allowedBrowsers({ stateDir }).length, 0);
    await online.stop();
  });
});

test('finding 1: somebody in between, who reads along, gives the browser and the computer different digits', async (t) => {
  await temporaryState(async (dir) => {
    const { site, online } = await gate(t, dir);
    const middle = crypto.generateKeyPairSync('ed25519'), { fromComputer } = await import('../server/lib/window-seal.mjs');
    let toBrowser, shown;
    const victim = await fromBrowser({ computer: site.grant.pairId, publicKey: middle.publicKey.export({ type: 'spki', format: 'pem' }), own: await newBrowserKey(), send: (data) => setTimeout(() => toBrowser(data), 50), fail: assert.ifError, receive: () => {}, ready: (send, digits) => { shown = digits; } });
    toBrowser = fromComputer({ computer: site.grant.pairId, sign: async (bytes) => crypto.sign(null, bytes, middle.privateKey), send: (data) => victim(data), receive: () => {}, fail: assert.ifError, ready: () => {} });
    await waitFor(() => shown, 'the digits in the browser', 3000);
    const own = await site.open(); await own.hears('asking');
    assert.notEqual(own.digits, shown);
    assert.equal(online.allowDigits(shown), null, 'the owner types what his browser shows, and nobody gets in');
    assert.deepEqual(online.status().windows, []);
  });
});

test('the digits: three wrong entries, five minutes, three browsers at once, and only for the browser that shows them', async (t) => {
  await temporaryState(async (dir) => {
    const { site, online } = await gate(t, dir), ask = async (own) => { const win = await site.open({ own: own ?? await newBrowserKey() }); await win.hears('asking'); return win; };
    const one = await ask(), bad = one.digits === '123456' ? '123457' : '123456';
    for (let i = 0; i < 3; i++) assert.equal(online.allowDigits(bad), null);
    assert.equal((await one.hears('refused')).refused, 'wrong');
    assert.equal(online.allowDigits(one.digits), null, 'too late for the right ones');
    const three = [await ask(), await ask(), await ask()], four = await site.open({ own: await newBrowserKey() });
    assert.equal((await four.hears('refused')).refused, 'busy');
    assert.equal(new Set(three.map((win) => win.digits)).size, 3);
    online.allowDigits(three[1].digits); await three[1].hears('allowed');
    three[0].leave(1001); await waitFor(() => online.status().asking.length === 1, 'one to leave', 3000);
    const twice = await newBrowserKey(), [tab, other] = [await ask(twice), await ask(twice)];
    online.allowDigits(tab.digits); await tab.hears('allowed'); await other.hears('allowed');
    assert.ok(!three[0].said.some((word) => word.allowed) && !three[2].said.some((word) => word.allowed));
    online.allow(false); await three[2].closed; await three[1].closed; await online.stop();
  });
});

test('finding 6: nothing typed after "off" arrives, also when the other end does not answer the goodbye', async (t) => {
  await temporaryState(async (dir) => {
    const { site, online } = await gate(t, dir), win = await site.open(); await win.hears('asking'); online.allowDigits(win.digits); await win.hears('allowed');
    win.freeze();                       // the website keeps the connection and says nothing about the goodbye
    const from = Date.now(); online.allow(false);
    await waitFor(() => !online.status().windows.length, 'the window to be cut off', 4000);
    assert.ok(Date.now() - from < 3500);
    await online.stop();
  });
});

test('`teharness connect` names the account first, then asks for the digits', async (t) => {
  await temporaryState(async (dir) => {
    const site = await website(t), stateDir = path.join(dir, 'connect'), calls = []; let waits = false;
    const before = { ...process.env }; t.after(() => { for (const name of ['TEHARNESS_CONNECT_STATE_DIR', 'TEHARNESS_STATE_DIR']) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; });
    process.env.TEHARNESS_CONNECT_STATE_DIR = stateDir; process.env.TEHARNESS_STATE_DIR = dir;
    // The website as far as pairing goes: somebody else, ben, approved the code.
    const account = http.createServer(async (req, res) => {
      let body = ''; for await (const part of req) body += part;
      const say = (value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (req.url.endsWith('/claim')) return res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ claim: { code: 'ABCD2345', pollToken: POLL, expiresAtMs: Date.now() + 600_000, intervalSeconds: 1 } }));
      return say({ state: 'granted', deviceToken: 'dt_' + 'b'.repeat(43), device: { pairId: 'pair-' + '1'.repeat(32), name: 'laptop' }, account: { email: 'ben@example.com' } });
    });
    await new Promise((done) => account.listen(0, '127.0.0.1', done)); t.after(() => account.close());
    // The hub, as far as the command sees it.
    const hub = http.createServer(async (req, res) => {
      let body = ''; for await (const part of req) body += part;
      const said = body ? JSON.parse(body) : {}; calls.push(said);
      if ('allowed' in said) allowBrowser(said.allowed, { stateDir, home: dir });
      const asking = waits ? [{ browser: 'Firefox on Linux' }] : [], good = !said.digits || said.digits === '654321';
      res.writeHead(good ? 200 : 409, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: good, browser: 'Firefox on Linux', asking, browsers: [], account: 'ben@example.com', allowed: true, online: true, address: 'https://site.example/app/', windows: [] }));
    });
    await new Promise((done) => hub.listen(0, '127.0.0.1', done)); t.after(() => hub.close());
    const run = async (args, answers, origin) => {
      const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()], out = [], text = () => out.join('');
      for (const stream of [stdout, stderr]) stream.on('data', (data) => out.push(String(data)));
      Object.assign(stdin, { isTTY: Boolean(answers) }); Object.assign(stdout, { isTTY: Boolean(answers) });
      const ended = runConnectCommand([...args, '--no-open', '--origin', origin ?? site.grant.origin], { stdin, stdout, stderr, localHub: async () => ({ url: `http://127.0.0.1:${hub.address().port}`, token: 'thop_test' }),
        createConnectHostImpl: () => { throw Error('went on as before'); } }).catch((error) => error.message);
      for (const [i, answer] of (answers ?? []).entries()) { await waitFor(() => text().split('Digits (Enter').length > i + 1, 'the question', 8000); stdin.write(answer); }
      return { code: await ended, text: text() };
    };

    const paired = await run([], ['\n'], `http://127.0.0.1:${account.address().port}`);
    assert.equal(paired.code, 0, paired.text);
    const [connected, page, question] = ['Connected "laptop" to ben@example.com', 'signed in as ben@example.com', 'Digits (Enter'].map((words) => paired.text.indexOf(words));
    assert.ok(connected > 0 && connected < page && page < question, 'finding 3: the account comes first: ' + paired.text);
    assert.ok(!/\(Y\/n\)/.test(paired.text));
    assert.equal(allowedBrowsers({ stateDir }).length, 0, 'whoever approved the code has no window here');

    site.connect(stateDir); calls.length = 0; waits = true;
    assert.equal((await run([])).code, 'went on as before'); assert.equal(calls.length, 0, 'nobody is there to answer');
    const typed = await run([], ['111111\n', '654321\n']);
    assert.equal(typed.code, 0); assert.match(typed.text, /These are not the digits[^]*Firefox on Linux may use this computer from now on/);
    assert.deepEqual(calls.filter((one) => one.digits).map((one) => one.digits), ['111111', '654321']);
    assert.match((await run(['--status'])).text, /Use from a signed-in browser: on/);
    const off = await run(['--browser', 'off']);
    assert.equal(off.code, 0); assert.equal(browserAllowed({ stateDir, home: dir }), false);
    assert.match((await run(['--browser', 'maybe'])).code, /on or off/);
  });
});
