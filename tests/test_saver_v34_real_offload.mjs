import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  classifyTaskPlacement,
  checkHostedAnswer,
  isSelfContainedSaverTask,
  isStructuredTeciEnvelope,
} from '../server/lib/fx-contract.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const optedIn = { mode: 'ACT', policyMode: 'teci-api', teciApiEnabled: true };
const saver = { ...optedIn, preset: 'saver' };

test('Quota Saver admits genuinely self-contained inline engineering tasks while strictly blocking local-machine, conversation, and high-stakes tasks', () => {
  const selfContained = [
    'Compare semver 2.1.0 vs 2.1.10',
    'Is 198.51.100.5 in 198.51.100.0/24? Answer yes or no.',
    'Subnet info for 203.0.113.0/24',
    'Explain cron 0 */6 * * 1-5',
    'Test regex ^[a-z]+_\\d+$ against: foo_12, Bar_1, baz_99',
    'How many days between 2026-01-15 and 2026-12-02?',
    'Could you please base64 encode: hello world',
    'Repair this malformed JSON:\n{"ok": true,}',
    'Convert this CSV to JSON:\na,b\n1,2\n3,4',
    'Validate JSON {"a": 1} against schema {"type": "object", "required": ["a"]}',
    'Diff these two JSON objects: {"a": 1} vs {"a": 2, "b": 3}',
    'Check Python syntax:\n```python\ndef f(x): return x + 1\n```',
    'List functions and classes in this Python code:\n```python\ndef add(a, b): return a + b\n```',
    'List exports in this JavaScript code:\n```js\nexport function run() {}\n```',
    'Summarize this diff:\n--- a/app.py\n+++ b/app.py\n@@ -1,1 +1,2 @@\n+x = 1',
    'Triage this traceback:\nTraceback (most recent call last):\n  File "app.py", line 4, in main\nValueError: bad',
    'Summarize this test output:\n✔ saver test\n✖ fail test\n# tests 2\n# pass 1\n# fail 1',
  ];

  for (const prompt of selfContained) {
    assert.equal(isSelfContainedSaverTask(prompt), true, `expected self-contained: ${prompt}`);
    const placed = classifyTaskPlacement(prompt, saver);
    assert.equal(placed.eligibleForOffload, true, `expected saver eligible: ${prompt}`);
    assert.equal(placed.failClosed, false, `unexpected failClosed: ${prompt}`);
  }

  // Must NEVER cheat on local files, shell execution, conversation follow-ups, or high-stakes markers!
  const mustStayLocal = [
    'Fix the bug in server/lib/fx-contract.mjs',
    'Read package.json and check the version',
    'Summarize the diff',
    'Can you summarize the diff?',
    'Run pytest and fix failures',
    'Repair the malformed json file on disk',
    'Check Python syntax of the earlier snippet',
    'Deploy this release to production',
    'Validate this OAuth token and API key',
    'Drop table users in prod-db',
    'List exports in server/lib/fx-contract.mjs',
    '<worker-result id="w_123">Compare semver 2.1.0 vs 2.1.10</worker-result>',
    '[Hub notice from Agent5, not the operator] Continue your task.',
  ];
  for (const prompt of mustStayLocal) {
    const placed = classifyTaskPlacement(prompt, saver);
    assert.equal(placed.eligibleForOffload, false, `MUST stay local frontier CLI: ${prompt}`);
  }

  // Touched files ALWAYS force local even for pure math!
  assert.equal(classifyTaskPlacement('Compare semver 2.1.0 vs 2.1.10', { ...saver, touchedFiles: ['package.json'] }).eligibleForOffload, false);
});

test('Structured V3.4.1 TECI envelopes route directly to TECI API and checkHostedAnswer rejects non-envelope prose', () => {
  const envPrompt = JSON.stringify({
    schema: 'teci.localize_context.v1',
    query: 'find preflightContract',
    files: { 'fx.js': 'export function preflightContract() {}', 'ui.css': 'body {}' },
    max_tokens: 512,
  });
  assert.equal(isStructuredTeciEnvelope(envPrompt), 'teci.localize_context.v1');
  assert.equal(classifyTaskPlacement(envPrompt, optedIn).eligibleForOffload, true);
  assert.equal(classifyTaskPlacement(envPrompt, saver).eligibleForOffload, true);
  assert.equal(classifyTaskPlacement(envPrompt, { ...saver, teciApiEnabled: false }).eligibleForOffload, false);

  // Strict client validation of structured envelope response!
  const validReply = JSON.stringify({ ok: true, schema: 'teci.localize_context.v1', selected_files: ['fx.js'] });
  assert.equal(checkHostedAnswer(envPrompt, validReply).output, validReply);
  assert.equal(checkHostedAnswer(envPrompt, 'Here is a schema that describes a file').reason, 'invalid_structured_envelope_output');
  assert.equal(checkHostedAnswer(envPrompt, JSON.stringify({ ok: false, schema: 'teci.localize_context.v1' })).reason, 'invalid_structured_envelope_output');

  // Strict client validation of JSON-returning tasks!
  assert.equal(checkHostedAnswer('Repair this malformed JSON:\n{"ok": true,}', '{"ok": true}').output, '{"ok": true}');
  assert.equal(checkHostedAnswer('Repair this malformed JSON:\n{"ok": true,}', 'not json at all').reason, 'invalid_expected_json');
});

