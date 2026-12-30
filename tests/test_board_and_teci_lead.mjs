import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { collectUnreadBoardPosts, markBoardPostsSeen } from '../server/lib/shared-board-context.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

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

async function waitForAssistantCount(baseUrl, leadId, expectedTurns, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastLead = null;
  while (Date.now() < deadline) {
    const r = await jsonReq(baseUrl, `/api/leads/${leadId}`);
    lastLead = r.json?.lead || null;
    const userCount = (lastLead?.messages || []).filter((m) => m.role === 'user').length;
    const replies = (lastLead?.messages || []).filter(
      (m) => m.role === 'assistant' && !m.streaming && !/^Spawned \*\*/.test(m.text || ''),
    );
    if (userCount >= expectedTurns && replies.length >= expectedTurns && !lastLead?.inflight && lastLead?.status !== 'running') {
      return { lead: lastLead, assistant: replies[replies.length - 1] };
    }
    await delay(30);
  }
  assert.fail(`Timed out waiting for ${expectedTurns} completed assistant turns on ${leadId}: ${JSON.stringify(lastLead?.messages?.slice(-4))}`);
}

function makeClaudeStub(capturedPrompts) {
  return (bin) => {
    const provider = path.basename(bin).replace(/\.(exe|cmd)$/i, '');
    assert.equal(provider, 'claude', `unexpected CLI spawned: ${bin}`);
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => {
      if (proc.exitCode !== null) return;
      proc.exitCode = 0;
      queueMicrotask(() => {
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
    };
    const send = (msg) => proc.stdout.write(`${JSON.stringify(msg)}\n`);
    const sid = `sess-${capturedPrompts.length + 1}`;
    proc.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        const promptText = msg?.message?.content?.[0]?.text || '';
        capturedPrompts.push(promptText);
        send({ type: 'system', subtype: 'init', session_id: sid });
        send({
          type: 'result',
          is_error: false,
          result: `Claude stub reply #${capturedPrompts.length}`,
          usage: { input_tokens: 12, output_tokens: 6 },
        });
      }
    });
    return proc;
  };
}

function startMockTeciServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch {}
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === '/api/v1/teci/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'healthy', mode: 'hosted-preview' }));
      return;
    }
    const out = await handler({ method: req.method, url: req.url, body, index: requests.length });
    res.writeHead(out.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.json));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/api/v1/teci`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('shared-board-context is silent when empty or noise-only, filters self, scrubs secrets, and tracks cursor across same-ms bursts', () => {
  const lead = { id: 'lead-a', name: 'Lead A' };
  assert.deepEqual(collectUnreadBoardPosts(lead, []), {
    entries: [], text: null, newestId: null, newestAt: null, count: 0,
  });

  const noiseOnly = [
    { id: 'b-act-1', at: '2026-12-05T05:00:02.000Z', author: 'harness', generatedBy: 'harness', tag: 'SYNC', text: 'Routine poll' },
    { id: 'b-doc-1', at: '2026-12-05T05:00:01.000Z', author: 'doctor', generatedBy: 'doctor', tag: 'CHECK', text: 'Doctor ok' },
    { id: 'b-101', at: '2026-12-05T05:00:00.000Z', author: 'demo', tag: 'NOTE', text: 'Preview demo seed' },
  ];
  assert.equal(collectUnreadBoardPosts(lead, noiseOnly).count, 0);
  assert.equal(collectUnreadBoardPosts(lead, noiseOnly).text, null);

  const syntheticSecret = ['sk', 'proj', 'ABCDEF1234567890ABCDEF1234567890'].join('-');
  const board = [
    { id: 'b-3', at: '2026-12-05T05:01:02.000Z', author: 'lead-b', tag: 'HANDOFF', text: `Use key ${syntheticSecret} carefully` },
    { id: 'b-self-id', at: '2026-12-05T05:01:01.500Z', author: 'lead-a', tag: 'NOTE', text: 'My own post by id' },
    { id: 'b-self-name', at: '2026-12-05T05:01:01.200Z', author: 'Lead A', tag: 'NOTE', text: 'My own post by name' },
    { id: 'b-2', at: '2026-12-05T05:01:01.000Z', author: 'operator', tag: 'DECISION', text: 'Pin Node 20 compatibility.' },
    ...noiseOnly,
  ];
  const first = collectUnreadBoardPosts(lead, board);
  assert.equal(first.count, 2);
  assert.equal(first.newestId, 'b-3');
  assert.match(first.text, /^\[Unread Shared Board updates \(2 new\)\]/);
  assert.ok(first.text.indexOf('Pin Node 20 compatibility.') < first.text.indexOf('lead-b (HANDOFF)'), 'chronological oldest-first order');
  assert.doesNotMatch(first.text, /ABCDEF1234567890/, 'secrets scrubbed before injection');
  assert.doesNotMatch(first.text, /My own post/, 'self-authored entries excluded');
  assert.doesNotMatch(first.text, /Routine poll|Doctor ok|Preview demo seed/, 'automated and demo entries excluded');

  markBoardPostsSeen(lead, first);
  assert.equal(collectUnreadBoardPosts(lead, board).count, 0);
  assert.equal(collectUnreadBoardPosts(lead, board).text, null);

  // Same-millisecond burst after cursor: must still deliver because b-3 anchors the cursor.
  const burstBoard = [
    { id: 'b-4', at: '2026-12-05T05:01:02.000Z', author: 'lead-b', tag: 'UPDATE', text: 'Same-ms follow-up note.' },
    ...board,
  ];
  const second = collectUnreadBoardPosts(lead, burstBoard);
  assert.equal(second.count, 1);
  assert.equal(second.newestId, 'b-4');
  assert.match(second.text, /Same-ms follow-up note\./);
});

test('Shared Board unread posts auto-inject once per lead and stay 0-token when quiet', { timeout: 20000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-board-e2e-'));
  const prompts = [];
  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    readResources: healthyResources,
    apiUrl: 'http://127.0.0.1:1/api/v1/teci',
    teciApiEnabled: false,
    localLlmUrl: 'http://127.0.0.1:1',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude' }),
    spawnImpl: makeClaudeStub(prompts),
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const claudeProfile = path.join(dir, 'claude-profile');
  fs.mkdirSync(claudeProfile, { recursive: true });
  assert.equal((await jsonReq(url, '/api/telogins', 'POST', { action: 'update', id: 'acc-claude-local', enabled: true, profileDir: claudeProfile })).status, 200);
  const leadARes = await jsonReq(url, '/api/leads', 'POST', { name: 'Alpha Lead', provider: 'claude', mode: 'ACT', workspace: dir });
  assert.equal(leadARes.status, 201);
  const leadAId = leadARes.json.lead.id;

  const leadBRes = await jsonReq(url, '/api/leads', 'POST', { name: 'Beta Lead', provider: 'claude', mode: 'ACT', workspace: dir });
  assert.equal(leadBRes.status, 201);
  const leadBId = leadBRes.json.lead.id;

  // Turn 1 on Lead A: board has no authored posts -> 0 extra board tokens.
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadAId}/message`, 'POST', { text: 'Inspect module tree.', mode: 'ACT' })).status));
  await waitForAssistantCount(url, leadAId, 1);
  assert.ok(prompts[0].startsWith('Inspect module tree.'));
  assert.doesNotMatch(prompts[0], /Unread Shared Board updates|End of Shared Board updates/);

  // Operator posts to Shared Board -> Lead A receives it once on Turn 2 while userMsg stays clean.
  assert.ok([200, 201].includes((await jsonReq(url, '/api/board', 'POST', { author: 'operator', tag: 'DECISION', text: 'Keep SQLite WAL mode enabled.' })).status));
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadAId}/message`, 'POST', { text: 'Continue refactor.', mode: 'ACT' })).status));
  const turn2 = await waitForAssistantCount(url, leadAId, 2);
  assert.match(prompts[1], /\[Unread Shared Board updates \(1 new\)\]/);
  assert.match(prompts[1], /Keep SQLite WAL mode enabled\./);
  assert.match(prompts[1], /Current operator message:\nContinue refactor\./);
  const userMsgsA = turn2.lead.messages.filter((m) => m.role === 'user');
  assert.equal(userMsgsA.at(-1)?.text, 'Continue refactor.', 'chat history keeps clean operator message');

  // Turn 3 on Lead A: no new board posts -> completely silent again (0 tokens).
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadAId}/message`, 'POST', { text: 'Verify status.', mode: 'ACT' })).status));
  await waitForAssistantCount(url, leadAId, 3);
  assert.ok(prompts[2].startsWith('Verify status.'));
  assert.doesNotMatch(prompts[2], /Unread Shared Board updates|End of Shared Board updates/);

  // Lead A posts to Shared Board -> Lead A skips its own post on Turn 4; Lead B sees both posts on Turn 1.
  assert.ok([200, 201].includes((await jsonReq(url, '/api/board', 'POST', { author: leadAId, tag: 'NOTE', text: 'Schema migration verified by Alpha.' })).status));
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadAId}/message`, 'POST', { text: 'Wrap up checks.', mode: 'ACT' })).status));
  await waitForAssistantCount(url, leadAId, 4);
  assert.ok(prompts[3].startsWith('Wrap up checks.'));
  assert.doesNotMatch(prompts[3], /Unread Shared Board updates|End of Shared Board updates/);

  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadBId}/message`, 'POST', { text: 'Start integration pass.', mode: 'ACT' })).status));
  await waitForAssistantCount(url, leadBId, 1);
  assert.match(prompts[4], /\[Unread Shared Board updates \(2 new\)\]/);
  assert.ok(
    prompts[4].indexOf('Keep SQLite WAL mode enabled.') < prompts[4].indexOf('Schema migration verified by Alpha.'),
    'sibling lead sees unread posts in chronological order',
  );
});

