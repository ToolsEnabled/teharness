import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { advanceWebsitePasswordReset, advanceWebsiteSignIn, authenticatedDestination, browserSignInResult, buildSignInWorkflowPrompt, classifySignInMessage, currentWebsiteContext, prepareAssistedSignIn, sameSiteOrigin, websiteAccessCommand } from '../server/lib/website-sign-in.mjs';
import { exactSiteAccounts, vaultResponse } from '../server/lib/vault-ui.mjs';
import { opaqueOAuthHandle } from '../server/vendor/connectors/tevault/src/oauth-connect.js';
import { createVault } from '../server/vendor/connectors/tevault/src/vault.js';
import { resolveWorkspaceVault } from '../server/lib/workspace-vault.mjs';
import { healthyResources } from './fixture-resources.mjs';

async function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-in-'));
  const bus = net.createServer();
  await new Promise(resolve => bus.listen(path.join(tmp, 'bus'), resolve));
  const old = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(TEAA_VAULT_|TEVAULT_|TEHARNESS_(TEVAULT_BIN|OWNER_WORKSPACE_ID|SIGN_IN_CONNECTOR_WORKSPACE_ID))/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: tmp, XDG_RUNTIME_DIR: tmp,
    TEVAULT_HOME: path.join(tmp, 'vault'), TEAA_VAULT_HOME: path.join(tmp, 'vault') });
  t.after(async () => {
    await new Promise(resolve => bus.close(resolve));
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

function provider(replies, prompts) {
  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
  child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
  child.stdin.on('data', buf => {
    prompts.push(buf.toString());
    child.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: replies.shift() || 'Finished fixture task.' }) + '\n');
  });
  return child;
}

// Exercise a successful real bundled save with only the opaque readback confirmation withheld.
function vaultWithoutReadback(tmp) {
  const wrapper = path.join(tmp, 'vault-no-readback.cjs');
  const bundled = path.resolve('server/vendor/connectors/tevault/bin/tevault.js');
  fs.writeFileSync(wrapper, [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "const { execFileSync } = require('node:child_process');",
    'const replies = execFileSync(process.execPath, [' + JSON.stringify(bundled) + ", 'mcp'], { input: fs.readFileSync(0), encoding: 'utf8' });",
    'for (const line of replies.trim().split(/\\r?\\n/)) {',
    '  const packet = JSON.parse(line);',
    '  const result = packet.result?.structuredContent;',
    '  if (result?.saved === true && result.readback === true) {',
    '    fs.writeFileSync(' + JSON.stringify(path.join(tmp, 'readback-withheld')) + ", '1');",
    '    delete result.readback;',
    '    packet.result.content = [{ type: "text", text: JSON.stringify(result) }];',
    '  }',
    '  console.log(JSON.stringify(packet));',
    '}',
  ].join('\n'), { mode: 0o700 });
  return wrapper;
}

function simulatedOAuthVault(tmp) {
  const program = path.join(tmp, 'simulated-oauth-vault.cjs');
  const mode = path.join(tmp, 'mode'), log = path.join(tmp, 'calls');
  fs.writeFileSync(mode, 'challenge');
  fs.writeFileSync(log, '');
  fs.writeFileSync(program, `#!${process.execPath}
const fs = require('node:fs');
const packets = fs.readFileSync(0, 'utf8').trim().split('\\n').map(JSON.parse);
const call = packets.find(packet => packet.id === 2).params;
console.log(JSON.stringify({ id: 1, result: { serverInfo: { name: 'tevault' } } }));
if (call.name === 'vault_list') {
  console.log(JSON.stringify({ id: 2, result: { structuredContent: {
    ok: true, code: 'VAULT_NAMES_READ', readable: true, requested_site: call.arguments.site, sites: [],
  } } }));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + '\\n');
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
const user = { login: mode === 'wrong-account' ? 'other' : 'sample-user', id: mode === 'missing-id' ? null : 21,
  html_url: mode === 'wrong-destination' ? 'https://github.com/other' : 'https://github.com/sample-user' };
const receipt = { ok: mode !== 'unavailable', code: 'OK', site: mode === 'wrong-origin' ? 'other.test' : 'api.githubcopilot.com',
  http_status: mode === 'challenge' ? 401 : 200, secret_exposed: false,
  handle: mode === 'wrong-handle' ? 'different' : call.arguments.handle,
  mcp_result: { isError: mode === 'tool-error', content: [{ type: 'text', text: JSON.stringify(user) }] } };
console.log(JSON.stringify({ id: 2, result: { structuredContent: receipt } }));
`, { mode: 0o700 });
  process.env.TEHARNESS_TEVAULT_BIN = program;
  return { set: value => fs.writeFileSync(mode, value),
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) };
}

