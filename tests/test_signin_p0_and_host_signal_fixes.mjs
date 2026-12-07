import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createComputerCardOps } from '../server/lib/computer-card-ops.mjs';
import { prepareAssistedSignIn } from '../server/lib/website-sign-in.mjs';
import { healthyResources } from './fixture-resources.mjs';

const execFileAsync = promisify(execFile);

const ROOT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function authHeaders(stateDir, extra = {}) {
  const tokPath = path.join(stateDir, 'operator-token');
  const tok = fs.existsSync(tokPath) ? fs.readFileSync(tokPath, 'utf8').trim() : '';
  return { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...extra };
}

async function jsonPost(baseUrl, urlPath, body, headers = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function makeFakeClaudeTurnScript(scriptPath, jsBody) {
  const src = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const mcpIdx = process.argv.indexOf('--mcp-config');
const cfgPath = (mcpIdx >= 0 ? process.argv[mcpIdx + 1] : null) || process.env.TEHARNESS_MCP_CONFIG;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const compEnv = cfg.mcpServers.computer.env;
    const toolUrl = compEnv.TEHARNESS_HUB_URL + '/api/leads/' + compEnv.TEHARNESS_LEAD_ID + '/computer-card';
    const call = async (body) => {
      const r = await fetch(toolUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-teharness-run-token': compEnv.TEHARNESS_RUN_TOKEN },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const out = await (async () => {
${jsBody}
    })();
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: 'S_TEST_JSON:' + JSON.stringify(out) }) + '\\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, session_id: 's1', result: String(err?.stack || err) }) + '\\n');
  } finally {
    process.exit(0);
  }
});
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
}