test('explicit TECI lead answers consecutive Ask turns, honors chosen effort, refuses Work/OFF, and formats 401 key-required clearly', { timeout: 20000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-teci-lead-e2e-'));
  let force401 = false;
  const mockApi = await startMockTeciServer(({ url, body, index }) => {
    if (url === '/api/v1/teci/complete') {
      if (force401) {
        return {
          status: 401,
          json: {
            ok: false,
            error: { code: 'api_key_required', message: 'API key required for hosted TECI access.' },
          },
        };
      }
      return {
        status: 200,
        json: {
          ok: true,
          model: 'teci-preview',
          output: `TECI reply #${index} (effort=${body?.effort})`,
          usage: { prompt_tokens: 18, completion_tokens: 9, total_tokens: 27 },
        },
      };
    }
    return { status: 404, json: { ok: false } };
  });

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    readResources: healthyResources,
    apiUrl: mockApi.url,
    teciApiEnabled: true,
    localLlmUrl: 'http://127.0.0.1:1',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: false }),
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close?.();
    await mockApi.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const spawned = await jsonReq(url, '/api/leads', 'POST', {
    name: 'Direct TECI',
    provider: 'teci',
    mode: 'READ',
    effort: 'medium',
  });
  assert.equal(spawned.status, 201);
  const leadId = spawned.json.lead.id;

  // Turn 1: default medium effort.
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'First Ask question.', mode: 'READ' })).status));
  const r1 = await waitForAssistantCount(url, leadId, 1);
  assert.match(r1.assistant.text, /effort=medium/);

  // Turn 2: switch lead-level effort via PATCH -> consecutive Ask turn MUST succeed and inherit lead effort='high'.
  assert.equal((await jsonReq(url, `/api/leads/${leadId}`, 'PATCH', { effort: 'high' })).status, 200);
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Second Ask question.', mode: 'READ' })).status));
  const r2 = await waitForAssistantCount(url, leadId, 2);
  assert.match(r2.assistant.text, /effort=high/);
  assert.doesNotMatch(r2.assistant.text, /previous reply used TECI/i);

  // Turn 3: third consecutive Ask turn with low effort.
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Third Ask question.', mode: 'READ', effort: 'low' })).status));
  const r3 = await waitForAssistantCount(url, leadId, 3);
  assert.match(r3.assistant.text, /effort=low/);

  const completeCallsBeforeAct = mockApi.requests.filter((r) => r.url === '/api/v1/teci/complete');
  assert.deepEqual(completeCallsBeforeAct.map((r) => r.body?.effort), ['medium', 'high', 'low']);

  // Turn 4: Work (ACT) mode is now allowed on an explicit TECI 1 lead and forwards mode='ACT'.
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Edit files now.', mode: 'ACT' })).status));
  const r4 = await waitForAssistantCount(url, leadId, 4);
  assert.match(r4.assistant.text, /TECI reply #\d+ \(effort=high\)/);
  const callsAfterAct = mockApi.requests.filter((r) => r.url === '/api/v1/teci/complete');
  assert.equal(callsAfterAct.length, 4);
  assert.equal(callsAfterAct[3].body?.mode, 'ACT');

  // Turn 5: HTTP 401 api_key_required -> actionable signup URL and Key Required badge.
  force401 = true;
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Fourth Ask with missing key.', mode: 'READ' })).status));
  const r5 = await waitForAssistantCount(url, leadId, 5);
  assert.match(r5.assistant.text, /TECI API Key Required/);
  assert.match(r5.assistant.text, /https:\/\/toolsenabled\.ai\/account\/#teci-api/);
  assert.match(r5.assistant.text, /Alt\+A/);
  assert.match(r5.assistant.text, /Zero savings counted/i);
  assert.equal(r5.assistant.routeBadge, 'Hosted TECI API · Key Required');
  assert.equal(mockApi.requests.filter((r) => r.url === '/api/v1/teci/complete').length, 5);

  // Turn 6: TECI API turned OFF -> refused locally with 0 extra HTTP calls.
  force401 = false;
  assert.equal((await jsonReq(url, '/api/settings', 'POST', { offloadMode: 'frontier-only', teciApiEnabled: false })).status, 200);
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Fifth Ask while off.', mode: 'READ' })).status));
  const r6 = await waitForAssistantCount(url, leadId, 6);
  assert.equal(r6.assistant.routeBadge, 'Hosted TECI API · Off');
  assert.equal(mockApi.requests.filter((r) => r.url === '/api/v1/teci/complete').length, 5);
});

