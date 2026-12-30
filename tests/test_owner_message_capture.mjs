import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildOwnerCaptureRequest,
  classifyOwnerCaptureEligibility,
  dispatchOwnerCapture,
  isControlSlashCommand,
  isEphemeralTestTargetingHostStore,
} from '../server/lib/owner-message-capture.mjs';
import { ensureIsolatedWorkspaceKnowledge } from '../server/lib/workspace-knowledge.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

test('classifyOwnerCaptureEligibility accepts authentic operator ACT messages and rejects spoofed/non-operator inputs', () => {
  const ok = classifyOwnerCaptureEligibility({
    text: 'Ship the release once verified',
    authenticatedOperator: true,
    isWorker: false,
    mode: 'ACT',
    knowledgeMode: 'host',
  });
  assert.equal(ok.eligible, true);
  assert.equal(ok.origin, 'owner');

  const rejected = [
    { text: 'hi', authenticatedOperator: false, knowledgeMode: 'host' },
    { text: 'hi', authenticatedOperator: true, isWorker: true, knowledgeMode: 'host' },
    { text: 'hi', authenticatedOperator: true, synthetic: true, knowledgeMode: 'host' },
    { text: 'hi', authenticatedOperator: true, twinRun: { round: 1 }, knowledgeMode: 'host' },
    { text: 'hi', authenticatedOperator: true, signInWorkflowPrompt: true, knowledgeMode: 'host' },
    { text: '/loop status', authenticatedOperator: true, isSlashControl: true, knowledgeMode: 'host' },
    { text: 'inspect only', authenticatedOperator: true, mode: 'READ', knowledgeMode: 'host' },
    { text: '   ', authenticatedOperator: true, knowledgeMode: 'host' },
  ];
  for (const c of rejected) {
    assert.equal(classifyOwnerCaptureEligibility(c).eligible, false, JSON.stringify(c));
  }
});

test('buildOwnerCaptureRequest produces deterministic idempotent receipts and safe session ids', () => {
  const a = buildOwnerCaptureRequest({ leadId: 'lead-abc123', requestId: 'req_1', text: 'exact words', at: '2026-12-05T18:00:00Z' });
  const b = buildOwnerCaptureRequest({ leadId: 'lead-abc123', requestId: 'req_1', text: 'exact words', at: '2026-12-05T18:00:00Z' });
  assert.equal(a.receipt, b.receipt);
  assert.match(a.receipt, /^th_[0-9a-f]{16}$/);
  assert.equal(a.session, 'teharness-lead-abc123');
  assert.equal(a.origin, 'owner');
});