test('S1: computer_sign_in check_only never leaks an active card across unrelated sites or accounts', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-s1-check-only-'));
  let hub = null;
  const prevEnv = {
    TEHARNESS_STRICT_RUNTIME_DIR: process.env.TEHARNESS_STRICT_RUNTIME_DIR,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    TEHARNESS_TEVAULT_BIN: process.env.TEHARNESS_TEVAULT_BIN,
    PATH: process.env.PATH,
  };
  t.after(async () => {
    if (hub) { try { await hub.close(); } catch {} }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const binDir = path.join(rootTmp, 'bin');
  const runtimeDir = path.join(rootTmp, 'run');
  for (const d of [stateDir, workDir, binDir, runtimeDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const savedCardId = 'a'.repeat(32);
  const cardDir = path.join(runtimeDir, 'teharness-computer', savedCardId);
  fs.mkdirSync(cardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cardDir, 'request.json'), JSON.stringify({
    url: 'https://www.portal.example.test/login',
    workspace: 'local',
    assisted: true,
  }), { mode: 0o600 });

  const fakeVault = path.join(binDir, 'tevault-fake');
  fs.writeFileSync(fakeVault, `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const site = msg.params?.arguments?.site || '';
    const accounts = /portal\\.example\\.test$/i.test(site)
      ? [{ label: 'alice_user', hasLogin: true, hasSession: false, hasPasskey: false }]
      : [];
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, site, accounts }) }] } }) + '\\n');
  }
});
`, { mode: 0o755 });

  const fakePy = path.join(binDir, 'python3');
  fs.writeFileSync(fakePy, `#!/usr/bin/env node
if (process.argv.includes('prepare')) process.stdout.write('[TEHarness computer: ${savedCardId}]\\n');
process.exit(0);
`, { mode: 0o755 });

  process.env.TEHARNESS_STRICT_RUNTIME_DIR = '1';
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  process.env.TEHARNESS_TEVAULT_BIN = fakeVault;
  process.env.PATH = `${binDir}:${prevEnv.PATH || ''}`;

  const fakeClaude = path.join(binDir, 'claude');
  makeFakeClaudeTurnScript(fakeClaude, `
    const start = await call({ action: 'sign_in', site_or_url: 'https://www.portal.example.test/login', account: 'alice_user' });
    const exactCheck = await call({ action: 'sign_in', site_or_url: 'https://www.portal.example.test/login', account: 'alice_user', check_only: true });
    const apexCheck = await call({ action: 'sign_in', site_or_url: 'https://portal.example.test/', check_only: true });
    const wrongSite = await call({ action: 'sign_in', site_or_url: 'https://unrelated.invalid/', check_only: true });
    const wrongAccount = await call({ action: 'sign_in', site_or_url: 'https://www.portal.example.test/login', account: 'bob_other', check_only: true });
    const badAccount = await call({ action: 'sign_in', site_or_url: 'https://www.portal.example.test/login', account: 'bad account!', check_only: true });
    const afterCheck = await call({ action: 'sign_in', site_or_url: 'https://www.portal.example.test/login', account: 'alice_user', check_only: true });
    return { start, exactCheck, apexCheck, wrongSite, wrongAccount, badAccount, afterCheck };
  `);

  hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    attachConnectors: true,
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    enableFleetHub: false,
    browserObservationIntervalMs: 60_000,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? fakeClaude : null }),
    signInBrowser: async (flow) => ({ cardId: flow.cardId, state: 'needs_person', reason: 'challenge' }),
  });
  const { url } = await hub.listen();

  const created = await jsonPost(url, '/api/leads', {
    name: 'S1 Lead',
    provider: 'claude',
    workspace: workDir,
    mode: 'ACT',
  }, authHeaders(stateDir, { origin: url }));
  assert.equal(created.status, 201);
  const leadId = created.body.lead.id;

  const sent = await jsonPost(url, `/api/leads/${leadId}/message`, {
    text: 'Run S1 check_only isolation test',
    mode: 'ACT',
  }, authHeaders(stateDir, { origin: url }));
  assert.equal(sent.status, 200);

  let lead;
  for (let i = 0; i < 80; i++) {
    const res = await fetch(`${url}/api/leads/${leadId}`, { headers: authHeaders(stateDir) });
    lead = (await res.json()).lead;
    if (lead.status === 'ready' && lead.messages.some((m) => m.role === 'assistant' && String(m.text || '').includes('S_TEST_JSON:'))) break;
    await delay(50);
  }
  const msg = lead.messages.find((m) => m.role === 'assistant' && String(m.text || '').includes('S_TEST_JSON:'));
  assert.ok(msg, 'lead completed turn: ' + JSON.stringify(lead.messages.map((m) => [m.role, String(m.text || '').slice(0, 120)])));
  const jsonLine = String(msg.text).split('\n').find((l) => l.startsWith('S_TEST_JSON:'));
  const out = JSON.parse(jsonLine.slice('S_TEST_JSON:'.length));

  assert.equal(out.start.status, 200);
  assert.equal(out.start.body.cardId, savedCardId);
  assert.equal(out.start.body.account, 'alice_user');

  assert.equal(out.exactCheck.status, 200);
  assert.equal(out.exactCheck.body.cardId, savedCardId);
  assert.equal(out.exactCheck.body.site, 'www.portal.example.test');
  assert.equal(out.exactCheck.body.account, 'alice_user');

  assert.equal(out.apexCheck.status, 200);
  assert.equal(out.apexCheck.body.cardId, savedCardId);

  // Unrelated .invalid site MUST NOT leak active portal card
  assert.equal(out.wrongSite.status, 200);
  assert.equal(out.wrongSite.body.state, 'not_started');
  assert.equal(out.wrongSite.body.reason, 'no_active_card');
  assert.equal(out.wrongSite.body.site, 'unrelated.invalid');
  assert.equal(out.wrongSite.body.cardId, null);
  assert.equal(out.wrongSite.body.directive, null);

  // Different account on same site MUST NOT leak alice_user's card
  assert.equal(out.wrongAccount.status, 200);
  assert.equal(out.wrongAccount.body.state, 'not_started');
  assert.equal(out.wrongAccount.body.reason, 'no_active_card');
  assert.equal(out.wrongAccount.body.account, 'bob_other');
  assert.equal(out.wrongAccount.body.cardId, null);
  assert.equal(out.wrongAccount.body.directive, null);

  // Invalid account syntax rejected cleanly with 400
  assert.equal(out.badAccount.status, 400);
  assert.equal(out.badAccount.body.error, 'invalid_account');

  // Original active workflow MUST remain untouched after negative check_only probes
  assert.equal(out.afterCheck.status, 200);
  assert.equal(out.afterCheck.body.cardId, savedCardId);
  assert.equal(out.afterCheck.body.account, 'alice_user');
});

