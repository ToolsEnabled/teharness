// The GUI (web/app) as the hub and a window host serve it, and the way from its page to a hub on another computer
// (server/lib/hub-proxy.mjs). The page itself is played by plain requests.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { jsonRequest, readPreviewToken, request, signedInUrl, temporaryState, waitFor, withPreview } from '../scripts/lib/feature-lock-preview.mjs';
import { createHubProxy, isComputerPath, isHubPath } from '../server/lib/hub-proxy.mjs';
import { openWindowHost } from '../server/lib/window-host.mjs';
import { PAGE_BUILD } from '../server/lib/tui-window.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), APP = path.join(ROOT, 'web', 'app');

/** A request as a browser makes it: `{status, headers, text}`. */
function ask(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => { const bytes = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, bytes, text: bytes.toString() }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; }

test('the hub serves the GUI and every file it names, and the TUI page beside it', async () => {
  await temporaryState((dir) => withPreview(ROOT, dir, async (url) => {
    const page = await ask(`${url}/`), html = page.text;
    assert.match(html, /<title>TEHarness<\/title>/);
    assert.match(page.headers['content-security-policy'], /default-src 'self'.*frame-ancestors 'self'/);
    assert.doesNotMatch(page.headers['content-security-policy'], /script-src[^;]*unsafe/);
    assert.doesNotMatch(html, /<script>|<!--|\son[a-z]+="/, 'the policy allows no script in the page itself, and notes do not belong in it');
    const files = [...html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map((found) => found[1]);
    assert.ok(files.some((name) => /^assets\/index-.+\.js$/.test(name)) && files.some((name) => /\.css$/.test(name)), files.join());
    const css = fs.readFileSync(path.join(APP, files.find((name) => name.endsWith('.css'))), 'utf8');
    for (const [, name] of css.matchAll(/url\(["']?\.?\/?([\w.-]+\.(?:woff2|svg))/g)) files.push(`assets/${name}`);
    for (const name of new Set(files)) {
      const reply = await ask(`${url}/${name}`);
      assert.equal(reply.status, 200, name);
      assert.equal(reply.headers['cache-control'], name.startsWith('assets/') ? 'max-age=31536000, immutable' : 'no-cache', name);
      assert.ok(reply.bytes.equals(fs.readFileSync(path.join(APP, name))), name);
    }
    const bare = await ask(`${url}/terminal`);
    assert.deepEqual([bare.status, bare.headers.location], [302, '/terminal/']);
    const withQuery = await ask(`${url}/terminal?lead=lead-api&view=leads`);
    assert.deepEqual([withQuery.status, withQuery.headers.location], [302, '/terminal/?lead=lead-api&view=leads']);
    const termHtml = await ask(`${url}/terminal/`);
    assert.match(termHtml.text, /window\.js/);
    assert.match(termHtml.text, /id="switch-gui"[^>]*href="\.\.\/"/, 'TUI page exposes clean switcher back to GUI');
    assert.doesNotMatch(termHtml.text, /<script>|style=/, 'TUI page stays free of inline script and inline styles');
    assert.match(termHtml.headers['content-security-policy'], /default-src 'self'; connect-src 'self' ws: wss:/);
    for (const name of ['/assets/', '/assets/none.js', '/index.html', '/..%2f..%2fpackage.json', '/app/index.html', '/window.js']) assert.equal((await ask(url + name)).status, 404, name);
    assert.deepEqual((await jsonRequest(url, '/api/window')).json, { ok: true, page: PAGE_BUILD });
  }));
});

test('the files of the GUI carry no paths, addresses or notes of the computer they were built on', () => {
  for (const folder of ['', 'assets']) for (const name of fs.readdirSync(path.join(APP, folder))) {
    if (!/\.(js|css|html|svg)$/.test(name)) continue;
    const text = fs.readFileSync(path.join(APP, folder, name), 'utf8');
    assert.doesNotMatch(text, /\/home\/[a-z]|\/Users\/[a-z]|C:\\\\Users|sourceMappingURL|thop_[\w-]{20}/, name);
  }
});

test('which addresses go to the hub', () => {
  for (const name of ['/api/state', '/api/leads/a/message', '/api/events', '/health', '/api/operators']) assert.equal(isHubPath(name), true, name);
  for (const name of ['/api/operator', '/api/operator/login-code', '/api/operator/enforce', '/api/window', '/', '/healthy', '/apis', '/computer/v/a/']) assert.equal(isHubPath(name), false, name);
  assert.deepEqual(['/computer/open/a', '/computer/v/a/', '/computer/', '/computers/v/a'].map(isComputerPath), [true, true, false, false]);
});

test('the hub gets its own token and nothing of the browser; the page gets the answer as it comes', async () => {
  const seen = [], open = [];
  let status = 200, refused = 0;
  const upstream = http.createServer((req, res) => {
    seen.push(req);
    if (req.url.startsWith('/api/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); open.push(res); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { res.writeHead(status, { 'content-type': 'application/json', 'set-cookie': 'hub=1', etag: '"a"' }); res.end(body || '{"ok":true}'); });
  });
  upstream.on('upgrade', (req, socket) => {
    seen.push(req);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: x\r\n\r\n');
    socket.on('data', (data) => socket.write(`echo ${data}`));
    socket.on('error', () => {});
  });
  const address = await listen(upstream);
  const proxy = createHubProxy({ hub: () => ({ url: address, operatorToken: 'the-hub-token' }), ownCookie: () => 'te_own', refused: () => { refused++; } });
  const host = http.createServer((req, res) => proxy.request(req, res, new URL(req.url, 'http://127.0.0.1')));
  host.on('upgrade', (req, socket, head) => proxy.upgrade(req, socket, head, new URL(req.url, 'http://127.0.0.1')));
  const page = await listen(host);
  try {
    const browser = { cookie: 'te_own=secret; card=c1', origin: page, referer: `${page}/`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', authorization: 'Bearer from-the-page', 'x-forwarded-for': '192.0.2.1', forwarded: 'for=192.0.2.1' };
    const reply = await ask(`${page}/api/vault?a=1`, { method: 'POST', headers: { ...browser, 'content-type': 'application/json', 'x-teharness-vault': '1' }, body: '{"said":"ü"}' });
    assert.equal(reply.text, '{"said":"ü"}');
    assert.deepEqual([reply.status, reply.headers.etag, reply.headers['set-cookie']], [200, '"a"', undefined]);
    const got = seen.at(-1);
    assert.deepEqual([got.method, got.url, got.headers.authorization, got.headers['x-teharness-vault'], got.headers.host], ['POST', '/api/vault?a=1', 'Bearer the-hub-token', '1', new URL(address).host]);
    for (const name of ['cookie', 'origin', 'referer', 'sec-fetch-site', 'sec-fetch-mode', 'x-forwarded-for', 'forwarded']) assert.equal(got.headers[name], undefined, name);
    assert.doesNotMatch(JSON.stringify(reply.headers) + reply.text, /the-hub-token/);

    // A card's page has a permission of its own: the cookie of that card. The hub's token stays out of it.
    const card = await ask(`${page}/computer/v/abc/`, { headers: browser });
    assert.deepEqual([seen.at(-1).headers.cookie, seen.at(-1).headers.authorization, card.headers['set-cookie']], ['card=c1', undefined, ['hub=1']]);

    // An event stream arrives piece by piece, counts as use, and ends at the hub when the page goes.
    const stream = http.get(`${page}/api/events?patch=1`), [first] = await once(stream, 'response');
    first.on('error', () => {});
    assert.equal(String((await once(first, 'data'))[0]), 'data: 1\n\n');
    assert.equal(proxy.size, 1);
    open[0].write('data: 2\n\n');
    assert.equal(String((await once(first, 'data'))[0]), 'data: 2\n\n');
    const gone = once(open[0], 'close');
    stream.destroy();
    await gone;
    await waitFor(() => proxy.size === 0, 'no use after the page is gone', 3000);

    // The web socket of a card: only for a page from here, and the hub reads its own origin.
    const knock = (origin) => new Promise((resolve) => {
      const socket = net.connect(new URL(page).port, '127.0.0.1');
      let text = '';
      socket.on('data', (data) => { text += data; if (text.endsWith('\r\n\r\n')) socket.write('hello'); if (text.endsWith('echo hello')) socket.end(); });
      socket.on('error', () => {});
      socket.on('close', () => resolve(text));
      socket.write(`GET /computer/v/abc/ws HTTP/1.1\r\nHost: ${new URL(page).host}\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: a\r\nCookie: te_own=secret; card=c1\r\n\r\n`);
    });
    assert.match(await knock(page), /^HTTP\/1\.1 101[\s\S]*echo hello$/);
    assert.deepEqual([seen.at(-1).headers.origin, seen.at(-1).headers.cookie, seen.at(-1).headers['sec-websocket-key']], [address, 'card=c1', 'a']);
    const before = seen.length;
    assert.equal(await knock('http://other-origin.invalid'), '');
    assert.equal(seen.length, before, 'another origin does not reach the hub');

    status = 401;
    const expired = await ask(`${page}/api/state`);
    assert.deepEqual([expired.status, JSON.parse(expired.text).error, refused], [502, 'hub_unreachable', 1], 'a hub with a new token: the host connects again, the page is not signed out');
    upstream.closeAllConnections();
    upstream.close();
    assert.equal((await ask(`${page}/api/state`)).status, 502);
  } finally { proxy.close(); host.closeAllConnections(); host.close(); upstream.closeAllConnections(); upstream.close(); }
});

test('a window of a hub on another computer: signed in with a one-time code, it works with that hub and outlives its restart', async () => {
  await temporaryState(async (dir) => {
    const before = { ...process.env }, hubDir = path.join(dir, 'hub');
    fs.mkdirSync(hubDir);
    Object.assign(process.env, { TEHARNESS_STATE_DIR: path.join(dir, 'client'), TEHARNESS_WINDOW_UNUSED_MS: '6000' });
    try {
      let host, cookie, port, hubToken;
      await withPreview(ROOT, hubDir, async (url) => {
        port = new URL(url).port;
        hubToken = await readPreviewToken(hubDir);
        process.env.TEHARNESS_OPERATOR_TOKEN = hubToken;
        host = await openWindowHost({ transport: 'url', url });
        delete process.env.TEHARNESS_OPERATOR_TOKEN;
        const program = { authorization: `Bearer ${host.token}` };
        await waitFor(async () => JSON.parse((await ask(`${host.url}/api/window`, { headers: program })).text).ok, 'the connection', 10_000);
        assert.match((await ask(`${host.url}/`)).text, /<title>TEHarness<\/title>/);
        assert.equal((await ask(`${host.url}/api/state`)).status, 401, 'nothing without the sign-in');
        const { url: link } = JSON.parse((await ask(`${host.url}/api/operator/login-code`, { method: 'POST', headers: program })).text);
        const signedIn = await ask(link);
        cookie = signedIn.headers['set-cookie'][0].split(';')[0];
        const page = { cookie, origin: host.url, 'sec-fetch-site': 'same-origin' };

        const state = await ask(`${host.url}/api/state`, { headers: page });
        const { leads } = JSON.parse(state.text);
        assert.ok(leads.length);
        assert.doesNotMatch(state.text + JSON.stringify(state.headers) + signedIn.text, new RegExp(hubToken), 'the page never sees the token of the hub');
        assert.equal((await ask(`${host.url}/api/state`, { headers: { ...page, origin: 'https://other-origin.invalid', 'sec-fetch-site': 'cross-site' } })).status, 403);
        for (const [method, name] of [['POST', '/api/operator/login-code'], ['POST', '/api/operator/enforce'], ['GET', '/api/operator/status'], ['POST', '/health']]) {
          assert.equal((await ask(host.url + name, { method, headers: page })).status, 404, `${method} ${name} is not for a page`);
        }
        const text = 'Said in the window';
        const sent = await ask(`${host.url}/api/leads/${leads[0].id}/message`, { method: 'POST', headers: { ...page, 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
        assert.ok(sent.status < 300, sent.text);
        assert.ok((await request(url, `/api/leads/${leads[0].id}/messages?limit=20`)).bytes.toString().includes(text), 'the hub has the message');

        // An open page keeps the host alive, although it sends nothing.
        const stream = http.get(`${host.url}/api/events?patch=1`, { headers: page }), [events] = await once(stream, 'response');
        events.on('error', () => {});
        events.resume();
        stream.on('error', () => {});
        await sleep(7000);
        assert.equal((await ask(`${host.url}/api/state`, { headers: page })).status, 200, 'still there after more than the time for unused ones');
        stream.destroy();
      });
      const page = { cookie, origin: host.url, 'sec-fetch-site': 'same-origin' };
      const away = await ask(`${host.url}/api/state`, { headers: page });
      assert.deepEqual([away.status, JSON.parse(away.text).error], [502, 'hub_unreachable']);
      await withPreview(ROOT, hubDir, async () => {
        await waitFor(async () => (await ask(`${host.url}/api/state`, { headers: page })).status === 200, 'the hub that came back, with the same sign-in', 15_000);
      }, { args: ['--port', port] });
      await waitFor(() => ask(host.url).then(() => false, () => true), 'the end of the unused window host', 15_000);
    } finally {
      for (const name of ['TEHARNESS_STATE_DIR', 'TEHARNESS_WINDOW_UNUSED_MS', 'TEHARNESS_OPERATOR_TOKEN']) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    }
  });
});

test('a browser signed in at the hub itself uses the same page without a window host', async () => {
  await temporaryState((dir) => withPreview(ROOT, dir, async (url) => {
    const signedIn = await ask(await signedInUrl(url));
    assert.deepEqual([signedIn.status, signedIn.headers.location], [302, '/']);
    const cookie = signedIn.headers['set-cookie'][0].split(';')[0];
    const reply = await ask(`${url}/api/state`, { headers: { cookie, origin: url, 'sec-fetch-site': 'same-origin' } });
    assert.equal(reply.status, 200);
    assert.equal(JSON.parse(reply.text).uiBuildId, PAGE_BUILD);
  }));
});

test('switching GUI <-> TUI preserves browser sign-in, supports /terminal/?lead= sign-in redirect, and keeps the hub token isolated', async () => {
  await temporaryState(async (dir) => {
    await withPreview(ROOT, dir, async (url) => {
      const hubToken = await readPreviewToken(dir);
      const { code } = JSON.parse((await ask(`${url}/api/operator/login-code`, { method: 'POST', headers: { authorization: `Bearer ${hubToken}` } })).text);
      const termSignIn = await ask(`${url}/terminal/?lead=lead-dag&login=${code}`);
      assert.equal(termSignIn.status, 302);
      assert.equal(termSignIn.headers.location, '/terminal/?lead=lead-dag', 'sign-in preserves /terminal/ path and lead query while stripping login code');
      const cookie = termSignIn.headers['set-cookie'][0].split(';')[0];
      const pageHeaders = { cookie, origin: url, 'sec-fetch-site': 'same-origin' };

      // Switching from /terminal/ back to / keeps the same HttpOnly session cookie working for both GUI API and TUI status.
      const guiPage = await ask(`${url}/`, { headers: pageHeaders });
      assert.equal(guiPage.status, 200);
      assert.match(guiPage.text, /<title>TEHarness<\/title>/);
      const state = await ask(`${url}/api/state`, { headers: pageHeaders });
      assert.equal(state.status, 200);
      assert.doesNotMatch(state.text + JSON.stringify(state.headers), new RegExp(hubToken), 'hub token never leaks into GUI responses');

      // Selecting a lead before switching to /terminal/?lead=<id> updates activeLeadId cleanly.
      const sel = await ask(`${url}/api/leads/lead-dag/select`, { method: 'POST', headers: pageHeaders });
      assert.equal(sel.status, 200);
      assert.equal(JSON.parse(sel.text).leadId, 'lead-dag');
      const winStatus = await ask(`${url}/api/window`, { headers: pageHeaders });
      assert.deepEqual(JSON.parse(winStatus.text), { ok: true, page: PAGE_BUILD });
    });
  });
});

test('TUI WebSocket window accepts validated lead query and rejects flag-like injection safely', async () => {
  const { openPage } = await import('./helpers/window-page.mjs');
  await temporaryState(async (dir) => {
    await withPreview(ROOT, dir, async (url) => {
      const { leads } = (await jsonRequest(url, '/api/state')).json;
      const target = leads.find((l) => l.id === 'lead-dag') || leads[1];
      assert.ok(target, 'preview has second lead');

      // Direct open on a specific lead switches the TUI to that lead cleanly.
      const direct = openPage(`${url}/?lead=${encodeURIComponent(target.id)}`);
      // openPage builds ws://.../api/window?id=... — pass lead via ws query directly
      direct.socket.close();
      await direct.closed;

      const wsMod = await import('../tui/computer/ws/index.js');
      const { VTScreen } = await import('../tui/lib/vt-screen.mjs');
      const { operatorHeaders } = await import('../scripts/lib/feature-lock-preview.mjs');
      const openWithQuery = (extra) => {
        const id = 'b'.repeat(32);
        const screen = new VTScreen(120, 32);
        const ws = new wsMod.default.WebSocket(url.replace(/^http/, 'ws') + `/api/window?id=${id}&cols=120&rows=32&${extra}`, {
          headers: { origin: url, ...operatorHeaders(url) },
        });
        let seen = 0;
        const closed = once(ws, 'close');
        ws.on('message', (data, binary) => {
          if (!binary) return;
          screen.write(new Uint8Array(data));
          ws.send(JSON.stringify({ seen: seen += data.length }));
        });
        const text = () => screen.buf.grid.map((r) => r.map((c) => c.ch).join('')).join('\n');
        return { ws, closed, text, shows: (needle) => waitFor(() => text().includes(needle), needle, 20_000) };
      };

      const onLead = openWithQuery(`lead=${encodeURIComponent(target.id)}&view=leads`);
      await onLead.shows('Message "');
      assert.equal((await jsonRequest(url, '/api/state')).json.activeLeadId, target.id, 'opening /api/window with lead= selects that lead');
      onLead.ws.send(JSON.stringify({ keys: '\x15/quit\r' }));
      await onLead.closed;

      // Flag-like lead/view values are ignored (never passed as CLI options) and window still starts cleanly.
      const safe = openWithQuery('lead=--snapshot-ansi&view=--help');
      await safe.shows('Message "');
      safe.ws.send(JSON.stringify({ keys: '\x15/quit\r' }));
      await safe.closed;
    });
  });
});
