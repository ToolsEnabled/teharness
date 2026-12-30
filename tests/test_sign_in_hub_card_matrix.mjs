// Owner, 2026-12-05: "whenever a user enters /sign-in, TEHarness itself shows a TEVault card or a
// Computer card, every time, whatever the model does, on every provider, every model and every
// computer" — a sign-in refusal or manual loop must never happen to a customer.
//
// Every engine below ignores the /sign-in rails and answers with a link (as GPT-6.2 Astra did in the
// incident). The matrix covers Claude, Codex, Antigravity, Grok and a custom CLI on the local
// computer, a computer in the hub's store (SSH), and Connect-paired Linux and Windows computers,
// with TEVault holding a session, only a login, two accounts, or nothing. Each /sign-in must be
// answered by the hub itself, in the same response, with a card; no model turn, no refusal, no
// "enter /sign-in" sentence. Everything runs in a private HOME with a fake TEVault (labels only, no
// secrets), a fake Connect broker and fake engines; no display, browser or network service is used.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The Computer card helper (tui/computer/host.py) uses XDG_RUNTIME_DIR only when it holds a `bus`
// socket, and otherwise falls back to the user's real /run/user/<uid>. A unix socket path longer than
// 107 bytes cannot be bound, so the private runtime dir must stay short, and the test refuses to start
// unless its bus socket really exists.
const tmpBase = path.join(os.tmpdir(), 'th-sm-XXXXXX', 'bus').length <= 100 ? os.tmpdir() : '/tmp';
const tmp = fs.mkdtempSync(path.join(tmpBase, 'th-sm-'));
for (const key of Object.keys(process.env)) {
  if (/^(TEAA_VAULT_|TEVAULT_|TEHARNESS_|DISPLAY$|WAYLAND_DISPLAY$|XAUTHORITY$|DBUS_SESSION_BUS_ADDRESS$)/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: path.join(tmp, 'config'), XDG_RUNTIME_DIR: tmp,
  XDG_STATE_HOME: path.join(tmp, 'state'), XDG_DATA_HOME: path.join(tmp, 'data'), XDG_CACHE_HOME: path.join(tmp, 'cache'),
  TEVAULT_HOME: path.join(tmp, 'vault'), TEAA_VAULT_HOME: path.join(tmp, 'vault'),
});

// ---- fake TEVault: metadata only (labels and kinds), never a value ----
const VAULT = {
  'session.example.test': [{ label: 'owner@example.com', has: ['session'] }],
  'login.example.test': [{ label: 'owner@example.com', has: ['login'] }],
  'two.example.test': [{ label: 'personal@example.com', has: ['login'] },
    { label: 'business@example.com', has: ['login', 'session'] }],
  'npmjs.com': [{ label: 'publisher@example.com', has: ['session', 'login'] }],
  'www.npmjs.com': [{ label: 'publisher@example.com', has: ['login'] }],
};
const vaultDb = path.join(tmp, 'fake-vault.json');
const vaultLog = path.join(tmp, 'fake-vault.log');
fs.writeFileSync(vaultDb, JSON.stringify(VAULT));
const fakeVault = path.join(tmp, 'fake-tevault.cjs');
fs.writeFileSync(fakeVault, [
  '#!' + process.execPath,
  "const fs = require('node:fs');",
  'const db = JSON.parse(fs.readFileSync(' + JSON.stringify(vaultDb) + ", 'utf8'));",
  "let input = ''; process.stdin.on('data', d => {",
  '  input += d; const out = []; let i;',
  "  while ((i = input.indexOf('\\n')) >= 0) {",
  '    const line = input.slice(0, i); input = input.slice(i + 1);',
  '    if (!line.trim()) continue; const m = JSON.parse(line);',
  "    if (m.method === 'initialize') out.push({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'tevault', version: '0' }, capabilities: {} } });",
  "    else if (m.method === 'tools/list') out.push({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'vault_list' }] } });",
  "    else if (m.method === 'tools/call') {",
  '      const name = m.params.name; const a = m.params.arguments || {};',
  '      fs.appendFileSync(' + JSON.stringify(vaultLog) + ", JSON.stringify({ name, args: a }) + '\\n');",
  '      let r;',
  "      if (name === 'vault_list' && a.site === 'locked.example.test') r = { ok: false, code: 'VAULT_LOCKED', readable: false };",
  "      else if (name === 'vault_list') {",
  '        const sites = Object.entries(db).filter(([s]) => !a.site || s === a.site).map(([site, accounts]) => ({ site, in_scope: true, accounts }));',
  "        r = { ok: true, code: 'VAULT_NAMES_READ', readable: true, ...(a.site ? { requested_site: a.site } : {}), sites };",
  "      } else r = { ok: false, code: 'UNSUPPORTED_IN_FIXTURE' };",
  "      out.push({ jsonrpc: '2.0', id: m.id, result: { structuredContent: r, content: [{ type: 'text', text: JSON.stringify(r) }] } });",
  '    }',
  '  }',
  "  if (out.length) process.stdout.write(out.map(o => JSON.stringify(o)).join('\\n') + '\\n');",
  '});',
].join('\n'), { mode: 0o700 });
process.env.TEHARNESS_TEVAULT_BIN = fakeVault;

