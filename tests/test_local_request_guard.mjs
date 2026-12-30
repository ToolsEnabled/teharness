import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  isLocalProgramRequest,
  isTrustedLocalRequest,
  requestHostName,
} from '../server/lib/local-request-guard.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

// One raw request, so the Host and Origin headers are exactly what the test says.
function send(port, { method = 'GET', pathName = '/health', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('Only pages and tools on this machine can drive the harness', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-guard-'));
  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: path.join(tmpDir, 'state') });
  try {
    const { url } = await harness.listen();
    const port = Number(new URL(url).port);
    const own = `127.0.0.1:${port}`;
    const post = (headers) => send(port, {
      method: 'POST', pathName: '/api/board', headers: { 'content-type': 'text/plain', ...headers }, body: JSON.stringify({ text: '' }),
    });

    // Allowed: the machine's own tools (no Origin) and the harness's own page.
    assert.equal(await send(port, { headers: { host: own } }), 200, 'local GET');
    assert.equal(await send(port, { headers: { host: `localhost:${port}` } }), 200, 'localhost GET');
    assert.notEqual(await post({ host: own }), 403, 'local tool POST');
    assert.notEqual(await post({ host: own, origin: `http://${own}`, 'sec-fetch-site': 'same-origin' }), 403, 'own page POST');

    // Refused: another site's page, a page on another local port, an opaque origin, a rebound host name.
    assert.equal(await post({ host: own, origin: 'https://example.com' }), 403, 'other site POST');
    assert.equal(await post({ host: own, 'sec-fetch-site': 'cross-site' }), 403, 'cross-site POST without Origin');
    assert.equal(await post({ host: own, origin: 'http://127.0.0.1:1' }), 403, 'other local port POST');
    assert.equal(await post({ host: own, origin: 'null' }), 403, 'opaque origin POST');
    assert.equal(await send(port, { headers: { host: `example.com:${port}` } }), 403, 'rebound host GET');
  } finally {
    await harness.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local-request-guard rejects malformed Host, spoofed Origin, and traversal API reads directly', () => {
  assert.equal(requestHostName({ headers: { host: '127.0.0.1:45280' } }), '127.0.0.1');
  assert.equal(requestHostName({ headers: { host: 'LOCALHOST:8080' } }), 'localhost');
  assert.equal(requestHostName({ headers: { host: '[::1]:45280' } }), '::1');
  assert.equal(requestHostName({ headers: {} }), '');
  assert.equal(requestHostName({ headers: { host: '127.0.0.1:badport' } }), '127.0.0.1:badport');

  for (const badHost of ['', 'example.com:45280', 'localhost.example.com:45280', '198.51.100.10:45280', '127.0.0.1:badport', '[::1']) {
    assert.equal(isTrustedLocalRequest({ method: 'GET', url: '/health', headers: { host: badHost } }, '127.0.0.1'), false, `GET bad host ${badHost}`);
    assert.equal(isTrustedLocalRequest({ method: 'POST', url: '/api/board', headers: { host: badHost } }, '127.0.0.1'), false, `POST bad host ${badHost}`);
  }

  // Non-API pages remain reachable via link; /api/ reads (including traversal-normalized paths) refuse cross-origin callers.
  assert.equal(isTrustedLocalRequest({ method: 'GET', url: '/', headers: { host: '127.0.0.1:45280', origin: 'https://example.com', 'sec-fetch-site': 'cross-site' } }, '127.0.0.1'), true);
  assert.equal(isTrustedLocalRequest({ method: 'GET', url: '/assets/../api/state', headers: { host: '127.0.0.1:45280', origin: 'https://example.com' } }, '127.0.0.1'), false);
  assert.equal(isTrustedLocalRequest({ method: 'GET', url: '/assets/../api/state', headers: { host: '127.0.0.1:45280', 'sec-fetch-site': 'cross-site' } }, '127.0.0.1'), false);
  assert.equal(isTrustedLocalRequest({ method: 'GET', url: '/api/state', headers: { host: '127.0.0.1:45280', origin: 'http://127.0.0.1:45280', 'sec-fetch-site': 'same-origin' } }, '127.0.0.1'), true);

  for (const badOrigin of ['https://example.org', 'http://198.51.100.10:45280', 'http://localhost:45280', 'http://127.0.0.1:9999', 'not-a-url', 'null']) {
    assert.equal(isTrustedLocalRequest({ method: 'POST', url: '/api/board', headers: { host: '127.0.0.1:45280', origin: badOrigin } }, '127.0.0.1'), false, `POST bad origin ${badOrigin}`);
  }
  assert.equal(isTrustedLocalRequest({ method: 'POST', url: '/api/board', headers: { host: '[::1]:45280', origin: 'http://[::1]:45280', 'sec-fetch-site': 'same-origin' } }, '127.0.0.1'), true);

  assert.equal(isLocalProgramRequest({ headers: { host: '127.0.0.1:45280' } }), true);
  assert.equal(isLocalProgramRequest({ headers: { host: '[::1]:45280' } }), true);
  assert.equal(isLocalProgramRequest({ headers: { host: 'example.com:45280' } }), false);
  assert.equal(isLocalProgramRequest({ headers: { host: '127.0.0.1:45280', origin: 'http://127.0.0.1:45280' } }), false);
  assert.equal(isLocalProgramRequest({ headers: { host: '127.0.0.1:45280', 'sec-fetch-site': 'same-origin' } }), false);
});