test('ordinary Firefox /sign-in and standalone /reset-password preserve tasks across restart, enforce consent and TEVault readback', async t => {
  const tmp = await fixture(t);
  const prompts = [];
  const original = 'Open the pending Cloudflare DNS zone for toolsenabled.net.';
  const site = 'dash.cloudflare.com';
  const account = 'owner@example.com';
  const replies = ['Sign-in blocked.\n[TEHarness sign-in: ' + site + ']'];
  let hub, url;
  async function start() {
    hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', attachConnectors: true,
      stateDir: path.join(tmp, 'hub'), readResources: healthyResources,
      detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
      spawnImpl: () => provider(replies, prompts) });
    ({ url } = await hub.listen());
  }
  await start();
  try {
    const post = async (route, body, headers = {}) => {
      const res = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: res.status, ...await res.json() };
    };
    const { lead } = await post('/api/leads', { name: 'Email lead', provider: 'claude', workspace: tmp });
    const route = '/api/leads/' + lead.id + '/message';
    const send = (text, extra) => post(route, { text, ...extra });
    const snapshot = async () => (await (await fetch(new URL('/api/state', url))).json()).leads.find(item => item.id === lead.id);

    // 1. Ordinary request hits sign-in blocker; no computer-card clutter on normal prompt.
    await send(original);
    for (let i = 0; i < 150 && !(await snapshot()).messages.at(-1)?.signInBlocker; ++i) await delay(30);
    const blocked = (await snapshot()).messages.at(-1);
    assert.equal(blocked.signInBlocker.site, site);
    assert.equal(blocked.contract.status, 'waiting-for-sign-in');
    assert.equal(blocked.contract.checks.at(-1).pass, false);
    assert.equal(blocked.steps.at(-1).status, 'pending');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /tevault-card/);
    assert.doesNotMatch(prompts[0], /teharness computer prepare with the HTTPS URL/);

    // 2. Local operator guard and broadcast rejection for both commands.
    assert.equal((await post(route, { text: '/sign-in' }, { 'x-forwarded-for': '127.0.0.1' })).status, 403);
    assert.equal((await post(route, { text: '/reset-password' }, { 'x-forwarded-for': '127.0.0.1' })).status, 403);
    assert.equal((await post('/api/broadcast', { text: '/sign-in' })).status, 400);
    assert.equal((await post('/api/broadcast', { text: '/reset-password' })).status, 400);

    assert.equal((await post(route, { text: 'sign me in to github', mode: 'ACT' }, { 'x-forwarded-for': '127.0.0.1' })).status, 403);
    assert.equal((await post('/api/broadcast', { text: 'reset my password for example.test' })).status, 400);

    // 3. Bare /reset-password inherits pending blocker site, prepares ordinary Firefox card in identify phase (no TEVault entry yet).
    const unsafeReset = await send('/reset-password https://dash.cloudflare.com/forgot?token=secret-tok');
    // Owner 2026-12-05: never an instruction to type the command again; the site card offers the bare host.
    assert.doesNotMatch(unsafeReset.assistantMsg.text, /Use \/reset-password|Enter \//);
    assert.equal(unsafeReset.assistantMsg.signInCard.kind, 'site');
    assert.equal(unsafeReset.assistantMsg.signInCard.command, '/reset-password');
    assert.ok(unsafeReset.assistantMsg.signInCard.candidates.some(c => c.site === 'dash.cloudflare.com'));
    assert.doesNotMatch(JSON.stringify(await snapshot()), /secret-tok/);

    const bareReset = await send('/reset-password', { requestId: 'bare-reset-1' });
    assert.equal(bareReset.status, 200);
    assert.equal(bareReset.userMsg.text, '/reset-password');
    assert.match(bareReset.assistantMsg.text, /\[TEHarness computer: [a-f0-9]{32}\]/);
    assert.deepEqual(bareReset.assistantMsg.signInBlocker, blocked.signInBlocker);
    assert.equal((await send('/reset-password', { requestId: 'bare-reset-1' })).replayed, true);
    let rflow = (await snapshot()).resetPasswordWorkflow;
    assert.equal(rflow.phase, 'identify');
    assert.equal(rflow.site, site);
    assert.equal(rflow.account, null);
    assert.ok(rflow.cardId);
    assert.equal(prompts.length, 1);

    // 4. Identify account via /reset-password target -> moves to browser phase, requires opening Firefox + customer consent across restart.
    const targeted = await send('Reset my password for https://dash.cloudflare.com/forgot-password as ' + account, { mode: 'ACT' });
    assert.equal(prompts.length, 1);
    assert.equal(targeted.status, 200);
    rflow = (await snapshot()).resetPasswordWorkflow;
    assert.equal(rflow.phase, 'browser');
    assert.equal(rflow.account, account);
    assert.equal(rflow.url, 'https://dash.cloudflare.com/forgot-password');

    // Restart hub mid-reset; workflow survives and refuses confirm before Firefox opens.
    await hub.close();
    await start();
    await send('/reset-password confirm ' + rflow.id + ' ' + site + ' ' + account);
    assert.equal((await snapshot()).resetPasswordWorkflow.phase, 'browser');

    // Simulate operator opening Firefox card.
    fs.writeFileSync(path.join(tmp, 'teharness-computer', rflow.cardId, 'ready'), ':101\n');
    // Wrong site or wrong account consent must stay in browser phase.
    await send('/reset-password confirm ' + rflow.id + ' other.example ' + account);
    await send('/reset-password confirm ' + rflow.id + ' ' + site + ' wrong@example.com');
    assert.equal((await snapshot()).resetPasswordWorkflow.phase, 'browser');

    // Exact customer consent advances to save phase and attaches inline opaque TEVault login card.
    const consented = await send('/reset-password confirm ' + rflow.id + ' ' + site + ' ' + account);
    assert.equal(consented.status, 200);
    assert.equal(consented.assistantMsg.vaultLoginSite, site);
    assert.equal(consented.assistantMsg.resetPasswordId, rflow.id);
    assert.equal((await snapshot()).resetPasswordWorkflow.phase, 'save');

    // 5. Hard TEVault readback gate: withheld readback returns 503 and stays in save phase; real bundled readback advances to verify.
    const chatLogin = body => post('/api/vault/chat-login', body, { 'x-teharness-vault': '1', origin: new URL(url).origin });
    const payload = { leadId: lead.id, messageId: consented.assistantMsg.id, workspaceId: lead.workspaceId,
      site, username: account, password: 'synthetic-reset-value-32x', replace: true };
    assert.equal((await chatLogin({ ...payload, username: 'other@example.com' })).status, 409);

    process.env.TEHARNESS_TEVAULT_BIN = vaultWithoutReadback(tmp);
    assert.equal((await chatLogin(payload)).status, 503);
    assert.equal(fs.readFileSync(path.join(tmp, 'readback-withheld'), 'utf8'), '1');
    assert.equal((await snapshot()).resetPasswordWorkflow.phase, 'save');

    delete process.env.TEHARNESS_TEVAULT_BIN;
    const saved = await chatLogin(payload);
    assert.equal(saved.status, 200, JSON.stringify(saved));
    assert.equal((await snapshot()).resetPasswordWorkflow.phase, 'verify');
    assert.equal(fs.readFileSync(hub.stateFile, 'utf8').includes(payload.password), false);

    // 6. Reset verification rejects login/forgot paths and wrong accounts; accepts authenticated destination and clears reset flow.
    await send('/reset-password verified ' + rflow.id + ' https://dash.cloudflare.com/forgot-password ' + account);
    await send('/reset-password verified ' + rflow.id + ' https://dash.cloudflare.com/login ' + account);
    await send('/reset-password verified ' + rflow.id + ' https://dash.cloudflare.com/zones wrong@example.com');
    assert.equal((await snapshot()).resetPasswordWorkflow.phase, 'verify');

    const resetDone = await send('/reset-password verified ' + rflow.id + ' https://dash.cloudflare.com/zones ' + account);
    assert.equal(resetDone.status, 200);
    assert.match(resetDone.assistantMsg.text, /saved in TEVault/);
    assert.equal((await snapshot()).resetPasswordWorkflow, null);
    assert.equal(prompts.length, 1);

    // 7. The explicit /sign-in target compatibility command prepares Firefox and resumes once on operator verification.
    const started = await send('/sign-in target ' + site, { requestId: 'legacy-sign-in-1' });
    assert.equal(started.status, 200);
    assert.match(started.assistantMsg.text, /TEVault has a saved login/);
    assert.match(started.assistantMsg.text, /\[TEHarness computer: [a-f0-9]{32}\]/);
    const sflow = (await snapshot()).signInWorkflow;
    assert.equal(sflow.phase, 'browser');
    assert.equal(sflow.site, site);
    assert.equal(sflow.account, account);
    assert.equal(sflow.originalTask, original);
    assert.equal(sflow.hasLogin, true);

    // Cannot verify before Firefox opens or on auth path.
    await send('/sign-in verified ' + sflow.id + ' https://dash.cloudflare.com/zones ' + account);
    assert.equal((await snapshot()).signInWorkflow.phase, 'browser');
    fs.writeFileSync(path.join(tmp, 'teharness-computer', sflow.cardId, 'ready'), ':102\n');
    await send('/sign-in verified ' + sflow.id + ' https://dash.cloudflare.com/login ' + account);
    assert.equal((await snapshot()).signInWorkflow.phase, 'browser');

    const verified = await send('/sign-in verified ' + sflow.id + ' https://dash.cloudflare.com/zones ' + account, { requestId: 'sign-in-verify-1' });
    assert.equal(verified.status, 200);
    assert.equal((await send('/sign-in verified ' + sflow.id + ' https://dash.cloudflare.com/zones ' + account, { requestId: 'sign-in-verify-1' })).replayed, true);
    for (let i = 0; i < 150 && prompts.length < 2; ++i) await delay(30);
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes(original));
    assert.equal((await snapshot()).signInWorkflow, null);
  } finally { await hub.close(); }
});

test('official opaque OAuth connector verifies GitHub identity and rejects mismatches before resuming', async t => {
  const tmp = await fixture(t);
  const prompts = [];
  const original = 'Draft a note for the Tuesday meeting.';
  const site = 'github.com', account = 'sample-user';
  const mock = simulatedOAuthVault(tmp);
  const replies = ['Access required.\n[TEHarness sign-in: ' + site + ']'];
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', attachConnectors: true,
    stateDir: path.join(tmp, 'hub'), readResources: healthyResources,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    spawnImpl: () => provider(replies, prompts) });
  const { url } = await hub.listen();
  try {
    const post = async (route, body, headers = {}) => {
      const res = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: res.status, ...await res.json() };
    };
    const { lead } = await post('/api/leads', { name: 'GitHub lead', provider: 'claude', workspace: tmp });
    process.env.TEHARNESS_SIGN_IN_CONNECTOR_WORKSPACE_ID = lead.workspaceId;
    const route = '/api/leads/' + lead.id + '/message';
    const send = (text, extra) => post(route, { text, ...extra });
    const snapshot = async () => (await (await fetch(new URL('/api/state', url))).json()).leads.find(item => item.id === lead.id);

    await send(original);
    for (let i = 0; i < 150 && !(await snapshot()).messages.at(-1)?.signInBlocker; ++i) await delay(30);
    const startText = '/sign-in target https://' + site + '/' + account + ' as ' + account;
    const first = await send(startText, { mode: 'ACT', requestId: 'gh-begin' });
    assert.equal(first.ok, true);
    const flow = (await snapshot()).signInWorkflow;
    assert.equal(flow.originalTask, original);
    assert.equal(flow.phase, 'browser');
    assert.equal(mock.calls().length, 1);

    for (const mode of ['wrong-account', 'wrong-destination', 'wrong-handle', 'wrong-origin', 'missing-id', 'tool-error', 'unavailable']) {
      mock.set(mode);
      await send('/sign-in retry ' + flow.id);
      assert.equal((await snapshot()).signInWorkflow.phase, 'browser', mode);
      assert.equal(prompts.length, 1, mode);
    }

    mock.set('ok');
    const retry = '/sign-in retry ' + flow.id;
    assert.equal((await send(retry, { requestId: 'gh-resume' })).ok, true);
    assert.equal((await send(retry, { requestId: 'gh-resume' })).replayed, true);
    for (let i = 0; i < 150 && prompts.length < 2; ++i) await delay(30);
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes(original));
    assert.ok(prompts[1].includes(opaqueOAuthHandle('https://api.githubcopilot.com', account, ['read:user'])));
    assert.ok(prompts[1].includes('https://api.githubcopilot.com/mcp/'));
    assert.equal((await snapshot()).signInWorkflow, null);
  } finally { await hub.close(); }
});