test('S3a: computer_sign_in awaits active background browserObservations instead of failing with browser-request-changed', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-s3a-race-'));
  let hub = null;
  const prevEnv = {
    TEHARNESS_STRICT_RUNTIME_DIR: process.env.TEHARNESS_STRICT_RUNTIME_DIR,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    TEHARNESS_TEVAULT_BIN: process.env.TEHARNESS_TEVAULT_BIN,
    PATH: process.env.PATH,
  };
  t.after(async () => {
    if (hub) { try { await hub.close(); } catch {} }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const binDir = path.join(rootTmp, 'bin');
  const runtimeDir = path.join(rootTmp, 'run');
  for (const d of [stateDir, workDir, binDir, runtimeDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const savedCardId = 'b'.repeat(32);
  const cardDir = path.join(runtimeDir, 'teharness-computer', savedCardId);
  fs.mkdirSync(cardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cardDir, 'request.json'), JSON.stringify({
    url: 'https://portal.example.test/login',
    workspace: 'local',
    assisted: true,
  }), { mode: 0o600 });

  const fakeVault = path.join(binDir, 'tevault-fake');
  fs.writeFileSync(fakeVault, `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, site: 'portal.example.test', accounts: [{ label: 'alice_user', hasLogin: true }] }) }] } }) + '\\n');
  }
});
`, { mode: 0o755 });
  const fakePy = path.join(binDir, 'python3');
  fs.writeFileSync(fakePy, `#!/usr/bin/env node
if (process.argv.includes('prepare')) process.stdout.write('[TEHarness computer: ${savedCardId}]\\n');
process.exit(0);
`, { mode: 0o755 });

  process.env.TEHARNESS_STRICT_RUNTIME_DIR = '1';
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  process.env.TEHARNESS_TEVAULT_BIN = fakeVault;
  process.env.PATH = `${binDir}:${prevEnv.PATH || ''}`;

  let callCount = 0;
  let observerInFlight = 0;
  let maxConcurrent = 0;
  const fakeClaude = path.join(binDir, 'claude');
  makeFakeClaudeTurnScript(fakeClaude, `
    const start = await call({ action: 'sign_in', site_or_url: 'https://portal.example.test/login', account: 'alice_user' });
    const [c1, c2] = await Promise.all([
      call({ action: 'sign_in', site_or_url: 'https://portal.example.test/login', account: 'alice_user', check_only: true }),
      call({ action: 'sign_in', site_or_url: 'https://portal.example.test/login', account: 'alice_user', check_only: true }),
    ]);
    return { start, c1, c2 };
  `);

  hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    attachConnectors: true,
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    enableFleetHub: false,
    browserObservationIntervalMs: 80,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? fakeClaude : null }),
    signInBrowser: async (flow) => {
      callCount += 1;
      observerInFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, observerInFlight);
      try {
        await delay(180);
        if (callCount >= 3) {
          return { cardId: flow.cardId, state: 'signed_in', account: 'alice_user', url: 'https://portal.example.test/dashboard' };
        }
        return { cardId: flow.cardId, state: 'needs_person', reason: 'challenge' };
      } finally {
        observerInFlight -= 1;
      }
    },
  });
  const { url } = await hub.listen();

  const created = await jsonPost(url, '/api/leads', {
    name: 'S3a Lead',
    provider: 'claude',
    workspace: workDir,
    mode: 'ACT',
  }, authHeaders(stateDir, { origin: url }));
  assert.equal(created.status, 201);
  const leadId = created.body.lead.id;

  await jsonPost(url, `/api/leads/${leadId}/message`, {
    text: 'Run S3a concurrency test',
    mode: 'ACT',
  }, authHeaders(stateDir, { origin: url }));

  let lead;
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`${url}/api/leads/${leadId}`, { headers: authHeaders(stateDir) });
    lead = (await res.json()).lead;
    if (lead.status === 'ready' && lead.messages.some((m) => m.role === 'assistant' && String(m.text || '').includes('S_TEST_JSON:'))) break;
    await delay(50);
  }
  const msg = lead.messages.find((m) => m.role === 'assistant' && String(m.text || '').includes('S_TEST_JSON:'));
  assert.ok(msg, 'lead completed turn: ' + JSON.stringify(lead.messages.map((m) => [m.role, String(m.text || '').slice(0, 120)])));
  const jsonLine = String(msg.text).split('\n').find((l) => l.startsWith('S_TEST_JSON:'));
  const out = JSON.parse(jsonLine.slice('S_TEST_JSON:'.length));

  assert.equal(out.start.status, 200);
  assert.equal(out.c1.status, 200, 'concurrent check_only #1 must serialize cleanly: ' + JSON.stringify(out.c1));
  assert.equal(out.c2.status, 200, 'concurrent check_only #2 must serialize cleanly: ' + JSON.stringify(out.c2));
  assert.equal(maxConcurrent, 1, 'inspectSignIn must never overlap concurrently on the same lead');
  assert.ok(['waiting', 'signed_in'].includes(out.c1.body.state));
  assert.equal(out.c2.body.state, 'signed_in');
});