test('frontier lead automatic TECI chat offload still enforces never-two-in-a-row alternation', { timeout: 20000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-frontier-alt-e2e-'));
  const claudePrompts = [];
  const mockApi = await startMockTeciServer(({ url }) => {
    if (url === '/api/v1/teci/place-worker') {
      return {
        status: 200,
        json: {
          ok: true,
          offload: true,
          fallback: false,
          fail_closed: false,
          decision: 'offload_teci_api',
          task_class: 'verify-draft',
          model: 'teci-1',
          preview_output: '2.1.0 < 2.1.10',
          usage: { prompt_tokens: 28, completion_tokens: 9, total_tokens: 37 },
        },
      };
    }
    return { status: 404, json: { ok: false } };
  });

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    readResources: healthyResources,
    apiUrl: mockApi.url,
    teciApiEnabled: true,
    localLlmUrl: 'http://127.0.0.1:1',
    probeVersionsOnStart: false,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude' }),
    spawnImpl: makeClaudeStub(claudePrompts),
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close?.();
    await mockApi.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const claudeProfile = path.join(dir, 'claude-profile');
  fs.mkdirSync(claudeProfile, { recursive: true });
  assert.equal((await jsonReq(url, '/api/telogins', 'POST', { action: 'update', id: 'acc-claude-local', enabled: true, profileDir: claudeProfile })).status, 200);
  const spawned = await jsonReq(url, '/api/leads', 'POST', { name: 'Frontier Ask', provider: 'claude', mode: 'READ', workspace: dir });
  assert.equal(spawned.status, 201);
  const leadId = spawned.json.lead.id;

  // Turn 1: eligible self-contained READ prompt offloads to TECI via /place-worker.
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Compare semver 2.1.0 vs 2.1.10', mode: 'READ' })).status));
  const t1 = await waitForAssistantCount(url, leadId, 1);
  assert.equal(t1.assistant.answerSource, 'teci');
  assert.equal(claudePrompts.length, 0);

  // Turn 2: immediately following READ turn MUST NOT use TECI again — runs on Claude CLI.
  assert.ok([200, 202].includes((await jsonReq(url, `/api/leads/${leadId}/message`, 'POST', { text: 'Compare semver 3.0.1 vs 3.0.2', mode: 'READ' })).status));
  const t2 = await waitForAssistantCount(url, leadId, 2);
  assert.equal(t2.assistant.answerSource, 'provider');
  assert.equal(claudePrompts.length, 1);
  assert.equal(mockApi.requests.filter((r) => r.url === '/api/v1/teci/place-worker').length, 1);
});