test('natural /sign-in prompt, multi-account TEVault listing, owner policy, and isolated customer vault guards', async t => {
  const tmp = await fixture(t);
  const site = 'mail.google.com';
  const [s1] = await vaultResponse('save_login', { site, username: 'first@example.com', password: 'synthetic-1-password' });
  const [s2] = await vaultResponse('save_login', { site, username: 'second@example.com', password: 'synthetic-2-password' });
  assert.equal(s1, 200);
  assert.equal(s2, 200);

  // Natural prompt infers alias and lists saved TEVault accounts without revealing passwords.
  const ownerScope = { workspaceId: 'ws-owner', vaultDir: null, vaultScope: 'user' };
  const natural = await advanceWebsiteSignIn({ text: '/sign-in open my Gmail draft to Brian', scope: ownerScope });
  assert.equal(natural.flow.site, site);
  assert.equal(natural.flow.phase, 'target');
  assert.equal(natural.flow.originalTask, 'open my Gmail draft to Brian');
  assert.match(natural.message, /first@example\.com/);
  assert.match(natural.message, /second@example\.com/);
  assert.doesNotMatch(natural.message, /synthetic-/);

  // Owner workspace uses ready <id>; isolated workspaces NEVER bypass customer confirm even if ID matches TEHARNESS_OWNER_WORKSPACE_ID.
  process.env.TEHARNESS_OWNER_WORKSPACE_ID = 'ws-owner,encrypted-folder,microvm-luks2';
  const ownerReset = await advanceWebsitePasswordReset({ text: '/reset-password https://mail.google.com/recovery as first@example.com', scope: ownerScope });
  assert.equal(ownerReset.flow.phase, 'browser');
  fs.writeFileSync(path.join(tmp, 'teharness-computer', ownerReset.flow.cardId, 'ready'), ':103\n');
  const ownerReady = await advanceWebsitePasswordReset({ text: '/reset-password ready ' + ownerReset.flow.id, prior: ownerReset.flow, scope: ownerScope });
  assert.equal(ownerReady.flow.phase, 'save');

  for (const isolationMode of ['encrypted-folder', 'microvm-luks2']) {
    const isoScope = resolveWorkspaceVault({ stateDir: tmp, workspaceId: isolationMode, workspaces: [{ id: isolationMode, isolationMode }] });
    assert.deepEqual(await exactSiteAccounts(site, isoScope), []);
    const isoReset = await advanceWebsitePasswordReset({ text: '/reset-password https://mail.google.com/recovery as customer@example.com', scope: isoScope });
    assert.equal(isoReset.flow.phase, 'browser');
    fs.writeFileSync(path.join(tmp, 'teharness-computer', isoReset.flow.cardId, 'ready'), ':104\n');
    // ready <id> must NOT advance isolated customer workspace!
    const deniedReady = await advanceWebsitePasswordReset({ text: '/reset-password ready ' + isoReset.flow.id, prior: isoReset.flow, scope: isoScope });
    assert.equal(deniedReady.flow.phase, 'browser');
    // Explicit confirm <id> <site> <account> advances customer workspace to save.
    const confirmed = await advanceWebsitePasswordReset({ text: '/reset-password confirm ' + isoReset.flow.id + ' mail.google.com customer@example.com', prior: isoReset.flow, scope: isoScope });
    assert.equal(confirmed.flow.phase, 'save');
  }
});

test('website commands require one unambiguous instruction and HTTPS destination', () => {
  assert.equal(websiteAccessCommand('Log me into github.'), '/sign-in https://github.com/');
  assert.equal(websiteAccessCommand('Reset my password on example.test as pat'), '/reset-password target https://example.test/ as pat');
  for (const text of ['How do I sign in to github?', 'Do not sign in to github', 'sign in to github and send a message',
    'example.test', 'sign in to localhost', 'reset my password for http://example.test', 'sign in to example.test?key=value']) {
    assert.equal(websiteAccessCommand(text), null);
  }
});

test('conversational sign-in drives the local tool and resumes its blocked turn once after a browser challenge and hub restart', async t => {
  const tmp = await fixture(t);
  const site = 'dash.cloudflare.com', account = 'fixture@example.com';
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'example-synthetic-pass' }))[0], 200);
  const { spawn } = await import('node:child_process');
  const calls = [], prompts = [], toolReplies = [];
  let challenge = true, skipTool = false, hub, url;
  const original = 'Open the Cloudflare DNS dashboard.';
  async function start() {
    hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
      attachConnectors: true, readResources: healthyResources, browserObservationIntervalMs: 80,
      detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
      async signInBrowser(flow, scope, { observeOnly }) {
        calls.push({ cardId: flow.cardId, site: flow.site, workspaceId: scope.workspaceId, ownerVaultAllowed: scope.ownerVaultAllowed, observeOnly });
        if (flow.site === 'example.test') {
          return flow.hasLogin ? { cardId: flow.cardId, state: 'signed_in', account: flow.account, url: flow.url } :
            { cardId: flow.cardId, state: 'needs_person', reason: 'login_required' };
        }
        if (challenge) return { cardId: flow.cardId, state: 'needs_person', reason: 'challenge' };
        return { cardId: flow.cardId, state: 'signed_in', account, url: 'https://' + site + '/zones' };
      },
      spawnImpl(command, args, options) {
        const child = provider([], []);
        child.stdin.removeAllListeners('data');
        child.stdin.on('data', async buf => {
          const prompt = buf.toString();
          prompts.push(prompt);
          let reply = 'Finished original task.';
          if (prompts.length === 1) reply = '[TEHarness sign-in: ' + site + ']';
          if (!skipTool && prompt.includes('Use sign_in_browser now')) {
            const catalog = JSON.parse(fs.readFileSync(options.env.TEHARNESS_MCP_CONFIG, 'utf8')).mcpServers;
            assert.deepEqual(Object.keys(catalog), ['browser']);
            const proc = spawn(catalog.browser.command, catalog.browser.args, { env: { ...options.env, ...catalog.browser.env } });
            let out = '';
            proc.stdout.on('data', data => { out += data; });
            const done = new Promise(resolve => proc.once('exit', resolve));
            proc.stdin.end([1, 2].map(id => JSON.stringify({ id, jsonrpc: '2.0', method: 'tools/call',
              params: { name: 'sign_in_browser', arguments: {} } })).join('\n') + '\n');
            await done;
            toolReplies.push(...out.trim().split('\n').map(JSON.parse));
            reply = 'Signed in successfully.'; // provider prose cannot override the browser challenge
          }
          child.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: reply }) + '\n');
        });
        return child;
      },
    });
    ({ url } = await hub.listen());
  }
  await start();
  try {
    const post = async (route, body, headers = {}) => {
      const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body) }); return { status: r.status, ...await r.json() };
    };
    const { lead } = await post('/api/leads', { name: 'Browser test', provider: 'claude', workspace: tmp });
    const route = '/api/leads/' + lead.id + '/message';
    const read = async () => (await (await fetch(new URL('/api/leads/' + lead.id, url))).json()).lead;
    const until = async fn => {
      for (let i = 0; i < 300; i++) { const state = await read(); if (fn(state)) return state; await delay(30); }
      assert.fail('Missing expected state. Last reply: ' + (await read()).messages.at(-1)?.text);
    };
    await post(route, { text: original });
    await until(l => l.messages.at(-1)?.signInBlocker);
    const request = { text: '/sign-in sign me in', requestId: 'natural-blocked' };
    assert.equal((await post(route, request)).ok, true);
    assert.equal((await post(route, request)).replayed, true);
    const waiting = await until(l => l.signInWorkflow?.phase === 'waiting');
    assert.equal(waiting.signInWorkflow.site, site);
    assert.equal(waiting.signInWorkflow.originalTask, original);
    assert.equal(waiting.signInWorkflow.account, account);
    assert.match(waiting.messages.at(-1).text, /Complete the verification shown in the browser/);
    // The hub runs the card check itself: no provider turn and no MCP tool call.
    assert.equal(toolReplies.length, 0);
    assert.equal(prompts.length, 1);
    assert.equal(calls.filter(c => !c.observeOnly).length, 1);
    assert.deepEqual([...new Set(calls.map(c => c.workspaceId))], [lead.workspaceId]);
    await hub.close();
    challenge = false;
    await start();
    await until(l => l.signInWorkflow === null && l.messages.at(-1)?.text === 'Finished original task.');
    assert.equal((await post(route, request)).replayed, true);
    assert.equal(calls.filter(c => !c.observeOnly).length, 1);
    assert.equal(new Set(calls.map(c => c.cardId)).size, 1);
    assert.equal(prompts.length, 2); // original task + its single resumption; sign-in used no model turn
    assert.equal((await read()).messages.find(m => m.browserSignIn)?.browserSignIn.account, account);
    // A missing login uses the existing private vault card. Saving it binds the
    // shown account, verifies the native readback and resumes on the same tab.
    assert.equal((await post(route, { text: '/sign-in sign me in to example.test' })).ok, true);
    const needsLogin = await until(l => l.messages.at(-1)?.vaultLoginSite === 'example.test');
    const card = needsLogin.messages.at(-1);
    const payload = { leadId: lead.id, messageId: card.id, workspaceId: lead.workspaceId,
      username: 'new@example.com', password: 'opaque-fixture-login', notifyAgent: true };
    const headers = { 'x-teharness-vault': '1', origin: new URL(url).origin };
    assert.equal((await post('/api/vault/chat-login', { ...payload, workspaceId: 'another-workspace' }, headers)).status, 409);
    assert.equal((await post('/api/vault/chat-login', payload, headers)).status, 200);
    const loggedIn = await until(l => l.messages.at(-1)?.browserSignIn?.site === 'example.test');
    assert.equal(loggedIn.messages.at(-1).browserSignIn.account, payload.username);
    assert.equal(new Set(calls.filter(c => c.site === 'example.test').map(c => c.cardId)).size, 1);
    assert.equal((await post('/api/vault/chat-login', payload, headers)).status, 409);
    // A later sign-in also runs in the hub. It submits once and accepts only the
    // browser-side result; a challenge waits for the person without a model turn.
    skipTool = true;
    challenge = true;
    const before = calls.filter(c => !c.observeOnly).length;
    const beforeReplies = toolReplies.length;
    assert.equal((await post(route, { text: '/sign-in sign me in to cloudflare' })).ok, true);
    const fallback = await until(l => l.signInWorkflow?.phase === 'waiting');
    assert.equal(fallback.signInWorkflow.browserReceipt.reason, 'challenge');
    assert.match(fallback.messages.at(-1).text, /Complete the verification/);
    assert.equal(calls.filter(c => !c.observeOnly).length, before + 1);
    assert.equal(toolReplies.length, beforeReplies);
    assert.equal(calls.at(-1).ownerVaultAllowed, true);
    challenge = false;
    await until(l => l.signInWorkflow === null && l.messages.at(-1)?.browserSignIn?.site === site);
    assert.doesNotMatch(fs.readFileSync(hub.stateFile, 'utf8'), /example-synthetic-pass|opaque-fixture-login|thrun_[A-Za-z0-9_-]{43}/);
  } finally { await hub.close(); }
});

