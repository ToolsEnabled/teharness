import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { classifyTaskPlacement, confirmOffloadResult } from '../server/lib/fx-contract.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

// TECI is a hosted API. A turn that did not use it ran on the selected vendor CLI, so no route label may
// describe it as "local" or "offline".
const MISLEADING = /\blocal\b|\boffline\b/i;

test('turns that skip TECI are labelled Direct CLI, never Local Only (Offline)', () => {
  const prompt = 'Explain what this function does in two sentences.';
  const cases = [
    { policyMode: 'auto', teciApiEnabled: false, label: 'Direct CLI' },
    { policyMode: 'local-only', teciApiEnabled: false, label: 'Direct CLI' },
    { policyMode: 'frontier-only', teciApiEnabled: true, label: 'Direct CLI (TECI off in Settings)' },
    { policyMode: 'local-only', teciApiEnabled: true, label: 'Direct CLI (TECI off in Settings)' },
  ];
  for (const c of cases) {
    for (const mode of ['READ', 'ACT']) {
      const r = classifyTaskPlacement(prompt, { mode, policyMode: c.policyMode, teciApiEnabled: c.teciApiEnabled });
      assert.equal(r.routeLabel, c.label, JSON.stringify({ ...c, mode }));
      assert.doesNotMatch(r.routeLabel, MISLEADING);
    }
  }
  const envelope = JSON.stringify({ schema: 'teci.verify_output.v1', output: '{"a":1}', expected: 'json' });
  const env = classifyTaskPlacement(envelope, { mode: 'READ', policyMode: 'auto', teciApiEnabled: false });
  assert.doesNotMatch(env.routeLabel, MISLEADING);
});

test('an unconfirmed TECI offload reports the Direct CLI route', () => {
  const routing = classifyTaskPlacement('Is 29 prime? Return JSON.', { mode: 'READ', policyMode: 'auto', teciApiEnabled: true });
  const failed = confirmOffloadResult(routing, { remoteCalled: true, ok: false, httpStatus: 503 });
  assert.equal(failed.offloaded, false);
  assert.equal(failed.routeLabel, routing.failClosed ? routing.routeLabel : 'Direct CLI (TECI API 503)');
  const notCalled = confirmOffloadResult({ eligibleForOffload: false }, null);
  assert.equal(notCalled.routeLabel, 'Direct CLI');
});

test('a TECI lead with the hosted API turned off never calls a TECI engine on this computer', { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-teci-off-'));
  afterLifo(t, () => rmDirResilient(dir));
  const localHits = [];
  const local = http.createServer((req, res) => {
    localHits.push(`${req.method} ${req.url}`);
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"from the local GPU port"}}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  afterLifo(t, () => local.close());
  const localUrl = `http://127.0.0.1:${local.address().port}`;

  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, stateDir: dir, execMode: 'live-cli',
    readResources: healthyResources, apiUrl: 'http://127.0.0.1:9', teciApiEnabled: false,
    localLlmUrl: localUrl, probeVersionsOnStart: false,
  });
  const { url } = await hub.listen();
  afterLifo(t, () => hub.close());
  const call = async (pathname, method = 'GET', body) => {
    const res = await fetch(url + pathname, {
      method, headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const spawned = await call('/api/leads', 'POST', { name: 'TECI Lead', provider: 'teci', mode: 'READ' });
  assert.equal(spawned.status, 201);
  const leadId = spawned.json.lead.id;
  const sent = await call(`/api/leads/${leadId}/message`, 'POST', { text: 'Say hello.', mode: 'READ' });
  assert.ok(sent.status < 300, `message refused: ${sent.status}`);

  let last;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const lead = (await call(`/api/leads/${leadId}`)).json?.lead;
    last = lead?.messages?.at(-1);
    if (last?.role === 'assistant' && !last.streaming) break;
    await new Promise(r => setTimeout(r, 60));
  }
  assert.equal(last?.role, 'assistant');
  assert.equal(last.streaming, false);
  assert.match(last.text, /hosted TECI API, which is turned off in Settings/);
  assert.equal(last.routeBadge, 'Hosted TECI API · Off');
  assert.doesNotMatch(last.text, /local GPU port/);
  assert.deepEqual(localHits.filter(h => !h.endsWith(' /health')), []);
});