test('S3a-rollback: handleSignInAction rolls back lead.signInWorkflow to prevWorkflow when inspectSignIn throws', async (t) => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-s3a-rollback-'));
  let hub = null;
  const prevEnv = {
    TEHARNESS_STRICT_RUNTIME_DIR: process.env.TEHARNESS_STRICT_RUNTIME_DIR,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    TEHARNESS_TEVAULT_BIN: process.env.TEHARNESS_TEVAULT_BIN,
    PATH: process.env.PATH,
  };
  t.after(async () => {
    if (hub) { try { await hub.close(); } catch {} }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const binDir = path.join(rootTmp, 'bin');
  const runtimeDir = path.join(rootTmp, 'run');
  for (const d of [stateDir, workDir, binDir, runtimeDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  const cardOne = 'e'.repeat(32);
  const cardTwo = 'f'.repeat(32);
  let prepareCount = 0;
  const fakePy = path.join(binDir, 'python3');
  const countFile = path.join(rootTmp, 'prep-count');
  fs.writeFileSync(fakePy, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('prepare')) {
  const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0;
  fs.writeFileSync(${JSON.stringify(countFile)}, String(n + 1));
  process.stdout.write('[TEHarness computer: ' + (n === 0 ? '${cardOne}' : '${cardTwo}') + ']\\n');
}
process.exit(0);
`, { mode: 0o755 });

  const fakeVault = path.join(binDir, 'tevault-fake');
  fs.writeFileSync(fakeVault, `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const site = msg.params?.arguments?.site || '';
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, site, accounts: [{ label: 'alice_user', hasLogin: true }] }) }] } }) + '\\n');
  }
});
`, { mode: 0o755 });

  process.env.TEHARNESS_STRICT_RUNTIME_DIR = '1';
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  process.env.TEHARNESS_TEVAULT_BIN = fakeVault;
  process.env.PATH = `${binDir}:${prevEnv.PATH || ''}`;

  const fakeClaude = path.join(binDir, 'claude');
  makeFakeClaudeTurnScript(fakeClaude, `
    const first = await call({ action: 'sign_in', site_or_url: 'https://portal.example.test/login', account: 'alice_user' });
    const second = await call({ action: 'sign_in', site_or_url: 'https://other.example.test/login', account: 'alice_user' });
    return { first, second };
  `);

  let hubUrl = '';
  let workspaceId = '';
  hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    attachConnectors: true,
    probeVersionsOnStart: false,
    fleetHubEnabled: false,
    enableFleetHub: false,
    browserObservationIntervalMs: 60_000,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? fakeClaude : null }),
    signInBrowser: async (flow) => {
      prepareCount += 1;
      if (prepareCount === 2) {
        // Flip workspace vaultScope mid-flight so inspectSignIn throws "The sign-in workspace changed."
        const patchRes = await fetch(`${hubUrl}/api/workspaces/${workspaceId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', ...authHeaders(stateDir, { origin: hubUrl }) },
          body: JSON.stringify({ vaultScope: 'workspace' }),
        });
        assert.equal(patchRes.status, 200);
      }
      return { cardId: flow.cardId, state: 'needs_person', reason: 'challenge' };
    },
  });
  const listened = await hub.listen();
  hubUrl = listened.url;

  const stInit = await (await fetch(`${hubUrl}/api/state`, { headers: authHeaders(stateDir) })).json();
  workspaceId = stInit.defaultWorkspaceId || stInit.workspaces[0].id;

  const created = await jsonPost(hubUrl, '/api/leads', {
    name: 'S3a Rollback Lead',
    provider: 'claude',
    workspace: workDir,
    workspaceId,
    mode: 'ACT',
  }, authHeaders(stateDir, { origin: hubUrl }));
  assert.equal(created.status, 201);
  const leadId = created.body.lead.id;

  await jsonPost(hubUrl, `/api/leads/${leadId}/message`, {
    text: 'Run S3a rollback test',
    mode: 'ACT',
  }, authHeaders(stateDir, { origin: hubUrl }));

  let lead;
  for (let i = 0; i < 80; i++) {
    const res = await fetch(`${hubUrl}/api/leads/${leadId}`, { headers: authHeaders(stateDir) });
    lead = (await res.json()).lead;
    if (lead.status === 'ready' && lead.messages.some((m) => m.role === 'assistant' && String(m.text || '').includes('S_TEST_JSON:'))) break;
    await delay(50);
  }
  const msg = lead.messages.find((m) => m.role === 'assistant' && String(m.text || '').includes('S_TEST_JSON:'));
  assert.ok(msg, 'lead completed turn');
  const jsonLine = String(msg.text).split('\n').find((l) => l.startsWith('S_TEST_JSON:'));
  const out = JSON.parse(jsonLine.slice('S_TEST_JSON:'.length));

  assert.equal(out.first.status, 200);
  assert.equal(out.first.body.cardId, cardOne);
  assert.equal(out.second.status, 500);
  assert.match(out.second.body.message, /sign-in workspace changed/i);

  // Lead workflow MUST be rolled back to cardOne (portal.example.test), never stuck on failed cardTwo
  assert.equal(lead.signInWorkflow?.cardId, cardOne);
  assert.equal(lead.signInWorkflow?.site, 'portal.example.test');
  const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'harness-state.json'), 'utf8'));
  const savedLead = persisted.leads.find((l) => l.id === leadId);
  assert.equal(savedLead?.signInWorkflow?.cardId, cardOne);
  assert.equal(savedLead?.signInWorkflow?.site, 'portal.example.test');
});