// ---- engines that ignore the rails ----
const LINK = '[Approve the npm sign-in on npmjs.com](https://www.npmjs.com/login?next=/login/cli/00000000-0000-4000-8000-000000000000) using the publisher account.\n\nThe package is staged and ready.';
const DIRECTIVE = 'npm needs the publisher account signed in before the release can go out.\n[TEHarness sign-in: www.npmjs.com]';
const replyFile = path.join(tmp, 'reply.txt');
const delayFile = path.join(tmp, 'delay.txt');
const customLog = path.join(tmp, 'custom-cli.log');
let reply = LINK;
let replyDelay = 0;
const engineCalls = [];
function setReply(text = LINK, ms = 0) {
  reply = text; replyDelay = ms;
  fs.writeFileSync(replyFile, text); fs.writeFileSync(delayFile, String(ms));
}
setReply();

function fakeProcess(kind) {
  const proc = new EventEmitter();
  Object.assign(proc, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, killed: false, pid: 71000 + engineCalls.length });
  proc.say = obj => { if (proc.exitCode === null) proc.stdout.write(JSON.stringify(obj) + '\n'); };
  proc.kill = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.killed = true; proc.emit('exit', 0); proc.emit('close', 0); } return true; };
  proc.kind = kind;
  return proc;
}

