// Alt+O is a plain TECI API ON/OFF switch. Turning it ON must really enable the hosted API
// (earlier the chosen mode was saved but the API stayed off), and OFF must disable it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';

const TUI = fileURLToPath(new URL('../tui/teharness-tui.mjs', import.meta.url));

async function jsonReq(baseUrl, pathname, method = 'GET', body = null) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

test('settings switch turns the hosted TECI API on and off', { timeout: 20000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-teci-toggle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'preview',
    apiUrl: 'http://127.0.0.1:9/api/v1/teci', teciApiEnabled: false,
    localLlmUrl: 'http://127.0.0.1:0', probeVersionsOnStart: false });
  try {
    const { url } = await hub.listen();
    const on = async () => (await jsonReq(url, '/api/state')).json.teciApiEnabled;
    const post = async (body) => {
      const r = await jsonReq(url, '/api/settings', 'POST', body);
      assert.ok(r.status < 300, `settings ${JSON.stringify(body)} -> ${r.status} ${r.text.slice(0, 200)}`);
    };

    assert.equal(await on(), false, 'starts off');

    await post({ offloadMode: 'auto', teciApiEnabled: true });
    assert.equal(await on(), true, 'Alt+O ON enables the hosted API');

    await post({ offloadMode: 'auto' });
    assert.equal(await on(), true, 'a mode-only change keeps the API state');

    await post({ offloadMode: 'frontier-only', teciApiEnabled: false });
    assert.equal(await on(), false, 'Alt+O OFF disables the hosted API');

    await post({ optInTeciApi: true });
    assert.equal(await on(), true, 'the legacy GUI optInTeciApi field enables it');

    await post({ offloadMode: 'frontier-only', teciApiEnabled: true });
    assert.equal(await on(), false, 'an OFF mode never enables the API');
  } finally {
    await hub.close?.();
  }
});

test('TUI Alt+O toggles TECI and only offers ON/OFF', () => {
  const src = fs.readFileSync(TUI, 'utf8');
  const modes = /const OFFLOAD_MODES = \[([\s\S]*?)\];/.exec(src);
  assert.ok(modes, 'OFFLOAD_MODES is defined');
  const ids = [...modes[1].matchAll(/id:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['on', 'off']);
  assert.match(src, /function toggleTeciApi\(/);
  assert.match(src, /offloadMode:[^\n]*teciApiEnabled/, 'settings payload carries teciApiEnabled');
});