test('dispatchOwnerCapture writes verbatim origin=owner record into vendored Knowledge 1.9.2 repo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-owner-capture-'));
  try {
    const cfg = ensureIsolatedWorkspaceKnowledge(path.join(dir, 'kb'), { workspaceName: 'Capture Test' });
    const req = buildOwnerCaptureRequest({
      leadId: 'lead-e2e',
      requestId: 'req_e2e_1',
      text: 'Always verify real end-to-end behavior before shipping.',
      at: '2026-12-05T18:50:00Z',
    });
    const res = await dispatchOwnerCapture({ configPath: cfg, request: req });
    assert.equal(res.ok, true, JSON.stringify(res));
    const idxPath = path.join(dir, 'kb', 'repo', '.git', 'knowledge-memory', 'owner-capture-spool', 'owner-messages.jsonl');
    assert.ok(fs.existsSync(idxPath), 'owner-messages.jsonl must be created');
    const lines = fs.readFileSync(idxPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].origin, 'owner');
    assert.equal(lines[0].session, 'teharness-lead-e2e');
    assert.ok(typeof lines[0].textSha256 === 'string' && lines[0].textSha256.length === 64);
    const spoolFile = path.join(dir, 'kb', 'repo', '.git', 'knowledge-memory', 'owner-capture-spool', 'pending', lines[0].name);
    assert.ok(fs.existsSync(spoolFile), 'spool record must exist in pending/');
    const rec = JSON.parse(fs.readFileSync(spoolFile, 'utf8'));
    assert.equal(rec.provenanceClass, 'owner-ingress');
    assert.equal(rec.text, 'Always verify real end-to-end behavior before shipping.');
    const dup = await dispatchOwnerCapture({ configPath: cfg, request: req });
    assert.equal(dup.ok, true);
    const linesAfter = fs.readFileSync(idxPath, 'utf8').trim().split('\n');
    assert.equal(linesAfter.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/leads/:id/message captures authentic ACT messages into workspace Knowledge and blocks synthetic/READ/slash', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-owner-capture-hub-'));
  const captured = [];
  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    defaultWorkspace: dir,
    execMode: 'preview',
    onOwnerMessageCapture: (payload) => { captured.push(payload); return { ok: true }; },
  });
  const { url } = await harness.listen();
  try {
    const createRes = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Capture Lead', provider: 'codex', mode: 'ACT', workspace: dir }),
    });
    assert.equal(createRes.status, 201);
    const { lead } = await createRes.json();

    const okRes = await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Keep all public boundaries strict.', mode: 'ACT' }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].request.origin, 'owner');
    assert.equal(captured[0].request.text, 'Keep all public boundaries strict.');

    await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Synthetic follow-up', mode: 'ACT', synthetic: true }),
    });
    assert.equal(captured.length, 1);

    await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Read-only check', mode: 'READ' }),
    });
    assert.equal(captured.length, 1);
  } finally {
    await harness.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ephemeral /tmp test hubs are blocked from writing to non-temp host Knowledge spools and thrun_/thop_ tokens are rejected', async () => {
  // 1. Internal token leakage guard (both classifier and dispatcher)
  const tokClass = classifyOwnerCaptureEligibility({
    text: 'Fixture queued work thrun_9HB5eAbCdEf12345',
    authenticatedOperator: true,
    mode: 'ACT',
    knowledgeMode: 'host',
  });
  assert.equal(tokClass.eligible, false);
  assert.equal(tokClass.reason, 'internal_token_forbidden');

  const opTokClass = classifyOwnerCaptureEligibility({
    text: 'Please test thop_ABCDEF1234567890 token',
    authenticatedOperator: true,
    mode: 'ACT',
    knowledgeMode: 'host',
  });
  assert.equal(opTokClass.eligible, false);
  assert.equal(opTokClass.reason, 'internal_token_forbidden');

  // 2. Ephemeral stateDir in tmpdir targeting a non-tmp host config MUST be blocked
  // Use an explicit non-tmp synthetic host root so cleanroom runs with HOME inside os.tmpdir() still test non-tmp host paths.
  const nonTmpHostRoot = process.platform === 'win32' ? 'C:\\ProgramData\\teharness-host' : '/srv/teharness-host';
  const fakeTmpState = path.join(os.tmpdir(), 'teharness-ephemeral-test-123');
  const fakeHostConfig = path.join(nonTmpHostRoot, '.local', 'share', 'knowledge-mcp', 'server.json');
  assert.equal(isEphemeralTestTargetingHostStore({ stateDir: fakeTmpState, configPath: fakeHostConfig, env: {} }), true);

  // 3. Ephemeral stateDir in tmpdir targeting an isolated tmp config IS allowed
  const fakeTmpConfig = path.join(os.tmpdir(), 'teharness-isolated-kb-123', 'server.json');
  assert.equal(isEphemeralTestTargetingHostStore({ stateDir: fakeTmpState, configPath: fakeTmpConfig, env: {} }), false);

  // 4. Production non-tmp stateDir targeting host config (outside node --test) IS allowed
  const fakeProdState = path.join(nonTmpHostRoot, '.local', 'state', 'teharness-prod');
  assert.equal(isEphemeralTestTargetingHostStore({ stateDir: fakeProdState, configPath: fakeHostConfig, env: {} }), false);

  // 5. Running under NODE_TEST_CONTEXT targeting a non-tmp host config MUST be blocked even with non-tmp stateDir
  assert.equal(isEphemeralTestTargetingHostStore({ stateDir: fakeProdState, configPath: fakeHostConfig, env: { NODE_TEST_CONTEXT: 'child' } }), true);

  // 6. Non-existent stateDir beneath a symlinked tmpdir (e.g. macOS /var/folders -> /private/var/folders) MUST still match tmpdir
  if (process.platform !== 'win32') {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'th-capture-sym-'));
    try {
      const realSub = path.join(base, 'real');
      const linkSub = path.join(base, 'link');
      fs.mkdirSync(realSub, { recursive: true });
      fs.symlinkSync(realSub, linkSub);
      const nonExistentThroughLink = path.join(linkSub, 'ephemeral-state-does-not-exist');
      assert.equal(isEphemeralTestTargetingHostStore({ stateDir: nonExistentThroughLink, configPath: fakeHostConfig, env: {} }), true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
});