test('Ephemeral loopback server refuses spoofed Host, malformed Origin, and cross-origin API reads', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-guard-edge-'));
  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: path.join(tmpDir, 'state') });
  try {
    const { url } = await harness.listen();
    const port = Number(new URL(url).port);
    const own = `127.0.0.1:${port}`;
    const post = (headers) => send(port, {
      method: 'POST', pathName: '/api/board', headers: { 'content-type': 'text/plain', ...headers }, body: JSON.stringify({ text: '' }),
    });

    // Spoofed and malformed Host headers are refused on both GET and POST.
    for (const badHost of [`localhost.example.com:${port}`, `127.0.0.1.example.com:${port}`, `198.51.100.10:${port}`, '127.0.0.1:notaport']) {
      assert.equal(await send(port, { headers: { host: badHost } }), 403, `GET spoofed host ${badHost}`);
      assert.equal(await post({ host: badHost }), 403, `POST spoofed host ${badHost}`);
    }

    // Non-loopback, host-mismatched, malformed, and cross-site Origins are refused on POST and /api/ GET (including traversal).
    assert.equal(await post({ host: own, origin: `http://198.51.100.10:${port}` }), 403, 'non-loopback IP Origin POST');
    assert.equal(await post({ host: own, origin: `http://localhost:${port}` }), 403, 'host-mismatched Origin POST');
    assert.equal(await post({ host: own, origin: 'not-a-valid-origin' }), 403, 'malformed Origin POST');
    assert.equal(await post({ host: own, origin: `http://${own}`, 'sec-fetch-site': 'cross-site' }), 403, 'cross-site header overrides matching Origin');
    assert.equal(await send(port, { pathName: '/api/state', headers: { host: own, origin: 'https://example.org' } }), 403, 'cross-origin API GET');
    assert.equal(await send(port, { pathName: '/x/../api/state', headers: { host: own, 'sec-fetch-site': 'cross-site' } }), 403, 'traversal cross-site API GET');

    // Valid loopback requests remain permitted.
    assert.equal(await send(port, { headers: { host: `[::1]:${port}` } }), 200, 'IPv6 loopback GET');
    assert.notEqual(await post({ host: `localhost:${port}`, origin: `http://localhost:${port}`, 'sec-fetch-site': 'same-origin' }), 403, 'same-origin localhost POST');
  } finally {
    await harness.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