test('contextual sign-in binds the current topic and named account; an offline vault still permits checking the browser', async t => {
  const tmp = await fixture(t);
  const scope = { workspaceId: 'workspace', vaultScope: 'user', vaultDir: null };
  const user = text => ({ role: 'user', text, workspaceId: scope.workspaceId });
  const assistant = text => ({ role: 'assistant', text, workspaceId: scope.workspaceId });
  const history = [
    user('Check github.'), assistant('Finished.'),
    user('Open Cloudflare for second@example.com. Check package.json afterwards.'),
    assistant('I need to sign in.'), user('OK, go ahead.'), assistant('Ready.'),
  ];
  const context = currentWebsiteContext(history, scope.workspaceId);
  assert.doesNotMatch(context.text, /github/);
  assert.match(context.userText, /second@example.com/);
  const site = 'dash.cloudflare.com';
  for (const username of ['first@example.com', 'second@example.com']) {
    assert.equal((await vaultResponse('save_login', { site, username, password: 'synthetic-secret-test' }))[0], 200);
  }
  const prepare = args => prepareAssistedSignIn({ text: '/sign-in sign me in', scope, contextText: context.text,
    userContext: context.userText, ...args });
  const target = await prepare({});
  assert.equal(target.dispatch, true);
  assert.equal(target.flow.site, site);
  assert.equal(target.flow.account, 'second@example.com');
  assert.equal(target.flow.fillAllowed && target.flow.hasLogin, true);
  assert.equal((await prepare({ contextText: 'Inspect package.json.', userContext: '' })).dispatch, undefined);
  assert.equal((await prepare({ contextText: 'Either Cloudflare or GitHub.', userContext: '' })).dispatch, undefined);
  assert.equal(currentWebsiteContext(history, 'another-workspace').text, undefined);
  const ambiguous = await prepare({ text: '/sign-in sign me in to Cloudflare', userContext: '' });
  assert.deepEqual(ambiguous.flow.choices.sort(), ['first@example.com','second@example.com']);
  assert.doesNotMatch(ambiguous.message, /target|verified/);
  const chosen = await prepare({ text: '/sign-in first@example.com', prior: ambiguous.flow });
  assert.equal(chosen.flow.hasLogin, true);
  assert.equal(chosen.flow.account, 'first@example.com');
  process.env.TEHARNESS_TEVAULT_BIN = path.join(tmp, 'not-installed');
  const offline = await prepare({ text: '/sign-in sign me in to Cloudflare as second@example.com' });
  assert.equal(offline.dispatch, true);
  assert.equal(offline.flow.fillAllowed, false);
  assert.equal(offline.flow.hasLogin, false);
  const browser = { state: 'signed_in', cardId: offline.flow.cardId, account: offline.flow.account, url: offline.flow.url };
  assert.equal(browserSignInResult(offline.flow, browser).state, 'signed_in');
  for (const change of [{cardId:'unrelated'},{account:'other@example.com'},{url:'https://github.com/'},
    {url:offline.flow.url+'login'}, {url:offline.flow.url+'?token=private'}]) {
    assert.equal(browserSignInResult(offline.flow, {...browser, ...change}).state, 'waiting');
  }
});

test('non-default owner workspaces allow TEVault auto-fill while isolated workspaces stay fenced', async t => {
  const tmp = await fixture(t);
  const site = 'dash.cloudflare.com', account = 'owner@example.com';
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'synthetic-owner-pass' }))[0], 200);
  const seen = [];
  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
    attachConnectors: true, readResources: healthyResources,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    async signInBrowser(flow, scope) {
      seen.push({ workspaceId: scope.workspaceId, vaultScope: scope.vaultScope, ownerVaultAllowed: scope.ownerVaultAllowed });
      return { state: 'signed_in', cardId: flow.cardId, account: flow.account || account, url: flow.url };
    },
    spawnImpl: () => provider(['Signed in.'], []),
  });
  const { url } = await hub.listen();
  try {
    const post = async (route, body) => {
      const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, ...await r.json() };
    };
    const wsBiz = await post('/api/workspaces', { id: 'ws-secondary', name: 'Secondary Owner', computerId: 'local', computers: [{ computerId: 'local', allowWorkers: true }] });
    assert.equal(wsBiz.status, 200);
    const { lead: bizLead } = await post('/api/leads', { name: 'Secondary lead', provider: 'claude', workspaceId: 'ws-secondary', workspace: tmp });
    const res = await post('/api/leads/' + bizLead.id + '/message', { text: '/sign-in sign me in to cloudflare as ' + account });
    assert.equal(res.ok, true);
    for (let i = 0; i < 100 && !seen.length; i++) await delay(30);
    assert.equal(seen.length > 0, true);
    assert.equal(seen[0].workspaceId, 'ws-secondary');
    assert.equal(seen[0].vaultScope, 'user');
    assert.equal(seen[0].ownerVaultAllowed, true);
  } finally {
    await hub.close();
  }
});

