import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