test('isControlSlashCommand preserves /goal and /swarm operator directives while filtering control commands', () => {
  assert.equal(isControlSlashCommand('plain operator message'), false);
  assert.equal(isControlSlashCommand('/goal Deploy the verified release'), false);
  assert.equal(isControlSlashCommand('/swarm /goal Fix Knowledge wiring end to end'), false);
  assert.equal(isControlSlashCommand('/loop status'), true);
  assert.equal(isControlSlashCommand('/status'), true);
  assert.equal(isControlSlashCommand('/compact'), true);
  assert.equal(isControlSlashCommand('/goal'), true);
  assert.equal(isControlSlashCommand('/goal status'), true);
  assert.equal(isControlSlashCommand('/goal stop'), true);
  assert.equal(isControlSlashCommand('/sign-in example.com'), true);

  const synced = classifyOwnerCaptureEligibility({
    text: '/swarm /goal Keep synced workspace working',
    authenticatedOperator: true,
    mode: 'ACT',
    isSlashControl: isControlSlashCommand('/swarm /goal Keep synced workspace working'),
    knowledgeMode: 'synced',
  });
  assert.equal(synced.eligible, true);
  assert.equal(synced.origin, 'owner');
});

test('POST /api/leads/:id/message captures /goal directives, blocks agent/automation origin and worker token header', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-owner-capture-d58-'));
  const captured = [];
  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    defaultWorkspace: dir,
    execMode: 'preview',
    onOwnerMessageCapture: (payload) => { captured.push(payload); return { ok: true }; },
  });
  const { url } = await harness.listen();
  try {
    const createRes = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'D58 Capture Lead', provider: 'codex', mode: 'ACT', workspace: dir }),
    });
    assert.equal(createRes.status, 201);
    const { lead } = await createRes.json();

    // Real /swarm /goal operator prompt IS captured verbatim
    const goalRes = await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '/swarm /goal Complete all verification gates', mode: 'ACT' }),
    });
    assert.equal(goalRes.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].request.text, '/swarm /goal Complete all verification gates');

    // Pure /goal <prompt> operator directive IS also captured verbatim
    const pureGoalRes = await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '/goal Deploy the verified knowledge release', mode: 'ACT' }),
    });
    assert.ok(pureGoalRes.status === 200 || pureGoalRes.status === 202, `expected 200/202, got ${pureGoalRes.status}`);
    assert.equal(captured.length, 2);
    assert.equal(captured[1].request.text, '/goal Deploy the verified knowledge release');

    // Control slash /loop status is NOT captured
    await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '/loop status', mode: 'ACT' }),
    });
    assert.equal(captured.length, 2);

    // Agent/automation origin and worker run-token headers are NEVER labeled origin="owner"
    await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Automated follow-up', mode: 'ACT', origin: 'automation' }),
    });
    await fetch(`${url}/api/leads/${lead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-teharness-run-token': 'wr_fake_worker_token' },
      body: JSON.stringify({ text: 'Worker spoofed prompt', mode: 'ACT' }),
    });
    assert.equal(captured.length, 2);
  } finally {
    await harness.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