test('TEVault multi-account SSO bootstrap fills SP identifier, redirects to IdP, and preserves guardOutput invariants', async t => {
  const tmp = await fixture(t);
  const vaultHome = path.join(tmp, 'sso-vault');
  const spSite = 'mail.sp.test';
  const idpSite = 'auth.idp.test';
  const idpUser = 'user1234';
  const idpPass = 'synthetic-idp-secret-999';
  const spAccount = 'user1234@example.net';

  let requireChallenge = true;
  let lastFilled = [];
  const fakeDriver = {
    name: 'fake-sso',
    async open({ cookies = [], visible = false }) {
      let curUrl = 'about:blank';
      let stage = 'init';
      const jar = [...cookies];
      return {
        display: visible ? ':91' : null,
        async goto(u) {
          curUrl = u;
          stage = 'sp_identify';
        },
        async facts() {
          if (stage === 'sp_identify') return { url: 'https://login.sp.test/identifier', hasUser: true, hasPassword: false };
          if (stage === 'idp_login') return { url: 'https://' + idpSite + '/login', hasUser: true, hasPassword: true };
          if (stage === 'idp_passkey') return { url: 'https://' + idpSite + '/mfa', passkey: true, title: 'Security Key', promptText: 'Use your security key' };
          if (stage === 'signed_in') return { url: 'https://' + spSite + '/inbox', signedIn: true };
          return { url: curUrl };
        },
        classify(f) {
          if (f.signedIn) return { state: 'signed_in', basis: 'marker' };
          if (f.passkey) return { state: 'passkey', basis: 'webauthn' };
          if (f.hasPassword) return { state: 'login_form', basis: 'form' };
          if (f.hasUser) return { state: 'identify_form', basis: 'form' };
          return { state: 'unknown', basis: 'other' };
        },
        async fill(kind, value) {
          lastFilled.push({ stage, kind, value });
          if (stage === 'sp_identify' && kind === 'username' && value === spAccount) {
            stage = 'idp_login';
            return 'ok';
          }
          if (stage === 'idp_login' && kind === 'username') return 'ok';
          if (stage === 'idp_login' && kind === 'password' && value === idpPass) {
            if (requireChallenge) stage = 'idp_passkey';
            else {
              jar.push({ name: 'session_tok', value: 'synthetic-session-cookie-abc', domain: spSite, path: '/', secure: true, httpOnly: true });
              stage = 'signed_in';
            }
            return 'ok';
          }
          return 'no-field';
        },
        async settle() { return await this.facts(); },
        async cookies(site) { return jar.filter(c => c.domain === site); },
        async close() {},
      };
    },
    async exportProfile({ dir }) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'cookies.sqlite'), 'synthetic-export', { mode: 0o600 });
    },
  };

  const vault = createVault({
    home: vaultHome,
    env: { ...process.env, TEVAULT_HOME: vaultHome, TEAA_VAULT_HOME: vaultHome, TEVAULT_GROUPS: 'use,admin' },
    driver: fakeDriver,
    renderWait: { timeoutMs: 200, quietMs: 20, pollMs: 10 },
  });
  try {
    // Existing different account on SP site + stored login on IdP site.
    assert.equal((await vault.saveLogin({ site: spSite, username: 'existing@example.com', password: 'synthetic-existing-pass' })).ok, true);
    assert.equal((await vault.saveLogin({ site: idpSite, username: idpUser, password: idpPass })).ok, true);

    const targetUrl = `https://${spSite}/inbox?authuser=${encodeURIComponent(spAccount)}`;
    // 1. Paused at MFA challenge: must NOT fail ACCOUNT_NOT_FOUND and must NOT fire VAULT_OUTPUT_WITHHELD!
    const paused = await vault.call('vault_ensure_auth', {
      site: spSite,
      account: spAccount,
      url: targetUrl,
      sso_site: idpSite,
      sso_account: idpUser,
      capture_inline: false,
      export_profile: true,
    });
    assert.equal(paused.code, 'NEEDS_PERSON');
    assert.equal(paused.state, 'needs_person');
    assert.equal(paused.needs, 'passkey');
    assert.equal(paused.label, spAccount);
    assert.equal(paused.next_call?.arguments?.sso_account, idpUser);
    assert.equal(paused.next_call?.arguments?.url, targetUrl);
    assert.ok(lastFilled.some(x => x.stage === 'sp_identify' && x.value === spAccount));
    assert.ok(lastFilled.some(x => x.stage === 'idp_login' && x.kind === 'password'));

    // 2. Hard secret in account argument MUST still be withheld if echoed!
    const leakAttempt = await vault.call('vault_ensure_auth', {
      site: spSite,
      account: idpPass + '@example.org',
      url: targetUrl,
      sso_site: idpSite,
      sso_account: idpUser,
      capture_inline: false,
    });
    assert.equal(leakAttempt.code, 'VAULT_OUTPUT_WITHHELD');

    // 3. When SSO succeeds, new SP account is persisted alongside the existing account and exported!
    requireChallenge = false;
    await vault.closeAll();
    const ok = await vault.call('vault_ensure_auth', {
      site: spSite,
      account: spAccount,
      url: targetUrl,
      sso_site: idpSite,
      sso_account: idpUser,
      capture_inline: false,
      export_profile: true,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.state, 'signed_in');
    assert.equal(ok.label, spAccount);
    assert.equal(ok.session_captured, true);
    assert.ok(ok.profile_dir && fs.existsSync(path.join(ok.profile_dir, 'cookies.sqlite')));
    const listed = await vault.call('vault_list', { site: spSite });
    const labels = listed.sites.find(s => s.site === spSite)?.accounts.map(a => a.label).sort();
    assert.deepEqual(labels, ['existing@example.com', spAccount]);
  } finally {
    await vault.closeAll();
  }
});

test('conversational /sign-in integrates /passkey pending + unavailable receipts and resumes immediately after key touch', async t => {
  const tmp = await fixture(t);
  const site = 'dash.cloudflare.com', account = 'owner@example.com';
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'synthetic-pk-pass' }))[0], 200);
  const original = 'Inspect the pending DNS zone.';
  let phase = 'passkey_pending';
  const prompts = [];
  const replies = ['Blocked.\n[TEHarness sign-in: ' + site + ']', 'Resumed after passkey.'];
  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
    attachConnectors: true, readResources: healthyResources, browserObservationIntervalMs: 80,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    async signInBrowser(flow) {
      if (phase === 'passkey_pending') {
        return {
          cardId: flow.cardId, state: 'needs_person', reason: 'passkey_pending',
          passkey: { connected: true, allowed: true, device: 'teharness-passkey-relay', operationPending: true },
        };
      }
      return { state: 'signed_in', cardId: flow.cardId, account, url: 'https://' + site + '/zones' };
    },
    spawnImpl: () => provider(replies, prompts),
  });
  const { url } = await hub.listen();
  try {
    const post = async (route, body) => {
      const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, ...await r.json() };
    };
    const { lead } = await post('/api/leads', { name: 'Passkey sign-in', provider: 'claude', workspace: tmp });
    const read = async () => (await (await fetch(new URL('/api/leads/' + lead.id, url))).json()).lead;
    const until = async fn => {
      for (let i = 0; i < 200; i++) { const st = await read(); if (fn(st)) return st; await delay(30); }
      assert.fail('Missing expected passkey sign-in state');
    };
    await post('/api/leads/' + lead.id + '/message', { text: original });
    await until(l => l.messages.at(-1)?.signInBlocker);
    await post('/api/leads/' + lead.id + '/message', { text: '/sign-in sign me in to cloudflare as ' + account });
    const waiting = await until(l => l.signInWorkflow?.phase === 'waiting');
    assert.equal(waiting.signInWorkflow.browserReceipt.reason, 'passkey_pending');
    assert.equal(waiting.signInWorkflow.browserReceipt.passkey.connected, true);
    assert.equal(waiting.messages.at(-1).passkeyPending, true);
    assert.match(waiting.messages.at(-1).text, /Passkey login pending.*\/passkey/);
    assert.doesNotMatch(waiting.messages.at(-1).text, /\[TEHarness computer:/);

    // Once hardware passkey tap completes, sign-in clears passkeyPending and resumes original task.
    phase = 'signed_in';
    const done = await until(l => l.signInWorkflow === null && l.messages.at(-1)?.text === 'Resumed after passkey.');
    assert.equal(done.messages.some(m => m.passkeyPending), false);
    assert.equal(done.messages.find(m => m.browserSignIn)?.browserSignIn.account, account);
  } finally {
    await hub.close();
  }
});