test('TEHarness Quota Saver auto-offloads self-contained workers, updates real metrics, and keeps onboarding strictly conditional on TECI API activation', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-v34-saver-'));
  let mockApi;
  let hub;
  t.after(async () => {
    await hub?.close();
    if (mockApi) await new Promise((r) => mockApi.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let apiCalls = 0;
  mockApi = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ok', backend_mode: 'live_private_teci' }));
        return;
      }
      if (req.url === '/place-worker') {
        apiCalls += 1;
        const body = JSON.parse(raw || '{}');
        const obj = String(body?.contract?.objective || '');
        if (obj.includes('Compare semver 2.1.0 vs 2.1.10')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true, offload: true, fallback: false, fail_closed: false,
            decision: 'offload_teci_api', task_class: 'verify-draft', model: 'teci-1',
            preview_output: '2.1.0 < 2.1.10',
            usage: { prompt_tokens: 28, completion_tokens: 9, total_tokens: 37 },
          }));
          return;
        }
        if (obj.includes('teci.localize_context.v1')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true, offload: true, fallback: false, fail_closed: false,
            decision: 'offload_teci_api', task_class: 'summarize', model: 'teci-1',
            preview_output: JSON.stringify({ ok: true, schema: 'teci.localize_context.v1', selected_files: ['fx.js'] }),
            usage: { prompt_tokens: 180, completion_tokens: 44, total_tokens: 224 },
          }));
          return;
        }
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, escalate_frontier: true, fail_closed: true, decision: 'escalate_frontier' }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => mockApi.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockApi.address().port}`;

  // Start live-cli hub with TECI API ON
  hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir: path.join(tmpDir, 'state'),
    execMode: 'live-cli',
    teciApiEnabled: true,
    apiUrl: mockUrl,
    localLlmUrl: 'http://127.0.0.1:9',
    readResources: healthyResources,
    probeVersionsOnStart: false,
  });
  const { url: baseUrl } = await hub.listen();

  const reqJson = async (p, method = 'GET', body = null) => {
    const r = await fetch(`${baseUrl}${p}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json() };
  };

  // Switch t(x) preset to 'saver' and add a lead
  const tx = await reqJson('/api/tx', 'POST', { preset: 'saver' });
  assert.equal(tx.status, 200);
  assert.equal(tx.json.activationLayer.preset, 'saver');

  const leadRes = await reqJson('/api/leads', 'POST', { name: 'Saver Test Lead', provider: 'codex', workspace: tmpDir });
  assert.equal(leadRes.status, 201);
  const leadId = leadRes.json.lead.id;

  // Dispatch TWO real self-contained workers WITHOUT explicit kind:'teci-api' -> must auto-offload under Quota Saver!
  const w1 = await reqJson(`/api/leads/${leadId}/workers`, 'POST', {
    title: 'SemVer check',
    objective: 'Compare semver 2.1.0 vs 2.1.10',
    mode: 'READ',
    folder: tmpDir,
  });
  assert.equal(w1.status, 201);
  const w1Id = w1.json.worker.id;

  const w2 = await reqJson(`/api/leads/${leadId}/workers`, 'POST', {
    title: 'Localize context',
    objective: JSON.stringify({
      schema: 'teci.localize_context.v1',
      query: 'find preflightContract',
      files: { 'fx.js': 'export function preflightContract() {}', 'ui.css': 'body {}' },
    }),
    mode: 'READ',
    folder: tmpDir,
  });
  assert.equal(w2.status, 201);
  const w2Id = w2.json.worker.id;

  // Wait for both workers to settle
  let st;
  let r1;
  let r2;
  for (let i = 0; i < 40; i += 1) {
    st = (await reqJson('/api/state')).json;
    const lead = st.leads.find((l) => l.id === leadId);
    r1 = (lead.workers || []).find((w) => w.id === w1Id);
    r2 = (lead.workers || []).find((w) => w.id === w2Id);
    if (r1?.status === 'done' && r2?.status === 'done') break;
    await delay(50);
  }
  assert.equal(r1?.status, 'done');
  assert.equal(r1?.placement, 'teci-api');
  assert.equal(r1?.output, '2.1.0 < 2.1.10');
  assert.equal(r2?.status, 'done');
  assert.equal(r2?.placement, 'teci-api');
  assert.match(r2?.output || '', /teci\.localize_context\.v1/);

  // Verify real metrics updated accurately (not 0!)
  const m = st.offloadPolicy.metrics;
  assert.equal(apiCalls, 2);
  assert.equal(m.offloadedContracts, 2);
  assert.equal(m.liveTeciHits, 2);
  assert.equal(m.teciTokensIn + m.teciTokensOut, 261);
  assert.equal(st.savings.apiTokensIn + st.savings.apiTokensOut, 261);
});

test('TECI API workflow onboarding is strictly conditional (zero bytes when TECI API is inactive)', async () => {
  const srvSrc = fs.readFileSync(new URL('../server/teharness-server.mjs', import.meta.url), 'utf8');
  assert.match(srvSrc, /teloginsStore\.isTeciApiEnabled\(\) && !\['local-only', 'frontier-only', 'teci-local'(?:, 'local-gpu')?\]\.includes/);
  assert.match(srvSrc, /teci\.localize_context\.v1/);
  assert.match(srvSrc, /teci\.rerank_candidates\.v1/);
  assert.match(srvSrc, /\? [`']\\n\\nTECI API Offload[\s\S]+?: [`']{2}\)/);
});