test('S3b: computer_inspect observes open sign-in cards via sign-in.sock cleanly and preserves 409 form_not_open for closed/non-sign-in cards', async (t) => {
  // Keep AF_UNIX socket path well under macOS 104-byte sun_path limit (/var/folders/... + 32-hex cardId exceeds 104B).
  const shortTmpRoot = process.platform === 'darwin' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tmp = fs.mkdtempSync(path.join(shortTmpRoot, 'th-s3b-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, TEHARNESS_STRICT_RUNTIME_DIR: '1', XDG_RUNTIME_DIR: tmp };
  const signInCardId = 'c'.repeat(32);
  const closedCardId = 'd'.repeat(32);
  const deadSockCardId = '9'.repeat(32);

  const signInDir = path.join(tmp, 'teharness-computer', signInCardId);
  fs.mkdirSync(signInDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(signInDir, 'request.json'), JSON.stringify({
    url: 'https://portal.example.test/login',
    workspace: 'ws-alpha',
    assisted: true,
    form: false,
    backend: 'host-isolated',
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(signInDir, 'ready'), '', { mode: 0o600 });

  const sockPath = path.join(signInDir, 'sign-in.sock');
  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      buf += chunk;
      if (buf.endsWith('\n')) {
        const op = JSON.parse(buf.trim());
        assert.equal(op.action, 'observe');
        conn.end(JSON.stringify({
          state: 'login_required',
          username: true,
          password: true,
          url: 'https://portal.example.test/login',
        }) + '\n');
      }
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(sockPath, resolve));
  t.after(() => new Promise((r) => server.close(() => r())));

  const closedDir = path.join(tmp, 'teharness-computer', closedCardId);
  fs.mkdirSync(closedDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(closedDir, 'request.json'), JSON.stringify({
    url: 'https://portal.example.test/form',
    workspace: 'ws-alpha',
    assisted: false,
    form: true,
  }), { mode: 0o600 });

  // Stale sign-in.sock after browser-exited MUST NOT pretend to be an open sign-in card
  const deadSockDir = path.join(tmp, 'teharness-computer', deadSockCardId);
  fs.mkdirSync(deadSockDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(deadSockDir, 'request.json'), JSON.stringify({
    url: 'https://portal.example.test/login',
    workspace: 'ws-alpha',
    assisted: true,
    form: false,
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(deadSockDir, 'sign-in.sock'), '', { mode: 0o600 });
  fs.writeFileSync(path.join(deadSockDir, 'browser-exited'), '', { mode: 0o600 });

  const ops = createComputerCardOps({ rootDir: ROOT_DIR, env });

  // Open sign-in card inspects cleanly without throwing form_not_open
  const inspected = await ops.inspectFormCard({ cardId: signInCardId, workspaceId: 'ws-alpha' });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.mode, 'sign-in');
  assert.equal(inspected.signInOpen, true);
  assert.equal(inspected.formOpen, false);
  assert.equal(inspected.signInState, 'login_required');
  assert.equal(inspected.hasUsernameField, true);
  assert.equal(inspected.hasPasswordField, true);
  assert.equal(inspected.hasChallenge, false);
  assert.equal(inspected.needsSignInHint, true);

  // Cross-workspace inspection remains strictly forbidden
  await assert.rejects(
    () => ops.inspectFormCard({ cardId: signInCardId, workspaceId: 'ws-beta' }),
    (err) => err.code === 'card_workspace_mismatch' && err.status === 403,
  );

  // Non-sign-in card without form.sock still returns 409 form_not_open
  await assert.rejects(
    () => ops.inspectFormCard({ cardId: closedCardId, workspaceId: 'ws-alpha' }),
    (err) => err.code === 'form_not_open' && err.status === 409,
  );

  // Sign-in card with browser-exited falls through to 409 form_not_open cleanly
  await assert.rejects(
    () => ops.inspectFormCard({ cardId: deadSockCardId, workspaceId: 'ws-alpha' }),
    (err) => err.code === 'form_not_open' && err.status === 409,
  );
});

test('S3c: prepareAssistedSignIn clears stale flow.cardId when unavailable, closed, or browser-exited', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-s3c-stale-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

  const staleId = '1'.repeat(32);
  const freshId = '2'.repeat(32);
  const fakePy = path.join(binDir, 'python3');
  fs.writeFileSync(fakePy, `#!/usr/bin/env node
if (process.argv.includes('prepare')) process.stdout.write('[TEHarness computer: ${freshId}]\\n');
process.exit(0);
`, { mode: 0o755 });
  const fakeVault = path.join(binDir, 'tevault-fake');
  fs.writeFileSync(fakeVault, `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, site: 'portal.example.test', accounts: [{ label: 'alice_user', hasLogin: true }] }) }] } }) + '\\n');
  }
});
`, { mode: 0o755 });

  const prevEnv = {
    TEHARNESS_STRICT_RUNTIME_DIR: process.env.TEHARNESS_STRICT_RUNTIME_DIR,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    TEHARNESS_TEVAULT_BIN: process.env.TEHARNESS_TEVAULT_BIN,
    PATH: process.env.PATH,
  };
  process.env.TEHARNESS_STRICT_RUNTIME_DIR = '1';
  process.env.XDG_RUNTIME_DIR = tmp;
  process.env.TEHARNESS_TEVAULT_BIN = fakeVault;
  process.env.PATH = `${binDir}:${prevEnv.PATH || ''}`;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const scope = { workspaceId: 'local', vaultScope: 'user' };
  const basePrior = {
    id: 'flow-1',
    assisted: true,
    workspaceId: 'local',
    vaultScope: 'user',
    site: 'portal.example.test',
    url: 'https://portal.example.test/',
    account: 'alice_user',
    cardId: staleId,
    phase: 'waiting',
    browserAttempted: true,
  };

  // Case 1: unavailable receipt clears stale cardId & browserAttempted
  const rUnavail = await prepareAssistedSignIn({
    text: '/sign-in https://portal.example.test/ as alice_user',
    prior: { ...basePrior, browserReceipt: { state: 'waiting', reason: 'unavailable' } },
    scope,
  });
  assert.equal(rUnavail.dispatch, true);
  assert.equal(rUnavail.flow.cardId, freshId);
  assert.equal(rUnavail.flow.browserAttempted, undefined);

  // Case 2: closed marker clears stale cardId
  const cardDir = path.join(tmp, 'teharness-computer', staleId);
  fs.mkdirSync(cardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cardDir, 'closed'), '', { mode: 0o600 });
  const rClosed = await prepareAssistedSignIn({
    text: '/sign-in https://portal.example.test/ as alice_user',
    prior: { ...basePrior, browserReceipt: { state: 'waiting', reason: 'challenge' } },
    scope,
  });
  assert.equal(rClosed.dispatch, true);
  assert.equal(rClosed.flow.cardId, freshId);
  assert.equal(rClosed.flow.browserAttempted, undefined);

  // Case 3: browser-exited marker clears stale cardId
  fs.unlinkSync(path.join(cardDir, 'closed'));
  fs.writeFileSync(path.join(cardDir, 'browser-exited'), '', { mode: 0o600 });
  const rExited = await prepareAssistedSignIn({
    text: '/sign-in https://portal.example.test/ as alice_user',
    prior: { ...basePrior, browserReceipt: { state: 'waiting', reason: 'challenge' } },
    scope,
  });
  assert.equal(rExited.dispatch, true);
  assert.equal(rExited.flow.cardId, freshId);
  assert.equal(rExited.flow.browserAttempted, undefined);
});

test('S4: tui/computer/host.py imports signal and closes dead-PID and live process-group cards cleanly without NameError', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-s4-signal-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const hostPy = path.join(ROOT_DIR, 'tui', 'computer', 'host.py');

  // Case 1: dead PID
  const deadCardId = crypto.randomBytes(16).toString('hex');
  const deadDir = path.join(tmp, 'teharness-computer', deadCardId);
  fs.mkdirSync(deadDir, { recursive: true, mode: 0o700 });
  const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.once('exit', resolve));
  fs.writeFileSync(path.join(deadDir, 'pid'), `${deadPid}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(deadDir, 'request.json'), JSON.stringify({
    url: 'https://portal.example.test/',
    workspace: 'ws-test',
    form: true,
  }), { mode: 0o600 });

  const outDead = execFileSync('python3', [hostPy, 'close', deadCardId], {
    env: { ...process.env, TEHARNESS_STRICT_RUNTIME_DIR: '1', XDG_RUNTIME_DIR: tmp },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.doesNotMatch(outDead, /NameError/);
  assert.equal(fs.existsSync(path.join(deadDir, 'closed')), true);
  assert.equal(fs.existsSync(path.join(deadDir, 'pid')), false);

  // Case 2: live detached process group terminated cleanly via signal.SIGTERM
  const liveCardId = crypto.randomBytes(16).toString('hex');
  const liveDir = path.join(tmp, 'teharness-computer', liveCardId);
  fs.mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  const livePid = liveChild.pid;
  const liveExited = new Promise((resolve) => liveChild.once('exit', (code, sig) => resolve({ code, sig })));
  t.after(() => { try { process.kill(-livePid, 'SIGKILL'); } catch {} });
  fs.writeFileSync(path.join(liveDir, 'pid'), `${livePid}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(liveDir, 'request.json'), JSON.stringify({
    url: 'https://portal.example.test/',
    workspace: 'ws-test',
    form: true,
  }), { mode: 0o600 });

  const { stdout: outLive, stderr: errLive } = await execFileAsync('python3', [hostPy, 'close', liveCardId], {
    env: { ...process.env, TEHARNESS_STRICT_RUNTIME_DIR: '1', XDG_RUNTIME_DIR: tmp },
    encoding: 'utf8',
    timeout: 15_000,
  });
  const exitInfo = await liveExited;
  assert.doesNotMatch(outLive + errLive, /NameError/);
  assert.equal(exitInfo.sig, 'SIGTERM', 'live card process group must be terminated via signal.SIGTERM');
  assert.equal(fs.existsSync(path.join(liveDir, 'closed')), true);
  assert.equal(fs.existsSync(path.join(liveDir, 'pid')), false);
});