test('/sign-in [USER PROMPT] executes arbitrary user prompts under the /sign-in workflow without asking which website', async t => {
  const tmp = await fixture(t);

  // 1. Pure classification checks
  for (const text of [
    '/sign-in go',
    '/sign-in open my draft to Brian',
    '/sign-in open my Gmail draft to Brian',
    '/sign-in check my Cloudflare DNS zone and fix MX',
    '/sign-in sign me in to Stripe',
    '/sign-in can you check my billing invoice?',
    '/sign-in open https://mail.example.test/mail/u/?authuser=user%40example.test#drafts/123',
  ]) {
    const c = classifySignInMessage({ text });
    assert.equal(c?.kind, 'workflow_prompt', text);
    assert.equal(c.userPrompt, text.replace(/^\/sign-in\s+/, ''));
  }
  for (const text of [
    '/sign-in sign me in to portal.example.test as sample@example.com',
    '/sign-in sign me in to cloudflare',
    '/sign-in https://github.com/',
    '/sign-in cloudflare',
  ]) {
    assert.equal(classifySignInMessage({ text })?.kind, 'local', text);
  }
  for (const text of [
    '/sign-in target https://example.test/',
    '/sign-in retry id-1',
    '/sign-in cancel id-1',
    '/sign-in verified id-1 https://example.test/ user@example.com',
  ]) {
    assert.equal(classifySignInMessage({ text })?.kind, 'structured', text);
  }
  assert.equal(classifySignInMessage({ text: '/sign-in', hasHistory: true })?.kind, 'workflow_prompt');
  assert.equal(classifySignInMessage({ text: '/sign-in', hasHistory: false })?.kind, 'local');
  assert.equal(classifySignInMessage({ text: '/sign-in', hasHistory: true, contextText: 'Check cloudflare' })?.kind, 'local');

  const built = buildSignInWorkflowPrompt('open my draft to Brian', {
    passkey: { connected: true, allowed: true },
  });
  assert.match(built, /Follow the TEHarness \/sign-in workflow/);
  assert.match(built, /vault_ensure_auth/);
  assert.match(built, /\/passkey/);
  assert.match(built, /teharness computer prepare/);
  assert.match(built, /User request:\nopen my draft to Brian$/);

  // 2. Live hub end-to-end verification
  const site = 'dash.cloudflare.com', account = 'owner@example.com';
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'synthetic-wf-pass' }))[0], 200);
  const prompts = [];
  const localBrowserCalls = [];
  const replies = ['Completed prompt under /sign-in workflow.', 'Completed question prompt.', 'Completed Gmail task.', 'Completed go prompt.', 'Continued with /sign-in workflow.'];
  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
    attachConnectors: true, readResources: healthyResources, browserObservationIntervalMs: 80,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    async signInBrowser(flow) {
      localBrowserCalls.push(flow.site);
      return { state: 'signed_in', cardId: flow.cardId, account: flow.account || account, url: flow.url };
    },
    spawnImpl: () => provider(replies, prompts),
  });
  const { url } = await hub.listen();
  try {
    const post = async (route, body) => {
      const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, ...await r.json() };
    };
    const { lead } = await post('/api/leads', { name: 'Prompt workflow lead', provider: 'claude', workspace: tmp, mode: 'READ' });
    const route = '/api/leads/' + lead.id + '/message';
    const read = async () => (await (await fetch(new URL('/api/leads/' + lead.id, url))).json()).lead;
    const until = async fn => {
      for (let i = 0; i < 200; i++) { const st = await read(); if (fn(st)) return st; await delay(25); }
      assert.fail('Timed out waiting for lead state. Last reply: ' + (await read()).messages.at(-1)?.text);
    };

    // Owner rules D256 & D261: `/sign-in [USER PROMPT]` is raw user text. Free-form prompts
    // (with or without a site/URL) route directly to the frontier lead — NEVER bypassing it
    // with a static "Choose the website to sign in to." website-list card.
    const cases = [
      ['/sign-in open my draft to Brian', 'open my draft to Brian', 'Completed prompt under /sign-in workflow.'],
      ['/sign-in can you pull up my billing invoice?', 'can you pull up my billing invoice?', 'Completed question prompt.'],
      ['/sign-in open my Gmail draft to Brian', 'open my Gmail draft to Brian', 'Completed Gmail task.'],
      ['/sign-in go', 'go', 'Completed go prompt.'],
      ['/sign-in', 'Continue the current task using the /sign-in workflow.', 'Continued with /sign-in workflow.'],
    ];

    for (let i = 0; i < cases.length; i++) {
      const [inputText, expectedUserPrompt, expectedReply] = cases[i];
      const res = await post(route, { text: inputText });
      assert.equal(res.status, 200, inputText);
      assert.notEqual(res.assistantMsg?.signInCard?.kind, 'site', 'must NEVER dump a static website-list card for ' + inputText);
      const st = await until(l => l.messages.at(-1)?.text === expectedReply && l.status !== 'working');
      // User sees their exact typed message, NEVER collapsed to '/sign-in' and NEVER rejected with 'Which website...'
      assert.equal(st.messages.at(-2).text, inputText, 'exact user text preserved for ' + inputText);
      assert.doesNotMatch(st.messages.at(-1).text, /Which website|Choose the website/i);
      assert.equal(prompts.length, i + 1);
      assert.match(prompts[i], /Follow the TEHarness \/sign-in workflow/);
      assert.match(prompts[i], /vault_ensure_auth/);
      assert.match(prompts[i], /\/passkey/);
      assert.ok(prompts[i].includes(expectedUserPrompt), 'prompt should contain user request: ' + expectedUserPrompt);
    }
    assert.equal(localBrowserCalls.length, 0, 'workflow prompts must not hijack into rigid local-only browser sign-in');

    // Pure single-site /sign-in still runs through the deterministic zero-token local driver.
    // (A bare /sign-in above may already have reopened a site named earlier in the chat.)
    const browserCallsBefore = localBrowserCalls.length;
    const pureRes = await post(route, { text: '/sign-in sign me in to cloudflare as ' + account });
    assert.equal(pureRes.status, 200);
    await until(l => l.signInWorkflow === null && l.messages.at(-1)?.browserSignIn?.state === 'signed_in');
    assert.equal(localBrowserCalls.length, browserCallsBefore + 1);
    assert.equal(prompts.length, cases.length, 'pure site sign-in used zero extra model turns');
  } finally {
    await hub.close();
  }
});

test('TEVault Google sub-host export accepts verified page-title identity when ListAccounts has no host cookies and still blocks signed-out/mismatch', async t => {
  const tmp = await fixture(t);
  const vaultHome = path.join(tmp, 'google-export-vault');
  const spSite = 'mail.google.com';
  const spAccount = 'student@example.org';
  let listAccountsResponse = { active: [], listed: [] };
  let pageTitle = `Drafts (1) - ${spAccount} - Mail`;
  let openCalls = 0;

  const fakeDriver = {
    name: 'fake-google-export',
    async open({ cookies = [] }) {
      openCalls += 1;
      const jar = cookies.length ? [...cookies] : [{ name: 'SID', value: 'synthetic-google-sid', domain: '.google.com', path: '/', secure: true, httpOnly: true }];
      return {
        async goto() {},
        async facts() {
          return { url: `https://${spSite}/mail/u/0/`, isAuthRoute: false, pageTitle, signedIn: true };
        },
        classify() { return { state: 'signed_in', basis: 'marker' }; },
        async activeAccounts() { return listAccountsResponse; },
        async cookies() { return jar; },
        async close() {},
      };
    },
    async exportProfile({ dir }) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'cookies.sqlite'), 'synthetic-google-export', { mode: 0o600 });
    },
  };

  const vault = createVault({
    home: vaultHome,
    env: { ...process.env, TEVAULT_HOME: vaultHome, TEAA_VAULT_HOME: vaultHome, TEVAULT_GROUPS: 'use,admin' },
    driver: fakeDriver,
    renderWait: { timeoutMs: 200, quietMs: 20, pollMs: 10 },
  });
  try {
    assert.equal((await vault.saveLogin({ site: spSite, username: spAccount, password: 'synthetic-mail-pass' })).ok, true);

    // 1. Empty ListAccounts (no accounts.google.com LSID) + exact expected email in mail.google.com title succeeds
    //    and exports profile directly in 1 open() without launching a redundant second browser.
    const ensured = await vault.call('vault_ensure_auth', {
      site: spSite,
      account: spAccount,
      url: `https://${spSite}/mail/u/0/`,
      capture_inline: false,
      export_profile: true,
    });
    assert.equal(ensured.ok, true);
    assert.equal(ensured.state, 'signed_in');
    assert.equal(ensured.session_captured, true);
    assert.ok(ensured.profile_dir && fs.existsSync(path.join(ensured.profile_dir, 'cookies.sqlite')));
    assert.equal(openCalls, 1, 'vault_ensure_auth exported captured cookies directly without a second browser');

    // 2. Signed-out account chooser (listed non-empty, active empty) MUST still be rejected!
    listAccountsResponse = { active: [], listed: [spAccount] };
    await vault.closeAll();
    const signedOut = await vault.call('vault_login_status', { site: spSite, account: spAccount, probe: true });
    assert.equal(signedOut.probe, 'invalid');
    assert.equal(signedOut.page_state, 'signed_out');

    // 3. Different active account MUST still fail ACCOUNT_MISMATCH!
    listAccountsResponse = { active: ['other@example.org'], listed: ['other@example.org'] };
    await vault.closeAll();
    const mismatch = await vault.call('vault_login_status', { site: spSite, account: spAccount, probe: true });
    assert.equal(mismatch.code, 'ACCOUNT_MISMATCH');
  } finally {
    await vault.closeAll();
  }
});