function engine(command, args = [], options = {}) {
  // The custom CLI is a real child process (it prints the link and exits).
  if (command === process.execPath && args[0] === '-e') return spawn(command, args, options);
  const base = path.basename(String(command));
  const words = [base, ...args.map(String)].join(' ');
  const kind = /app-server/.test(words) ? 'codex' : /(?:^|[\s/])grok(?:\s|$)/.test(words) ? 'grok'
    : /(?:^|[\s/])(?:agy|antigravity)(?:\s|$)/.test(words) ? 'antigravity' : 'claude';
  const proc = fakeProcess(kind);
  const later = fn => setTimeout(fn, 30 + replyDelay);
  let rest = '';
  let answered = false;
  let n = 0;
  proc.stdin.on('data', chunk => {
    if (kind === 'claude') {
      if (answered) return;
      answered = true;
      engineCalls.push({ kind, prompt: String(chunk).slice(0, 400) });
      const text = reply;
      later(() => { proc.say({ type: 'result', is_error: false, result: text }); });
      return;
    }
    rest += String(chunk);
    let i;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i); rest = rest.slice(i + 1);
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (kind === 'antigravity') {
        if (answered) continue;
        answered = true;
        engineCalls.push({ kind, prompt: line.slice(0, 400) });
        const text = reply;
        later(() => {
          proc.say({ event: 'init', conversation_id: 'agy-matrix', init: { model: 'gemini-4-neon' } });
          proc.say({ event: 'result', result: { status: 'SUCCESS', response: text } });
        });
      } else if (kind === 'grok') {
        if (msg.method === 'initialize') proc.say({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        else if (msg.method === 'session/new' || msg.method === 'session/load') proc.say({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'grok-matrix' } });
        else if (msg.method === 'session/prompt') {
          engineCalls.push({ kind, prompt: line.slice(0, 400) });
          const text = reply;
          later(() => {
            proc.say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'grok-matrix', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
            proc.say({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        } else if (msg.id !== undefined && msg.method) proc.say({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else {
        if (msg.method === 'initialize') proc.say({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex' } });
        else if (msg.method === 'thread/start' || msg.method === 'thread/resume') proc.say({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-matrix' } } });
        else if (msg.method === 'turn/start') {
          const turnId = 'turn-matrix-' + (++n);
          engineCalls.push({ kind, prompt: line.slice(0, 400) });
          const text = reply;
          proc.say({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
          proc.say({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-matrix', turn: { id: turnId, status: 'inProgress', items: [] } } });
          later(() => {
            proc.say({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'msg-' + n, delta: text } });
            proc.say({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'msg-' + n, type: 'agentMessage', phase: 'final_answer', text } } });
            proc.say({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-matrix', turn: { id: turnId, status: 'completed', items: [{ id: 'msg-' + n, type: 'agentMessage', phase: 'final_answer', text }] } } });
          });
        } else if (msg.id !== undefined && msg.method) proc.say({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }
  });
  return proc;
}

// A custom CLI that ignores its prompt and prints the link (or the scripted reply).
const customScript = [
  "const fs = require('node:fs');",
  'fs.appendFileSync(' + JSON.stringify(customLog) + ", 'call\\n');",
  'const ms = Number(fs.readFileSync(' + JSON.stringify(delayFile) + ", 'utf8')) || 0;",
  'setTimeout(() => process.stdout.write(fs.readFileSync(' + JSON.stringify(replyFile) + ", 'utf8')), ms);",
].join(' ');
const customCalls = () => fs.existsSync(customLog) ? fs.readFileSync(customLog, 'utf8').split('\n').filter(Boolean).length : 0;
const modelCalls = () => engineCalls.length + customCalls() + brokerCalls.length;

// ---- fake ToolsEnabled Connect broker with a Linux and a Windows computer ----
const brokerToken = 'matrix-broker-token-000000000000';
const tokenFile = path.join(tmp, 'bridge.token');
fs.writeFileSync(tokenFile, brokerToken + '\n', { mode: 0o600 });
const PAIRS = {
  'pair-linux': 'pair-11111111111111111111111111111111',
  'pair-windows': 'pair-22222222222222222222222222222222',
};
const caps = { claude: true, codex: true, grok: true, gemini: true, antigravity: true, agy: true };
const reverseMcpCaps = { claude: true, codex: true, grok: true, gemini: true, antigravity: true };
const resources = { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 };
const devices = {
  [PAIRS['pair-linux']]: { pairId: PAIRS['pair-linux'], name: 'LINUX-PAIR', state: 'connected', allowWorkers: true, workAllowed: true,
    folder: '/srv/work', platform: 'linux', arch: 'x64', cliCapabilities: caps, reverseMcpCapabilities: reverseMcpCaps, resources },
  [PAIRS['pair-windows']]: { pairId: PAIRS['pair-windows'], name: 'WIN-PAIR', state: 'connected', allowWorkers: true, workAllowed: true,
    folder: 'C:\\Work\\fixture\\Work', platform: 'win32', arch: 'x64', cliCapabilities: caps, reverseMcpCapabilities: reverseMcpCaps, resources },
};
const brokerCalls = [];
const contracts = new Map();
const streams = new Set();
let seq = 0;
const broker = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if ((req.headers.authorization || '') !== 'Bearer ' + brokerToken) return send(401, { error: 'unauthorized' });
    let body = {};
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { return send(400, { error: 'bad json' }); }
    const { op, pairId, params = {} } = body;
    if (req.url === '/v1/device/events') { res.writeHead(200, { 'content-type': 'application/x-ndjson' }); res.write('\n'); streams.add(res); return; }
    if (req.url !== '/v1/device/call') return send(404, { error: 'unsupported' });
    if (op === 'mcp.frame' || op === 'mcp.close') return send(200, { ok: true, value: {} });
    if (op === 'status') return send(200, { ok: true, value: { computers: Object.values(devices) } });
    if (op === 'probe') return devices[pairId] ? send(200, { ok: true, value: { ...devices[pairId], available: true } }) : send(404, { ok: false, error: 'device_not_found' });
    if (op === 'work' && params.method === 'submit') {
      const contract = params.args?.contract || {};
      brokerCalls.push({ pairId, provider: contract.provider, objective: String(contract.objective || '').slice(-400) });
      const id = 'fc_matrix_' + (++seq);
      contracts.set(id, { record: { contractId: id, revision: 1, status: 'completed', reportedOutcome: { items: [{ text: reply }] }, checkedOutcome: { status: 'verified' } },
        readyAt: Date.now() + replyDelay });
      return send(200, { ok: true, value: { disposition: 'submitted', contract: { contractId: id, status: 'in_progress', revision: 1 } } });
    }
    if (op === 'work' && params.method === 'inspect') {
      const entry = contracts.get(params.args?.contractId);
      if (!entry) return send(404, { ok: false, error: 'FLEET_V5_CONTRACT_NOT_FOUND' });
      entry.record.revision += 1;
      if (Date.now() < entry.readyAt) return send(200, { ok: true, value: { contractId: entry.record.contractId, revision: entry.record.revision, status: 'in_progress' } });
      return send(200, { ok: true, value: entry.record });
    }
    if (op === 'work' && params.method === 'cancel') return send(200, { ok: true, value: { contractId: params.args?.contractId, status: 'cancelled' } });
    return send(404, { error: 'unsupported' });
  });
});

// The Computer card's runtime folder stays inside this private runtime dir (it needs the bus socket).
const bus = net.createServer();
await new Promise((resolve, reject) => { bus.once('error', reject); bus.listen(path.join(tmp, 'bus'), resolve); });
assert.ok(fs.statSync(path.join(tmp, 'bus')).isSocket(), 'private runtime bus socket exists (no fallback to the real runtime dir)');
after(async () => {
  await new Promise(resolve => bus.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const PROVIDERS = ['claude', 'codex', 'antigravity', 'grok', 'custom'];
const COMPUTERS = ['local', 'store', 'pair-linux', 'pair-windows'];
const INCIDENT_1 = '/sign-in we need to get the npm release out\u258F';
const INCIDENT_3 = '/sign-in urgent account login required now';
const LOOP = /Enter \/sign-in|Use \/sign-in|type \/sign-in|enter \/sign-in/;
const CREDENTIAL_KEYS = /pass|secret|cookie|token|otp|totp/i;

test('every /sign-in on every provider, model, effort, Fleet mode and computer gets a hub card in the same response', { timeout: 600000 }, async t => {
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  const { createHarnessServer } = await import(path.join(ROOT, 'server/teharness-server.mjs'));
  const { healthyResources } = await import(path.join(ROOT, 'tests/fixture-resources.mjs'));
  const browserCalls = [];
  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub-state'),
    attachConnectors: true, enableFleetHub: false, readResources: healthyResources, browserObservationIntervalMs: 60,
    localLlmUrl: 'http://127.0.0.1:1', apiUrl: 'http://127.0.0.1:1', teciApiEnabled: false, probeVersionsOnStart: false,
    detectCliOnPath: bin => ({ bin, installed: true, location: '/fixture/' + bin }),
    connectConfig: { brokerUrl: 'http://127.0.0.1:' + broker.address().port, tokenFile, localName: 'HUB-LAPTOP' },
    spawnImpl: (command, args, options) => engine(command, args, options),
    runImpl: async () => ({ outcome: 'SUCCESS', exitCode: 0, stdout: ['teharness-probe-v1', 'home=/srv/dev', 'cli=claude', 'cli=codex',
      'cli=grok', 'cli=agy', 'folder=yes', 'end=teharness-probe-v1'].join('\n'), stderr: '' }),
    async signInBrowser(flow) {
      browserCalls.push({ site: flow.site, account: flow.account || null, cardId: flow.cardId });
      return { state: 'signed_in', cardId: flow.cardId, account: flow.account || 'unidentified', url: flow.url };
    },
  });
  const { url } = await hub.listen();
  t.after(async () => {
    await hub.close().catch(() => {});
    for (const s of streams) { try { s.end(); } catch {} }
    broker.closeAllConnections?.();
    await new Promise(resolve => broker.close(resolve));
  });
  const H = { 'content-type': 'application/json', origin: url, connection: 'close' };
  const post = async (route, body, headers = H) => {
    const r = await fetch(new URL(route, url), { method: 'POST', headers, body: JSON.stringify(body) });
    let json = {}; try { json = await r.json(); } catch {}
    return { status: r.status, body: json };
  };
  const getLead = async id => (await (await fetch(new URL('/api/leads/' + id, url), { headers: { connection: 'close' } })).json()).lead;
  const settle = async (id, ms = 6000) => {
    const end = Date.now() + ms;
    let lead;
    while (Date.now() < end) {
      lead = await getLead(id);
      const last = lead.messages.at(-1);
      const browsing = lead.signInWorkflow?.phase === 'browser' || lead.messages.some(m => m.localSignIn && m.turnStatus === 'working');
      if (lead.status !== 'working' && !(lead.queue?.count || lead.queue?.length) && !last?.streaming && !browsing) return lead;
      await delay(60);
    }
    return lead;
  };

  // A model turn is done when its engine was called and its reply message has finished.
  const turnDone = async (id, before, replyId, ms = 8000) => {
    const end = Date.now() + ms;
    let lead;
    while (Date.now() < end) {
      lead = await getLead(id);
      const msg = replyId ? lead.messages.find(m => m.id === replyId) : lead.messages.at(-1);
      if (modelCalls() > before && msg && !msg.streaming && msg.turnStatus !== 'working' && lead.status !== 'working') return settle(id);
      await delay(60);
    }
    return lead;
  };

  await post('/api/settings', { fleetMode: 'off' });
  const custom = await post('/api/telogins', { action: 'add_custom_provider', id: 'cp-link-cli', kind: 'custom-cli', label: 'Link CLI',
    command: process.execPath, argsTemplate: ['-e', customScript, '{prompt}'], model: 'link-echo' });
  assert.equal(custom.status, 200, 'custom CLI registered: ' + JSON.stringify(custom.body).slice(0, 200));
  const store = await post('/api/computers', { action: 'upsert', name: 'Build Box', sshTarget: 'buildbox', folder: '/srv/dev/repo', probe: true });
  const storeId = store.body?.computer?.id;
  assert.ok(storeId, 'store computer registered: ' + JSON.stringify(store.body).slice(0, 200));
  const computerIds = { local: 'local', store: storeId, ...PAIRS };
  const workspaceFor = {};
  for (const kind of COMPUTERS.filter(k => k !== 'local')) {
    const id = 'ws-' + kind;
    const ws = await post('/api/workspaces', { action: 'upsert', id, name: 'Matrix ' + kind, computerId: computerIds[kind],
      ...(kind === 'store' ? { path: '/srv/dev/repo' } : {}), computers: [{ computerId: computerIds[kind], allowWorkers: true }],
      isolationMode: 'standard', knowledgeMode: 'host', isolatedVault: false });
    assert.equal(ws.status < 300, true, 'workspace ' + kind + ': ' + JSON.stringify(ws.body).slice(0, 200));
    workspaceFor[kind] = id;
  }
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });

  const leads = [];
  const refused = [];
  for (const computer of COMPUTERS) {
    for (const provider of PROVIDERS) {
      const body = { name: provider + '@' + computer, provider, mode: 'ACT', computerId: computerIds[computer],
        ...(provider === 'codex' ? { model: 'gpt-6.2-astra', effort: 'xhigh' } : {}),
        ...(provider === 'custom' ? { customProviderId: 'cp-link-cli' } : {}),
        ...(computer === 'local' ? { workspace: work } : { workspaceId: workspaceFor[computer] }) };
      const r = await post('/api/leads', body);
      if (r.body?.lead?.id) leads.push({ id: r.body.lead.id, provider, computer, remote: computer !== 'local' });
      else refused.push(provider + '@' + computer + ': ' + r.status + ' ' + (r.body?.error || r.body?.message || ''));
    }
  }
  // Every provider runs locally, and every computer kind hosts the built-in providers it advertises.
  for (const provider of PROVIDERS) assert.ok(leads.some(l => l.provider === provider && l.computer === 'local'), provider + ' local lead: ' + refused.join('; '));
  for (const computer of COMPUTERS) for (const provider of ['claude', 'codex']) {
    assert.ok(leads.some(l => l.provider === provider && l.computer === computer), provider + '@' + computer + ' lead: ' + refused.join('; '));
  }

  const failures = [];
  const results = [];
  const fail = (lead, label, why) => { failures.push(lead.provider + '@' + lead.computer + ' · ' + label + ' · ' + why); };
  // One /sign-in input: the card must be in this very response, from the hub, with no model call.
  async function signIn(lead, text, label, expect = {}) {
    const calls = modelCalls();
    const res = await post('/api/leads/' + lead.id + '/message', { text, mode: expect.mode || 'ACT', effort: expect.effort,
      requestId: 'rq-' + Math.random().toString(16).slice(2) });
    const card = res.body?.assistantMsg?.signInCard;
    const row = { lead: lead.provider + '@' + lead.computer, label, status: res.status, kind: card?.kind || null };
    results.push(row);
    if (res.status !== 200 || !res.body?.ok) return fail(lead, label, 'HTTP ' + res.status + ' ' + (res.body?.message || res.body?.error || ''));
    if (modelCalls() !== calls) return fail(lead, label, 'a model turn answered /sign-in');
    if (!card || !['tevault', 'computer', 'site'].includes(card.kind)) return fail(lead, label, 'no card: ' + String(res.body.assistantMsg?.text || '').slice(0, 120));
    if (LOOP.test(res.body.assistantMsg.text || '')) return fail(lead, label, 'loop sentence: ' + res.body.assistantMsg.text);
    if (/\u258F/.test(res.body.userMsg?.text || '')) return fail(lead, label, 'cursor glyph kept in the chat');
    if (Object.keys(card).some(key => CREDENTIAL_KEYS.test(key)) || (card.accounts || []).some(a => Object.keys(a).some(key => CREDENTIAL_KEYS.test(key))))
      return fail(lead, label, 'card carries a credential-shaped field');
    if (lead.remote && (card.host !== 'hub' || !/hub computer/i.test(card.note || ''))) return fail(lead, label, 'remote card does not say it opened on the hub computer');
    if (expect.kind && card.kind !== expect.kind) return fail(lead, label, 'card ' + card.kind + ' instead of ' + expect.kind);
    if (expect.site && card.site !== expect.site) return fail(lead, label, 'site ' + card.site + ' instead of ' + expect.site);
    if (expect.account !== undefined && (card.account || null) !== expect.account) return fail(lead, label, 'account ' + card.account + ' instead of ' + expect.account);
    if (expect.choose && !(card.choose && card.accounts?.length === 2)) return fail(lead, label, 'two accounts were not offered as a choice');
    if (expect.candidates && !expect.candidates.every(site => card.candidates?.some(c => c.site === site)))
      return fail(lead, label, 'site card candidates ' + JSON.stringify(card.candidates));
    return card;
  }

  for (const lead of leads) {
    if (failures.length > 60) break;
    if (process.env.SIGNIN_MATRIX_ONLY && process.env.SIGNIN_MATRIX_ONLY !== lead.provider + '@' + lead.computer) continue;
    await signIn(lead, '/sign-in', 'bare, nothing pending', { kind: 'site', candidates: ['login.example.test', 'session.example.test', 'two.example.test'] });
    await settle(lead.id);
    await signIn(lead, '/sign-in session.example.test', 'TEVault has a session', { kind: 'tevault', site: 'session.example.test', account: 'owner@example.com' });
    await settle(lead.id);
    await signIn(lead, '/sign-in https://login.example.test/account', 'URL, TEVault has only a login', { kind: 'tevault', site: 'login.example.test', account: 'owner@example.com' });
    await settle(lead.id);
    await signIn(lead, '/sign-in two.example.test', 'TEVault has two accounts', { kind: 'tevault', site: 'two.example.test', account: null, choose: true });
    await signIn(lead, '/sign-in https://two.example.test/ as business@example.com', 'account chosen on the card', { kind: 'tevault', account: 'business@example.com' });
    await settle(lead.id);
    await signIn(lead, '/sign-in none.example.test', 'TEVault has nothing', { kind: 'computer', site: 'none.example.test' });
    await settle(lead.id);
    await signIn(lead, '/sign-in locked.example.test', 'TEVault cannot be read');
    await settle(lead.id);
    const reset = await signIn(lead, '/reset-password', '/reset-password with no site', { kind: 'site' });
    if (reset && reset.command !== '/reset-password') fail(lead, '/reset-password with no site', 'card is not a password-recovery card');
    await settle(lead.id);
    // Model-turn cases below need a turn that runs; store (SSH) turns are queued in this fixture.
    if (lead.computer === 'store') continue;
    // D256/D261: natural-language `/sign-in [USER PROMPT]` (including U+258F caret) routes to the
    // frontier lead and NEVER dumps a static website-list card (`kind: 'site'`).
    setReply(DIRECTIVE);
    const wpBefore = modelCalls();
    const wpRes = await post('/api/leads/' + lead.id + '/message', { text: INCIDENT_1, mode: 'ACT' });
    if (wpRes.status >= 300) { fail(lead, 'workflow prompt with U+258F', 'HTTP ' + wpRes.status); setReply(); continue; }
    if (wpRes.body?.assistantMsg?.signInCard?.kind === 'site') fail(lead, 'workflow prompt with U+258F', 'dumped static website-list card instead of routing to frontier lead');
    const wpDone = await turnDone(lead.id, wpBefore, wpRes.body?.assistantMsg?.id, 20000);
    setReply();
    const wpUser = wpDone.messages.find(m => m.id === wpRes.body?.userId) || wpDone.messages.find(m => m.role === 'user' && /npm release/.test(m.text || ''));
    if (wpUser && /\u258F/.test(wpUser.text || '')) fail(lead, 'workflow prompt with U+258F', 'cursor glyph kept in chat');
    const wpDeadline = Date.now() + 20000;
    while (Date.now() < wpDeadline) {
      const cur = await getLead(lead.id);
      const signedNpm = cur.messages.some(m => m.localSignIn && m.browserSignIn?.state === 'signed_in' && /npmjs\.com/i.test(m.signInCard?.site || m.text || ''));
      if (signedNpm && cur.status !== 'working' && !(cur.queue || []).length && !cur.messages.some(m => m.localSignIn && m.turnStatus === 'working')) break;
      await delay(50);
    }
    // A model turn that ends on a sign-in blocker: the hub shows the card for that site itself.
    setReply(DIRECTIVE);
    const before = modelCalls();
    const plain = await post('/api/leads/' + lead.id + '/message', { text: 'get the npm release out', mode: 'ACT' });
    if (plain.status >= 300) { fail(lead, 'blocker turn', 'HTTP ' + plain.status); setReply(); continue; }
    let blocked = await turnDone(lead.id, before, plain.body?.assistantMsg?.id, 20000);
    const replyId = plain.body?.assistantMsg?.id;
    const pick = l => (replyId && l.messages.find(m => m.id === replyId)) || l.messages.at(-1);
    for (let i = 0; i < 40 && !pick(blocked)?.signInCard?.accounts; i++) { await delay(50); blocked = await getLead(lead.id); }
    setReply();
    const blockerMsg = pick(blocked);
    if (blockerMsg?.signInBlocker?.site !== 'www.npmjs.com') fail(lead, 'blocker turn', 'no blocker recorded: ' + JSON.stringify(blocked.messages.slice(-2).map(m => ({ role: m.role, text: String(m.text || '').slice(0, 160), turnStatus: m.turnStatus, answerSource: m.answerSource, error: m.error }))) + ' replyId=' + replyId + ' status=' + plain.status + ' lead=' + blocked.status + ' queue=' + JSON.stringify(blocked.queue) + ' calls=' + before + '->' + modelCalls() + ' custom=' + customCalls());
    else if (LOOP.test(blockerMsg.text || '')) fail(lead, 'blocker turn', 'loop sentence: ' + blockerMsg.text);
    else if (!['tevault', 'computer'].includes(blockerMsg.signInCard?.kind) || blockerMsg.signInCard.site !== 'www.npmjs.com')
      fail(lead, 'blocker turn', 'waiting-for-sign-in has no card for its site: ' + JSON.stringify(blockerMsg.signInCard || null));
    // Bare /sign-in with U+258F after a pending blocker: instant hub card for the blocker site!
    await signIn(lead, '/sign-in\u258F', 'bare with U+258F after blocker', { kind: 'tevault', site: 'www.npmjs.com' });
    await settle(lead.id);
    // Explicit single-site /sign-in in Ask mode still gets an instant hub card!
    await signIn(lead, '/sign-in session.example.test', 'explicit site in Ask mode', { mode: 'READ', kind: 'tevault', site: 'session.example.test', account: 'owner@example.com' });
    await settle(lead.id);
    // While the lead is busy with a model turn, /sign-in is still answered at once with a card.
    setReply(LINK, 1500);
    const busyBefore = modelCalls();
    const busyTurn = await post('/api/leads/' + lead.id + '/message', { text: 'check the build', mode: 'ACT' });
    // The model has the turn in hand (its call is counted) before /sign-in is sent.
    for (let i = 0; i < 200 && modelCalls() === busyBefore; i++) await delay(15);
    if (busyTurn.status >= 300) fail(lead, 'busy turn', 'HTTP ' + busyTurn.status);
    await signIn(lead, '/sign-in login.example.test', 'while busy', { kind: 'tevault', site: 'login.example.test' });
    setReply();
    await settle(lead.id, 8000);
  }
  // Every Fleet mode and effort: /sign-in is still answered by the hub card, on local and paired leads.
  for (const fleetMode of process.env.SIGNIN_MATRIX_ONLY ? [] : ['native', 'standard', 'efficient-fast', 'max-ship']) {
    const set = await post('/api/settings', { fleetMode });
    if (set.status >= 300) { failures.push('fleet ' + fleetMode + ' · settings HTTP ' + set.status); continue; }
    for (const pick of ['codex@local', 'custom@local', 'claude@pair-linux', 'grok@pair-windows']) {
      const lead = leads.find(l => l.provider + '@' + l.computer === pick);
      if (!lead) continue;
      for (const effort of ['low', 'xhigh']) {
        await signIn(lead, '/sign-in session.example.test', 'Fleet ' + fleetMode + ', effort ' + effort,
          { kind: 'tevault', site: 'session.example.test', account: 'owner@example.com', effort });
        await settle(lead.id);
      }
      await signIn(lead, '/sign-in login.example.test', 'Fleet ' + fleetMode + ', explicit site', { kind: 'tevault', site: 'login.example.test', account: 'owner@example.com' });
      await settle(lead.id);
    }
  }
  await post('/api/settings', { fleetMode: 'off' });
  if (process.env.SIGNIN_MATRIX_OUT) {
    const dump = process.env.SIGNIN_MATRIX_ONLY ? await getLead(leads.find(l => l.provider + '@' + l.computer === process.env.SIGNIN_MATRIX_ONLY).id) : null;
    fs.writeFileSync(process.env.SIGNIN_MATRIX_OUT, JSON.stringify({ leads, refused, results, failures, dump }, null, 2));
  }
  const activeMatrixLeadCount = process.env.SIGNIN_MATRIX_ONLY ? 1 : leads.length;
  assert.ok(results.length >= activeMatrixLeadCount * 9 || failures.length > 60, 'matrix ran: ' + results.length + ' inputs');
  assert.deepEqual(failures, [], failures.length + ' failures across ' + results.length + ' /sign-in inputs:\n' + failures.slice(0, 40).join('\n'));
  // TEVault was only asked for names and kinds.
  const vaultTools = new Set(fs.readFileSync(vaultLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).name));
  assert.deepEqual([...vaultTools], ['vault_list']);
  assert.ok(browserCalls.length > 0, 'the hub opened its own sign-in browser');
});

test('sign-in commands stay local-operator only, and a cursor glyph cannot slip past the check', async t => {
  const dir = fs.mkdtempSync(path.join(tmp, 'guard-'));
  const { createHarnessServer } = await import(path.join(ROOT, 'server/teharness-server.mjs'));
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(dir, 'state'),
    enableFleetHub: false, localLlmUrl: 'http://127.0.0.1:1', apiUrl: 'http://127.0.0.1:1', teciApiEnabled: false, probeVersionsOnStart: false,
    detectCliOnPath: bin => ({ bin, installed: true, location: '/fixture/' + bin }), spawnImpl: (c, a, o) => engine(c, a, o),
    async signInBrowser(flow) { return { state: 'signed_in', cardId: flow.cardId, account: flow.account || 'unidentified', url: flow.url }; } });
  const { url } = await hub.listen();
  t.after(() => hub.close());
  const lead = (await (await fetch(new URL('/api/leads', url), { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'guard', provider: 'codex', mode: 'ACT', workspace: dir }) })).json()).lead;
  const send = async (text, headers = {}) => (await fetch(new URL('/api/leads/' + lead.id + '/message', url), {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ text }) })).status;
  const calls = modelCalls();
  for (const text of ['/sign-in login.example.test', '/sign-in\u258F', '/sign-in we need to get the npm release out\u258F', '/reset-password\u258F', 'log in\u200B']) {
    assert.equal(await send(text, { origin: 'https://evil.example' }), 403, 'cross-site ' + JSON.stringify(text));
    assert.equal(await send(text, { 'sec-fetch-site': 'cross-site' }), 403, 'cross-site fetch ' + JSON.stringify(text));
    assert.equal(await send(text, { 'x-forwarded-for': '203.0.113.9' }), 403, 'proxied remote ' + JSON.stringify(text));
  }
  const broadcast = await fetch(new URL('/api/broadcast', url), { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/sign-in\u258F' }) });
  assert.equal(broadcast.status, 400, 'a cursor glyph does not turn /sign-in into a broadcast prompt');
  assert.equal(modelCalls(), calls, 'no refused sign-in reached a model');
});

test('a custom CLI lead that ends on a sign-in blocker, or is busy, still gets the hub card', { timeout: 120000 }, async t => {
  const dir = fs.mkdtempSync(path.join(tmp, 'custom-'));
  const { createHarnessServer } = await import(path.join(ROOT, 'server/teharness-server.mjs'));
  const { healthyResources } = await import(path.join(ROOT, 'tests/fixture-resources.mjs'));
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(dir, 'state'),
    enableFleetHub: false, readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1', apiUrl: 'http://127.0.0.1:1', teciApiEnabled: false, probeVersionsOnStart: false,
    detectCliOnPath: bin => ({ bin, installed: true, location: '/fixture/' + bin }), spawnImpl: (c, a, o) => engine(c, a, o),
    async signInBrowser(flow) { return { state: 'signed_in', cardId: flow.cardId, account: flow.account || 'unidentified', url: flow.url }; } });
  const { url } = await hub.listen();
  t.after(() => hub.close());
  const post = async (route, body) => {
    const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const getLead = async id => (await (await fetch(new URL('/api/leads/' + id, url))).json()).lead;
  assert.equal((await post('/api/telogins', { action: 'add_custom_provider', id: 'cp-link-cli', kind: 'custom-cli', label: 'Link CLI',
    command: process.execPath, argsTemplate: ['-e', customScript, '{prompt}'], model: 'link-echo' })).status, 200);
  const lead = (await post('/api/leads', { name: 'custom', provider: 'custom', customProviderId: 'cp-link-cli', mode: 'ACT', workspace: dir })).body.lead;
  const route = '/api/leads/' + lead.id + '/message';
  const waitFor = async (check, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const value = await check(); if (value) return value; await delay(60); }
    return null;
  };

  setReply(DIRECTIVE);
  const before = customCalls();
  const turn = await post(route, { text: 'get the npm release out', mode: 'ACT' });
  assert.ok(turn.status < 300, 'turn accepted');
  const blocked = await waitFor(async () => {
    const st = await getLead(lead.id);
    const msg = st.messages.find(m => m.id === turn.body.assistantMsg?.id) || st.messages.at(-1);
    return customCalls() > before && msg?.signInCard?.accounts && msg;
  });
  setReply();
  if (!blocked) {
    const st = await getLead(lead.id);
    assert.fail('the blocker turn finished with no card: custom calls ' + before + '->' + customCalls() + ' status ' + turn.status + ' lead ' + st.status + ' ' +
      JSON.stringify({ text: st.messages.at(-1)?.text, card: st.messages.at(-1)?.signInCard || null }).slice(0, 600));
  }
  assert.equal(blocked.signInBlocker?.site, 'www.npmjs.com');
  assert.doesNotMatch(blocked.text, LOOP);
  assert.equal(blocked.signInCard.kind, 'tevault');
  assert.equal(blocked.signInCard.site, 'www.npmjs.com');

  const calls = customCalls();
  const after = await post(route, { text: '/sign-in' });
  assert.equal(after.status, 200);
  assert.equal(after.body.assistantMsg.signInCard?.kind, 'tevault');
  assert.equal(after.body.assistantMsg.signInCard.site, 'www.npmjs.com');
  assert.equal(customCalls(), calls, 'no model turn answered bare /sign-in with pending blocker');
  await waitFor(async () => !(await getLead(lead.id)).messages.some(m => m.localSignIn && m.turnStatus === 'working'));

  setReply(LINK, 1500);
  const busyBefore = customCalls();
  const busy = await post(route, { text: 'check the build', mode: 'ACT' });
  assert.ok(busy.status < 300);
  assert.ok(await waitFor(() => customCalls() > busyBefore), 'the custom CLI has the turn');
  const signIn = await post(route, { text: '/sign-in login.example.test' });
  setReply();
  assert.equal(signIn.status, 200);
  assert.equal(signIn.body.assistantMsg.signInCard?.kind, 'tevault');
  assert.equal(signIn.body.assistantMsg.signInCard.account, 'owner@example.com');
  assert.doesNotMatch(signIn.body.assistantMsg.text, LOOP);
  await waitFor(async () => (await getLead(lead.id)).status !== 'working');
});

test('when this hub cannot open the sign-in browser, the card says so and offers a retry', { timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(tmp, 'nobrowser-'));
  // No python3 on PATH: `teharness computer prepare` cannot open the Computer card on this hub (as on a hub
  // without the desktop stack). The private runtime dir (with its bus) stays in place.
  const searchPath = process.env.PATH;
  process.env.PATH = fs.mkdtempSync(path.join(tmp, 'nopath-'));
  t.after(() => { process.env.PATH = searchPath; });
  const browserCalls = [];
  const { createHarnessServer } = await import(path.join(ROOT, 'server/teharness-server.mjs'));
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(dir, 'state'),
    enableFleetHub: false, localLlmUrl: 'http://127.0.0.1:1', apiUrl: 'http://127.0.0.1:1', teciApiEnabled: false, probeVersionsOnStart: false,
    detectCliOnPath: bin => ({ bin, installed: true, location: '/fixture/' + bin }), spawnImpl: (c, a, o) => engine(c, a, o),
    async signInBrowser(flow) { browserCalls.push(flow.site); return { state: 'signed_in', cardId: flow.cardId, account: flow.account || 'unidentified', url: flow.url }; } });
  const { url } = await hub.listen();
  t.after(() => hub.close());
  const lead = (await (await fetch(new URL('/api/leads', url), { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'nobrowser', provider: 'codex', mode: 'ACT', workspace: dir }) })).json()).lead;
  const calls = modelCalls();
  for (const [text, kind] of [['/sign-in none.example.test', 'computer'], ['/sign-in session.example.test', 'tevault']]) {
    const res = await fetch(new URL('/api/leads/' + lead.id + '/message', url), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }) });
    const body = await res.json();
    assert.equal(res.status, 200, text);
    const card = body.assistantMsg.signInCard;
    assert.equal(card?.kind, kind, text + ': ' + JSON.stringify(card));
    assert.equal(card.unavailable, true, text);
    assert.match(body.assistantMsg.text, /could not open on this computer/);
    assert.doesNotMatch(body.assistantMsg.text, LOOP);
  }
  assert.equal(modelCalls(), calls, 'no model turn answered /sign-in');
  assert.deepEqual(browserCalls, [], 'no browser was started without a Computer card');
});

