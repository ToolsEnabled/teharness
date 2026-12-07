import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createFixtureChild } from './fixture-cli-child.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { detectGrokLimit } from '../server/lib/subscription-limits.mjs';
import { createCliDriver } from '../server/lib/engine-drivers.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';

function makeFakeAcpAgent() {
  const proc = createFixtureChild();
  const sent = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      sent.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  return {
    proc,
    sent,
    say: (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`),
  };
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
};

test('Wave 4 unit: detectGrokLimit classifies Grok ACP Rate limited & free-usage-exhausted while preserving negative guards', () => {
  const rateLimited = detectGrokLimit({ jsonrpc: '2.0', id: 3, error: { code: -32603, message: 'Rate limited' } });
  assert.ok(rateLimited);
  assert.equal(rateLimited.vendor, 'grok');
  assert.equal(rateLimited.rateLimitType, 'rate_limit');
  assert.equal(rateLimited.reason, 'Rate limited');

  const withReset = detectGrokLimit({ jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'Rate limited. Try again in 20m' } });
  assert.ok(withReset);
  assert.equal(withReset.resetsAtText, 'in 20m');

  const freeTier = detectGrokLimit({
    jsonrpc: '2.0',
    id: 3,
    error: {
      code: -32000,
      message: "API error (status 429 Too Many Requests): subscription:free-usage-exhausted: You've used all the included free usage for model grok-4.7 for now.",
    },
  });
  assert.ok(freeTier);
  assert.equal(freeTier.vendor, 'grok');

  const dataBacked = detectGrokLimit({
    jsonrpc: '2.0',
    id: 3,
    error: { code: -32000, message: 'Request failed', data: { error_type: 'rate_limited' } },
  });
  assert.ok(dataBacked);

  // Preserve strict negative guards (bare HTTP 429 text, negated, model-specific, normal non-limit errors)
  for (const message of [
    'HTTP 429 rate limit',
    'You have not reached your weekly limit',
    'Model-specific usage limit reached',
    'Invalid params',
    'Syntax error on line 429',
  ]) {
    assert.equal(detectGrokLimit({ jsonrpc: '2.0', id: 3, error: { code: 429, message } }), null, message);
  }
});

test('Wave 4 driver: Grok ACP prompt Rate limited emits subscription_limit_reached while non-limit error stays generic error', async () => {
  // 1. Prompt response with "Rate limited" -> subscription_limit_reached (NOT stopReason: "error")
  const limitAgent = makeFakeAcpAgent();
  const limitDriver = createCliDriver('grok', { cwd: process.cwd(), spawnImpl: () => limitAgent.proc });
  const limitEvents = [];
  limitDriver.onEvent((e) => limitEvents.push(e));
  await limitDriver.startThread({});
  await limitDriver.sendTurn('Check workspace status');
  await settle();
  limitAgent.say({ jsonrpc: '2.0', id: limitAgent.sent[0].id, result: { protocolVersion: 1 } });
  await settle();
  limitAgent.say({ jsonrpc: '2.0', id: limitAgent.sent[1].id, result: { sessionId: 'grok-sess-limit' } });
  await settle();
  assert.equal(limitAgent.sent[2].method, 'session/prompt');

  limitAgent.say({ jsonrpc: '2.0', id: limitAgent.sent[2].id, error: { code: -32603, message: 'Rate limited' } });
  await settle();

  const limitEnd = limitEvents.find((e) => e.type === 'turn_completed');
  assert.ok(limitEnd, 'turn_completed emitted on Rate limited');
  assert.equal(limitEnd.status, 'failed');
  assert.equal(limitEnd.stopReason, 'subscription_limit_reached');
  assert.equal(limitEnd.limitReached, true);
  assert.equal(limitEnd.limitInfo?.vendor, 'grok');
  assert.equal(limitEnd.limitInfo?.rateLimitType, 'rate_limit');
  assert.equal(limitEnd.text, 'Rate limited');

  // 2. Non-limit ACP prompt error -> preserves normal stopReason: "error" without limitReached
  const errAgent = makeFakeAcpAgent();
  const errDriver = createCliDriver('grok', { cwd: process.cwd(), spawnImpl: () => errAgent.proc });
  const errEvents = [];
  errDriver.onEvent((e) => errEvents.push(e));
  await errDriver.startThread({});
  await errDriver.sendTurn('Trigger non-limit error');
  await settle();
  errAgent.say({ jsonrpc: '2.0', id: errAgent.sent[0].id, result: { protocolVersion: 1 } });
  await settle();
  errAgent.say({ jsonrpc: '2.0', id: errAgent.sent[1].id, result: { sessionId: 'grok-sess-err' } });
  await settle();
  assert.equal(errAgent.sent[2].method, 'session/prompt');

  errAgent.say({ jsonrpc: '2.0', id: errAgent.sent[2].id, error: { code: -32602, message: 'Invalid prompt payload' } });
  await settle();

  const errEnd = errEvents.find((e) => e.type === 'turn_completed');
  assert.ok(errEnd, 'turn_completed emitted on non-limit error');
  assert.equal(errEnd.status, 'failed');
  assert.equal(errEnd.stopReason, 'error');
  assert.equal(errEnd.limitReached, undefined);
  assert.equal(errEnd.text, 'The agent reported an error: Invalid prompt payload');
});

test('Wave 4 E2E: Grok ACP prompt Rate limited marks seat limited and rotates cleanly to healthy backup Grok seat', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-grok-acp-failover-'));
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const prof1 = path.join(rootTmp, 'grok-seat-1');
  const prof2 = path.join(rootTmp, 'grok-seat-2');
  for (const d of [stateDir, workDir, prof1, prof2]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  const launches = [];
  const spawnImpl = (cmd, _args, opts) => {
    const grokHome = opts?.env?.GROK_HOME || '';
    launches.push({ cmd, grokHome });
    const agent = makeFakeAcpAgent();
    agent.proc.stdin.on('data', () => {
      for (const req of agent.sent) {
        if (req._replied) continue;
        req._replied = true;
        if (req.method === 'initialize') {
          agent.say({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
        } else if (req.method === 'session/new' || req.method === 'session/load') {
          agent.say({ jsonrpc: '2.0', id: req.id, result: { sessionId: `grok-s-${launches.length}` } });
        } else if (req.method === 'session/prompt') {
          if (grokHome === prof1) {
            agent.say({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'Rate limited' } });
          } else {
            agent.say({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Completed cleanly on backup Grok seat #2.' } } },
            });
            agent.say({
              jsonrpc: '2.0',
              id: req.id,
              result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 120, outputTokens: 15, cachedReadTokens: 0 } } },
            });
          }
        }
      }
    });
    return agent.proc;
  };

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    defaultWorkspace: workDir,
    execMode: 'live-cli',
    attachConnectors: false,
    enableFleetHub: false,
    fleetHubEnabled: false,
    disableExternalPasskeyRelay: true,
    tesiProfile: null,
    probeVersionsOnStart: false,
    apiUrl: 'http://127.0.0.1:1/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:1',
    teciApiEnabled: false,
    readResources: healthyResources,
    spawnImpl,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'grok', path: bin === 'grok' ? '/usr/local/bin/grok' : null, location: bin === 'grok' ? '/usr/local/bin/grok' : null }),
  });
  const { url } = await hub.listen();
  const token = readOperatorToken(fs.realpathSync(stateDir));
  t.after(async () => {
    await hub.close().catch(() => {});
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  const headers = {
    'content-type': 'application/json',
    origin: url,
    authorization: `Bearer ${token}`,
  };

  // Configure two Grok seats: seat #1 (rate-limited) -> seat #2 (healthy backup)
  assert.equal((await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'update', id: 'acc-grok-local', label: 'Grok Seat #1', profileDir: prof1 }),
  })).status, 200);
  assert.equal((await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'add', id: 'acc-grok-backup', provider: 'grok', label: 'Grok Seat #2', profileDir: prof2 }),
  })).status, 200);
  assert.equal((await fetch(`${url}/api/telogins`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'set_rotation', rotation: 'strict' }),
  })).status, 200);

  const created = await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'Grok Failover Lead', provider: 'grok', fleetMode: 'off', workspace: workDir }),
  });
  assert.equal(created.status, 201);
  const leadId = (await created.json()).lead.id;

  const sent = await fetch(`${url}/api/leads/${leadId}/message`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'Verify automatic Grok seat rotation', mode: 'ACT' }),
  });
  assert.equal(sent.status, 200);

  let lead = null;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    lead = (await (await fetch(`${url}/api/leads/${leadId}`, { headers })).json()).lead;
    const last = (lead.messages || []).filter((m) => m.role === 'assistant').at(-1);
    if (lead.status === 'ready' && last && !last.streaming && last.turnStatus !== 'working') break;
    await delay(50);
  }

  assert.equal(lead.status, 'ready');
  const lastMsg = lead.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(lastMsg.turnFailed, false, 'turn must succeed via failover instead of failing with generic error: ' + JSON.stringify(lastMsg));
  assert.match(lastMsg.text, /Completed cleanly on backup Grok seat #2/);
  assert.deepEqual(launches.map((l) => l.grokHome), [prof1, prof2], 'must try seat #1 then rotate to seat #2');

  const tl = await (await fetch(`${url}/api/telogins`, { headers })).json();
  const seat1 = (tl.accounts || []).find((a) => a.id === 'acc-grok-local');
  const seat2 = (tl.accounts || []).find((a) => a.id === 'acc-grok-backup');
  assert.equal(seat1?.isLimited, true, 'seat #1 must be marked limited after ACP Rate limited');
  assert.equal(seat2?.isLimited, false, 'backup seat #2 must remain healthy');
});