test('/sign-in please after a blocker opens the assisted Computer card, and a blocker reply keeps a prepared card', async t => {
  const tmp = await fixture(t);
  const site = 'app.mailforge.ai', account = 'owner@example.com';
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'synthetic-courtesy-pass' }))[0], 200);

  // Courtesy words only resume an explicit /sign-in with a known site; they never turn plain chat into a login.
  const blockedTask = { site, text: 'fix the issue above' };
  for (const text of ['/sign-in please', '/sign-in ok', '/sign-in go ahead', '/sign-in please now!', '/sign-in try again']) {
    assert.equal(classifySignInMessage({ text, blockedTask, hasHistory: true })?.kind, 'local', text);
    assert.equal(classifySignInMessage({ text, prior: { url: 'https://' + site + '/' }, hasHistory: true })?.kind, 'local', text);
    // A site merely mentioned in chat is not a pending sign-in: the words stay a user prompt.
    assert.equal(classifySignInMessage({ text, contextText: 'Check ' + site, hasHistory: true })?.kind, 'workflow_prompt', text);
  }
  assert.deepEqual(classifySignInMessage({ text: '/sign-in please', hasHistory: true }),
    { kind: 'workflow_prompt', userPrompt: 'please', bare: false });
  assert.equal(classifySignInMessage({ text: '/sign-in please check billing', blockedTask, hasHistory: true })?.kind, 'workflow_prompt');
  const card = 'c'.repeat(32);
  const prompts = [];
  const replies = ['Mailforge needs a sign-in.\n[TEHarness computer: ' + card + ']\n[TEHarness sign-in: ' + site + ']',
    'Still blocked.\n[TEHarness sign-in: ' + site + ']'];
  const browserFlows = [];
  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
    attachConnectors: true, readResources: healthyResources, browserObservationIntervalMs: 80,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    async signInBrowser(flow) {
      browserFlows.push({ site: flow.site, account: flow.account, cardId: flow.cardId });
      return { cardId: flow.cardId, state: 'needs_person', reason: 'card_not_open' };
    },
    spawnImpl: () => provider(replies, prompts),
  });
  const { url } = await hub.listen();
  try {
    const post = async (route, body) => {
      const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, ...await r.json() };
    };
    const { lead } = await post('/api/leads', { name: 'Courtesy sign-in', provider: 'claude', workspace: tmp });
    const read = async () => (await (await fetch(new URL('/api/leads/' + lead.id, url))).json()).lead;
    const until = async fn => {
      for (let i = 0; i < 200; i++) { const st = await read(); if (fn(st)) return st; await delay(30); }
      assert.fail('Missing expected sign-in state');
    };
    const route = '/api/leads/' + lead.id + '/message';

    // 1. The model prepared a card and hit the blocker: the card survives as the final line.
    await post(route, { text: 'fix the issue above' });
    const blocked = (await until(l => l.messages.at(-1)?.signInBlocker)).messages.at(-1);
    assert.equal(blocked.signInBlocker.site, site);
    assert.equal(blocked.text.trimEnd().split('\n').at(-1), '[TEHarness computer: ' + card + ']');
    assert.match(blocked.text, /^Sign-in required at app\.mailforge\.ai\. Open the Computer card below/);

    // 2. "/sign-in please" now runs the zero-token assisted driver for the blocked site instead of another model turn.
    const resumed = await post(route, { text: '/sign-in please' });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.userMsg.text, '/sign-in please');
    assert.match(resumed.assistantMsg.text, /^Signing in to app\.mailforge\.ai as owner@example\.com…$/);
    assert.equal(resumed.assistantMsg.localSignIn, true);
    assert.equal(prompts.length, 1);
    const flow = (await until(l => l.signInWorkflow?.assisted && browserFlows.length)).signInWorkflow;
    assert.equal(flow.site, site);
    assert.equal(flow.account, account);
    assert.equal(flow.hasLogin, true);
    assert.equal(browserFlows[0].cardId, flow.cardId);
    assert.ok(fs.existsSync(path.join(tmp, 'teharness-computer', flow.cardId, 'request.json')));
  } finally {
    await hub.close();
  }

  // 3. A blocker without a prepared card says how to get one and adds no card line.
  const replies2 = ['Still blocked.\n[TEHarness sign-in: ' + site + ']'];
  const hub2 = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub2'),
    attachConnectors: true, readResources: healthyResources,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    spawnImpl: () => provider(replies2, []) });
  const second = await hub2.listen();
  try {
    const post = async (route, body) => (await fetch(new URL(route, second.url), { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    const { lead } = await post('/api/leads', { name: 'No card', provider: 'claude', workspace: tmp });
    await post('/api/leads/' + lead.id + '/message', { text: 'check the mail dashboard' });
    let last;
    for (let i = 0; i < 200 && !last?.signInBlocker; i++) {
      last = (await (await fetch(new URL('/api/leads/' + lead.id, second.url))).json()).lead.messages.at(-1);
      if (!last?.signInBlocker) await delay(30);
    }
    assert.equal(last.text, 'Sign-in required at app.mailforge.ai.');
    assert.ok(last.signInCard, 'the waiting-for-sign-in state carries the card for its blocker site');
    assert.ok(last.signInCard.site === site || last.signInCard.candidates?.some(c => c.site === site));
  } finally {
    await hub2.close();
  }
});

test('/sign-in [USER PROMPT] stays raw text for the lead; when the lead names the site the hub opens and fills the Computer card, then resumes the prompt', async t => {
  const tmp = await fixture(t);
  const site = 'app.mailforge.ai', account = 'owner@example.com';
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'synthetic-raw-prompt-pass' }))[0], 200);
  const raw = 'the domain thing from before is still broken, deal with it';
  const prompts = [];
  const replies = ['Mailforge holds the domain settings.\n[TEHarness sign-in: ' + site + ']',
    'Fixed the domain.', 'Still blocked.\n[TEHarness sign-in: ' + site + ']'];
  const browserFlows = [];
  let browserState = 'signed_in';
  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
    attachConnectors: true, readResources: healthyResources, browserObservationIntervalMs: 80,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    async signInBrowser(flow) {
      browserFlows.push({ site: flow.site, account: flow.account, hasLogin: flow.hasLogin, cardId: flow.cardId, task: flow.originalTask });
      return { state: browserState, cardId: flow.cardId, account: flow.account, url: flow.url };
    },
    spawnImpl: () => provider(replies, prompts),
  });
  const { url } = await hub.listen();
  try {
    const post = async (route, body) => {
      const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, ...await r.json() };
    };
    const { lead } = await post('/api/leads', { name: 'Raw prompt', provider: 'claude', workspace: tmp });
    const route = '/api/leads/' + lead.id + '/message';
    const read = async () => (await (await fetch(new URL('/api/leads/' + lead.id, url))).json()).lead;
    const until = async fn => {
      for (let i = 0; i < 200; i++) { const st = await read(); if (fn(st)) return st; await delay(30); }
      assert.fail('Missing expected state. Last: ' + (await read()).messages.at(-1)?.text);
    };

    // 1. The hub does not parse the prompt for a site: the lead receives the raw text and decides.
    assert.equal(classifySignInMessage({ text: '/sign-in ' + raw, hasHistory: true })?.kind, 'workflow_prompt');
    assert.equal((await post(route, { text: '/sign-in ' + raw })).status, 200);
    // 2. The lead named the site; the hub itself opened the assisted card with the saved login and resumed the prompt.
    const done = await until(l => l.messages.at(-1)?.text === 'Fixed the domain.' && l.status !== 'working');
    assert.match(prompts[0], /you decide which website it needs/);
    assert.doesNotMatch(prompts[0], /teharness worker start|Fleet is |only job.*website|do not start the rest/i);
    assert.ok(prompts[0].includes(raw) && /User request:/.test(prompts[0]));
    const texts = done.messages.map(m => m.role + ':' + m.text);
    assert.equal(done.messages.filter(m => m.role === 'user').length, 2, 'no synthetic /sign-in message was added');
    const blocker = done.messages.find(m => m.signInBlocker);
    assert.equal(blocker.text, 'Sign-in required at app.mailforge.ai. Signing in with your saved login.');
    // The card message showed the card while signing in and records the verified account once signed in.
    const cardMsg = done.messages.find(m => m.localSignIn);
    assert.equal(cardMsg.text, 'Signed in to app.mailforge.ai as owner@example.com.', texts.join('\n'));
    assert.equal(cardMsg.browserSignIn?.state, 'signed_in');
    assert.deepEqual(browserFlows.map(f => [f.site, f.account, f.hasLogin, f.task]), [[site, account, true, raw]]);
    assert.ok(fs.existsSync(path.join(tmp, 'teharness-computer', browserFlows[0].cardId, 'request.json')));
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /Signed in to app\.mailforge\.ai as owner@example\.com\./);
    assert.match(prompts[1], /TEHarness signed the operator in to app\.mailforge\.ai/);
    assert.ok(prompts[1].includes(raw) && /User request:/.test(prompts[1]));

    // 3. A blocker in an ordinary turn keeps the manual card path, so a repeated blocker cannot loop.
    assert.equal((await post(route, { text: 'check it again' })).status, 200);
    const again = await until(l => l.messages.at(-1)?.signInBlocker && l.status !== 'working');
    assert.equal(again.messages.at(-1).text, 'Sign-in required at app.mailforge.ai.');
    assert.equal(again.messages.at(-1).signInCard?.site || again.messages.at(-1).signInCard?.candidates?.[0]?.site, 'app.mailforge.ai');
    await delay(300);
    assert.equal(browserFlows.length, 1);
  } finally {
    await hub.close();
  }
});