test('S1 & S3 regressions: closed/unavailable lead refuses /sign-in without mutating state, and preview mode returns a safe card without touching TEVault or browser', { timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(tmp, 's1-s3-'));
  const browserCalls = [];
  const { createHarnessServer } = await import(path.join(ROOT, 'server/teharness-server.mjs'));

  const liveHub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(dir, 'live-state'),
    enableFleetHub: false, localLlmUrl: 'http://127.0.0.1:1', apiUrl: 'http://127.0.0.1:1',
    teciApiEnabled: false, probeVersionsOnStart: false,
    detectCliOnPath: bin => ({ bin, installed: true, location: '/fixture/' + bin }),
    spawnImpl: (c, a, o) => engine(c, a, o),
    async signInBrowser(flow) { browserCalls.push(flow.site); return { state: 'signed_in', cardId: flow.cardId, account: 'owner', url: flow.url }; },
  });
  const { url: liveUrl } = await liveHub.listen();
  t.after(() => liveHub.close());
  const spawned = (await (await fetch(new URL('/api/leads', liveUrl), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 's1-lead', provider: 'codex', mode: 'ACT', workspace: dir }),
  })).json()).lead;
  const delRes = await fetch(new URL('/api/leads/' + spawned.id, liveUrl), { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  const closedSignIn = await fetch(new URL('/api/leads/' + spawned.id + '/message', liveUrl), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/sign-in login.example.test' }),
  });
  assert.ok(closedSignIn.status >= 400 && closedSignIn.status < 500, `closed lead must return 4xx, got ${closedSignIn.status}`);
  assert.deepEqual(browserCalls, [], 'closed lead must not open browser');

  const previewHub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'preview', stateDir: path.join(dir, 'preview-state'),
    enableFleetHub: false, localLlmUrl: 'http://127.0.0.1:1', apiUrl: 'http://127.0.0.1:1',
    teciApiEnabled: false, probeVersionsOnStart: false,
    async signInBrowser(flow) { browserCalls.push(flow.site); return { state: 'signed_in', cardId: flow.cardId, account: 'owner', url: flow.url }; },
  });
  const { url: previewUrl } = await previewHub.listen();
  t.after(() => previewHub.close());
  const stateJson = await (await fetch(new URL('/api/state', previewUrl))).json();
  const previewLead = stateJson.leads[0];
  assert.ok(previewLead, 'preview hub must have a lead');
  const prevRes = await fetch(new URL('/api/leads/' + previewLead.id + '/message', previewUrl), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '/sign-in login.example.test' }),
  });
  const prevBody = await prevRes.json();
  assert.equal(prevRes.status, 200, JSON.stringify(prevBody));
  assert.equal(prevBody.assistantMsg?.signInCard?.kind, 'site', JSON.stringify(prevBody.assistantMsg?.signInCard));
  assert.match(String(prevBody.assistantMsg?.signInCard?.note || ''), /live mode/i);
  assert.deepEqual(browserCalls, [], 'preview mode must never launch signInBrowser');
});