test('trailing newline on [TEHarness sign-in: host], passkey-first alert without premature card, timeout fallback card, and canonical www origin redirect (D263)', async t => {
  // 1. Canonical apex <-> www HTTPS equivalence is allowed; arbitrary subdomains and HTTP are rejected.
  assert.equal(sameSiteOrigin('https://npmjs.com', 'https://www.npmjs.com'), true);
  assert.equal(sameSiteOrigin('https://www.npmjs.com', 'https://npmjs.com'), true);
  assert.equal(sameSiteOrigin('https://npmjs.com', 'https://evil.npmjs.com'), false);
  assert.equal(sameSiteOrigin('http://npmjs.com', 'https://www.npmjs.com'), false);
  assert.equal(authenticatedDestination({ url: 'https://npmjs.com/' }, 'https://www.npmjs.com/settings/owner/tokens'), true);
  assert.equal(authenticatedDestination({ url: 'https://npmjs.com/' }, 'https://evil.npmjs.com/settings/owner/tokens'), false);

  const tmp = await fixture(t);
  const site = 'npmjs.com', account = 'owner_handle';
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'synthetic-npm-pass' }))[0], 200);
  let phase = 'passkey_pending';
  const prompts = [];
  // Include trailing newline exactly as Antigravity stream-json emits.
  const replies = ['Opening npm sign-in.\n\n[TEHarness sign-in: ' + site + ']\n', 'Refreshed the npm token.'];
  const hub = createHarnessServer({
    host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
    attachConnectors: true, readResources: healthyResources,
    browserObservationIntervalMs: 60, passkeyCardFallbackMs: 260,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    async signInBrowser(flow) {
      if (phase === 'passkey_pending') {
        return {
          cardId: flow.cardId, state: 'needs_person', reason: 'passkey_pending',
          passkey: { connected: true, allowed: true, device: 'viewer-key-relay', operationPending: true },
        };
      }
      return { state: 'signed_in', cardId: flow.cardId, account, url: 'https://www.' + site + '/settings/' + account + '/tokens' };
    },
    spawnImpl: () => provider(replies, prompts),
  });
  const { url } = await hub.listen();
  try {
    const post = async (route, body) => {
      const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, ...await r.json() };
    };
    const { lead } = await post('/api/leads', { name: 'Passkey D263', provider: 'claude', workspace: tmp });
    const read = async () => (await (await fetch(new URL('/api/leads/' + lead.id, url))).json()).lead;
    const until = async fn => {
      for (let i = 0; i < 200; i++) { const st = await read(); if (fn(st)) return st; await delay(30); }
      assert.fail('Missing expected D263 state. Last: ' + (await read()).messages.at(-1)?.text);
    };

    // 2. Trailing newline does not drop [TEHarness sign-in: npmjs.com]; passkey_pending shows alert text WITHOUT card first.
    await post('/api/leads/' + lead.id + '/message', { text: '/sign-in refresh the publish token' });
    const pending = await until(l => l.signInWorkflow?.browserReceipt?.reason === 'passkey_pending' && l.messages.at(-1)?.passkeyPending === true);
    assert.doesNotMatch(pending.messages.at(-1).text, /\[TEHarness sign-in:/);
    assert.doesNotMatch(pending.messages.at(-1).text, /\[TEHarness computer:/);
    assert.match(pending.messages.at(-1).text, /Passkey login pending.*\/passkey/);

    // 3. When the passkey touch is not completed before passkeyCardFallbackMs, the Computer card automatically appears as fallback.
    const fallback = await until(l => /\[TEHarness computer: [a-f0-9]{32}\]/.test(l.messages.at(-1)?.text || ''));
    assert.match(fallback.messages.at(-1).text, /Passkey touch was not completed yet\..*\n\[TEHarness computer: [a-f0-9]{32}\]$/);

    // 4. Completing passkey on canonical www.npmjs.com verifies and resumes the original prompt automatically.
    phase = 'signed_in';
    const done = await until(l => l.signInWorkflow === null && l.messages.at(-1)?.text === 'Refreshed the npm token.');
    assert.equal(done.messages.find(m => m.browserSignIn)?.browserSignIn.url, 'https://www.npmjs.com/settings/' + account + '/tokens');
  } finally {
    await hub.close();
  }
});

test('a check that needs the person shows the card, waits, and resumes the saved-login sign-in once it passes', async t => {
  const tmp = await fixture(t);
  const site = 'dash.cloudflare.com', account = 'fixture@example.com';
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'example-synthetic-pass' }))[0], 200);
  let checkShown = true;
  const calls = [];
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
    attachConnectors: true, readResources: healthyResources, browserObservationIntervalMs: 80,
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    async signInBrowser(flow, scope, { observeOnly }) {
      calls.push({ observeOnly, cardId: flow.cardId });
      if (checkShown) return { cardId: flow.cardId, state: 'needs_person', reason: 'challenge' };
      // The person passed the check: the page now shows the login form again.
      if (observeOnly) return { cardId: flow.cardId, state: 'needs_person', reason: 'login_required' };
      return { cardId: flow.cardId, state: 'signed_in', account, url: 'https://' + site + '/zones' };
    },
    spawnImpl() { return provider(['ok'], []); },
  });
  const { url } = await hub.listen();
  try {
    const post = async (route, body) => {
      const r = await fetch(new URL(route, url), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body) });
      return { status: r.status, ...await r.json() };
    };
    const { lead } = await post('/api/leads', { name: 'Check test', provider: 'claude', workspace: tmp });
    const read = async () => (await (await fetch(new URL('/api/leads/' + lead.id, url))).json()).lead;
    const until = async fn => {
      for (let i = 0; i < 300; i++) { const state = await read(); if (fn(state)) return state; await delay(30); }
      assert.fail('Missing expected state. Last reply: ' + (await read()).messages.at(-1)?.text);
    };
    assert.equal((await post('/api/leads/' + lead.id + '/message',
      { text: '/sign-in https://' + site + '/ as ' + account })).ok, true);
    const waiting = await until(l => l.signInWorkflow?.phase === 'waiting' && l.signInWorkflow.browserReceipt?.reason === 'challenge');
    const shown = waiting.messages.at(-1).text;
    assert.match(shown, /A check needs your click/);
    assert.match(shown, /continues automatically/);
    if (waiting.signInWorkflow.cardId) assert.ok(shown.includes('[TEHarness computer: ' + waiting.signInWorkflow.cardId + ']'));
    assert.equal(waiting.status, 'waiting-for-sign-in');
    // While the check is still shown, the hub only watches the card; it never retries the login on its own.
    await delay(400);
    assert.equal(calls.filter(c => !c.observeOnly).length, 1);
    assert.equal((await read()).signInWorkflow?.browserReceipt?.reason, 'challenge');
    checkShown = false;
    const done = await until(l => l.signInWorkflow === null && l.messages.some(m => m.browserSignIn?.account === account));
    assert.equal(done.messages.find(m => m.browserSignIn)?.browserSignIn.account, account);
    assert.equal(calls.filter(c => !c.observeOnly).length, 2); // the first attempt and one resumed fill
  } finally {
    await hub.close();
  }
});
