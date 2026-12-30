import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { signInBrowser } from '../tui/computer/browser-sign-in.mjs';
import { createVault } from '../server/vendor/connectors/tevault/src/vault.js';
import { browserSignInResult, prepareAssistedSignIn } from '../server/lib/website-sign-in.mjs';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fsdk.cloud.google.com%2Fapplicationdefaultauthcode.html&scope=openid+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcolaboratory&state=abc123&prompt=consent&access_type=offline';
const ACCOUNT = 'test-user@example.com';
const PASSWORD = 'synthetic-oauth-password';
const CODE = '4/0A_test-authorization-code';

// --- Card consent detection (real interact() from sign-in-card.mjs) ---

const cardSource = fs.readFileSync(new URL('../tui/computer/sign-in-card.mjs', import.meta.url), 'utf8');
const interaction = cardSource.match(/(async function interact\([\s\S]*?\n\})\nlet holder/)[1];

function consentDom({ url = AUTH_URL, text = `Sign in as ${ACCOUNT} to continue`, buttons = [{ innerText: 'Continue' }, { innerText: 'Cancel' }], scopeText = null, renderedElements = null, formScopeText = null, formHidden = false } = {}) {
  const clicked = [];
  const rects = () => [{ width: 200, height: 80 }];
  const makeEl = (spec) => ({
    hidden: false,
    disabled: false,
    readOnly: false,
    children: [],
    attrs: {},
    innerText: spec.innerText ?? '',
    value: spec.value ?? '',
    textContent: spec.innerText ?? '',
    parentElement: null,
    getClientRects: rects,
    getBoundingClientRect: () => ({ width: 200, height: 80 }),
    getAttribute: (k) => null,
    closest: () => null,
    matches: () => false,
    click() { clicked.push(this.innerText); },
    ...spec,
  });
  const els = buttons.map(makeEl);
  // The primary control sits inside a container (the consent form) whose
  // markup names the account; scopeText overrides what that container shows.
  const scopeEl = { textContent: scopeText ?? text, innerText: scopeText ?? text, parentElement: null, children: [], hidden: false,
    getClientRects: rects, getBoundingClientRect: () => ({ width: 200, height: 80 }) };
  if (els[0]) els[0].parentElement = scopeEl;
  if (formScopeText !== null && els[0]) {
    const formEl = { textContent: formScopeText, innerText: formScopeText, parentElement: null, children: [], hidden: formHidden,
      getClientRects: formHidden ? () => [] : rects, getBoundingClientRect: () => ({ width: 200, height: 80 }) };
    els[0].closest = (sel) => (sel === 'form' ? formEl : null);
  }
  const document = {
    readyState: 'complete',
    forms: [],
    body: { innerText: text },
    querySelectorAll(sel) {
      if (sel.includes('button')) return els;
      if (sel === 'body *') {
        if (renderedElements) return renderedElements;
        const emails = [...new Set(text.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi) || [])];
        return emails.map(leafText => ({ children: [], textContent: leafText, closest: () => null,
          getClientRects: rects,
          getBoundingClientRect: () => ({ width: 200, height: 80 }), hidden: false }));
      }
      return [];
    },
    querySelector() { return null; },
  };
  const window = { isSecureContext: true, top: null };
  window.top = window;
  const ctx = vm.createContext({
    window,
    document,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    location: new URL(url),
    URL,
    URLSearchParams,
    decodeURIComponent,
  });
  const run = (expectedOrigin, expectedAccount, action, value = '', expectedUrl = url) =>
    vm.runInContext(`${interaction}\ninteract(${JSON.stringify(expectedOrigin)}, ${JSON.stringify(expectedAccount)}, ${JSON.stringify(action)}, ${JSON.stringify(value)}, '', ${JSON.stringify(expectedUrl)})`, ctx);
  return { run, clicked };
}

test('card: OAuth consent page is detected and consent clicks only the primary button', async () => {
  const dom = consentDom();
  const observed = await dom.run('https://accounts.google.com', ACCOUNT, 'observe');
  assert.equal(observed.state, 'consent');
  assert.equal(observed.canConsent, true);
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'consented');
  assert.deepEqual(dom.clicked, ['Continue']);
});

test('card: consent is refused when the page does not name the expected account', async () => {
  const dom = consentDom({ text: 'Sign in as someone-else@example.com to continue' });
  const observed = await dom.run('https://accounts.google.com', ACCOUNT, 'observe');
  assert.notEqual(observed.state, 'consent');
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'unverified');
  assert.deepEqual(dom.clicked, []);
});

test('card: consent is refused off the authorization request', async () => {
  const dom = consentDom({ url: 'https://accounts.google.com/' });
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'unverified');
  assert.deepEqual(dom.clicked, []);
});

// --- Flow: OAuth sign-in with a transient fill failure completes consent ---

async function runOAuthFlow(t, { observeOnly = false, callbackState = 'abc123', callbackPath = '/applicationdefaultauthcode.html' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-oauth-'));
  const prevEnv = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, TEHARNESS_TEVAULT_BIN: process.env.TEHARNESS_TEVAULT_BIN };
  const bus = net.createServer();
  await new Promise((resolve, reject) => bus.once('error', reject).listen(path.join(tmp, 'bus'), resolve));
  process.env.XDG_RUNTIME_DIR = tmp;
  delete process.env.TEHARNESS_TEVAULT_BIN;

  const vaultDir = path.join(tmp, 'vault');
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  const seedVault = createVault({ home: vaultDir, env: { ...process.env, TEVAULT_HOME: vaultDir } });
  try {
    const saved = await seedVault.call('vault_save_login', {
      site: 'accounts.google.com', username: ACCOUNT, password: PASSWORD, origin: 'https://accounts.google.com',
    });
    assert.equal(saved.ok, true, 'seeded synthetic login: ' + JSON.stringify(saved));
  } finally {
    await seedVault.closeAll();
  }

  const cardId = crypto.randomBytes(16).toString('hex');
  const cardDir = path.join(tmp, 'teharness-computer', cardId);
  fs.mkdirSync(cardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cardDir, 'request.json'), JSON.stringify({ url: AUTH_URL, workspace: 'ws-oauth', assisted: true }), { mode: 0o600 });

  // Scripted card: first username fill fails transiently; after submit the
  // page becomes a consent page; consent redirects with the code.
  let usernameFills = 0;
  let submitted = false;
  let consented = false;
  const opLog = [];
  const sock = net.createServer((conn) => {
    let line = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      line += chunk;
      if (!line.endsWith('\n')) return;
      conn.pause();
      Promise.resolve().then(async () => {
        const op = JSON.parse(line);
        opLog.push(op.action);
        if (op.action === 'claim') return { state: 'claimed', token: 'tok-1' };
        if (op.action === 'release') return { state: 'released' };
        if (op.action === 'username') {
          usernameFills += 1;
          return usernameFills === 1 ? { state: 'unverified' } : { state: 'filled' };
        }
        if (op.action === 'password') return { state: 'filled' };
        if (op.action === 'submit') { submitted = true; return { state: 'submitted' }; }
        if (op.action === 'consent') { consented = true; return { state: 'consented' }; }
        // observe: the callback reports its full URL separately from `url`
        // (which stays origin+pathname), as the real card does.
        if (consented) return { state: 'signed_in', url: `https://sdk.cloud.google.com${callbackPath}`,
          callbackUrl: `https://sdk.cloud.google.com${callbackPath}?code=${CODE}&state=${callbackState}` };
        if (submitted) return { state: 'consent', canConsent: true, url: AUTH_URL };
        return { state: 'login_required', username: true, usernameMatches: false, password: true, url: AUTH_URL };
      }).then((reply) => conn.end(JSON.stringify(reply) + '\n'));
    });
  });
  await new Promise((resolve, reject) => sock.once('error', reject).listen(path.join(cardDir, 'sign-in.sock'), resolve));

  t.after(async () => {
    await new Promise((r) => sock.close(() => r()));
    await new Promise((r) => bus.close(() => r()));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const flow = {
    id: 'flow-oauth', cardId, site: 'accounts.google.com', url: AUTH_URL, account: ACCOUNT,
    hasLogin: true, workspaceId: 'ws-oauth', vaultScope: 'workspace:ws-oauth',
  };
  const scope = { workspaceId: 'ws-oauth', vaultScope: 'workspace:ws-oauth', vaultDir, passkeyAllowed: false };
  const res = await signInBrowser(flow, scope, { fillAllowed: !observeOnly, observeOnly, openCard: async () => {} });
  return { res, opLog };
}

test('flow: OAuth URL is accepted, transient fill failure is retried, consent returns the code', async (t) => {
  const { res, opLog } = await runOAuthFlow(t);
  assert.equal(res.state, 'oauth_code', JSON.stringify(res));
  assert.equal(res.code, CODE);
  assert.equal(res.account, ACCOUNT);
  assert.equal(opLog.filter((a) => a === 'username').length, 2, 'username fill retried once after transient failure');
  assert.ok(opLog.includes('consent'), 'consent was completed in the authenticated session');
});

test('entry: prepareAssistedSignIn accepts a full OAuth authorization URL', async () => {
  const scope = { workspaceId: 'ws-oauth', vaultScope: 'workspace:ws-oauth' };
  const out = await prepareAssistedSignIn({ text: `/sign-in ${AUTH_URL} as ${ACCOUNT}`, scope });
  assert.equal(out.need, 'browser');
  assert.equal(out.flow.site, 'accounts.google.com');
  assert.equal(out.flow.url, AUTH_URL, 'full authorization request URL is kept as the flow target');
  assert.equal(out.flow.account, ACCOUNT);
});

test('entry: prepareAssistedSignIn still rejects non-OAuth query URLs', async () => {
  const scope = { workspaceId: 'ws-oauth', vaultScope: 'workspace:ws-oauth' };
  const out = await prepareAssistedSignIn({ text: '/sign-in https://example.test/login?next=/home', scope });
  assert.equal(out.need, 'site');
});

test('receipt: browserSignInResult returns an oauth_code receipt carrying the code', () => {
  const flow = { cardId: 'card-1', site: 'accounts.google.com', account: ACCOUNT };
  const receipt = browserSignInResult(flow, { state: 'oauth_code', cardId: 'card-1', account: ACCOUNT, code: CODE });
  assert.deepEqual(receipt, { state: 'oauth_code', account: ACCOUNT, site: 'accounts.google.com', code: CODE, method: 'oauth' });
  const wrongCard = browserSignInResult(flow, { state: 'oauth_code', cardId: 'other', account: ACCOUNT, code: CODE });
  assert.notEqual(wrongCard?.state, 'oauth_code');
});

test('card: consent requires the full authorization-request query shape', async () => {
  // Missing redirect_uri: a path match alone must not enable consent.
  const url = AUTH_URL.replace(/&redirect_uri=[^&]*/, '');
  const dom = consentDom({ url });
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'unverified');
  assert.deepEqual(dom.clicked, []);
});

test('card: consent is refused when a request parameter differs from the initiating request', async () => {
  const url = AUTH_URL.replace(/client_id=[^&]*/, 'client_id=some-other-client.apps.googleusercontent.com');
  const dom = consentDom({ url });
  const observed = await dom.run('https://accounts.google.com', ACCOUNT, 'observe', '', AUTH_URL);
  assert.notEqual(observed.state, 'consent');
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent', '', AUTH_URL);
  assert.equal(done.state, 'unverified');
  assert.deepEqual(dom.clicked, []);
});

test('card: consent is refused when the page presents more than one account', async () => {
  const dom = consentDom({ text: `Sign in as ${ACCOUNT} or other-user@example.com to continue` });
  const observed = await dom.run('https://accounts.google.com', ACCOUNT, 'observe');
  assert.notEqual(observed.state, 'consent');
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'unverified');
  assert.deepEqual(dom.clicked, []);
});

test('card: consent is detected when the account is rendered across child elements', async () => {
  // No leaf contains a whole address: the parent textContent concatenates
  // the fragments, and the control's container names the expected account.
  const renderedElements = [
    { children: [{ textContent: 'test-user@', innerText: 'test-user@' }, { textContent: 'example.com', innerText: 'example.com' }],
      textContent: ACCOUNT, innerText: ACCOUNT,
      getClientRects: () => [{ width: 200, height: 80 }], getBoundingClientRect: () => ({ width: 200, height: 80 }), hidden: false },
    { children: [], textContent: 'test-user@', innerText: 'test-user@', getClientRects: () => [{ width: 200, height: 80 }],
      getBoundingClientRect: () => ({ width: 200, height: 80 }), hidden: false },
    { children: [], textContent: 'example.com', innerText: 'example.com', getClientRects: () => [{ width: 200, height: 80 }],
      getBoundingClientRect: () => ({ width: 200, height: 80 }), hidden: false },
  ];
  const dom = consentDom({ renderedElements });
  const observed = await dom.run('https://accounts.google.com', ACCOUNT, 'observe');
  assert.equal(observed.state, 'consent');
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'consented');
  assert.deepEqual(dom.clicked, ['Continue']);
});

test('card: consent is refused when the control container names a different account', async () => {
  // The expected account appears elsewhere on the page, but the control's
  // own container names another account: clicking it would consent for
  // the wrong principal.
  const dom = consentDom({ text: `Sign in as ${ACCOUNT} to continue`, scopeText: 'Sign in as someone-else@example.com to continue' });
  const observed = await dom.run('https://accounts.google.com', ACCOUNT, 'observe');
  assert.notEqual(observed.state, 'consent');
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'unverified');
  assert.deepEqual(dom.clicked, []);
});

test('card: consent is refused when the control has no account-bearing container', async () => {
  const dom = consentDom({ scopeText: 'Continue to finish sign-in' });
  const observed = await dom.run('https://accounts.google.com', ACCOUNT, 'observe');
  assert.notEqual(observed.state, 'consent');
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'unverified');
  assert.deepEqual(dom.clicked, []);
});

test('card: consent is bound to the enclosing form, not a nearby container', async () => {
  const good = consentDom({ formScopeText: `Sign in as ${ACCOUNT} to continue` });
  const observed = await good.run('https://accounts.google.com', ACCOUNT, 'observe');
  assert.equal(observed.state, 'consent');
  const done = await good.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'consented');
  assert.deepEqual(good.clicked, ['Continue']);
  const wrong = consentDom({ formScopeText: 'Sign in as someone-else@example.com to continue' });
  const refused = await wrong.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(refused.state, 'unverified');
  assert.deepEqual(wrong.clicked, []);
});

test('card: consent is refused when the associated form is not rendered', async () => {
  const dom = consentDom({ formScopeText: `Sign in as ${ACCOUNT} to continue`, formHidden: true });
  const done = await dom.run('https://accounts.google.com', ACCOUNT, 'consent');
  assert.equal(done.state, 'unverified');
  assert.deepEqual(dom.clicked, []);
});

test('flow: observe-only checks never click consent', async (t) => {
  const { res, opLog } = await runOAuthFlow(t, { observeOnly: true });
  assert.notEqual(res.state, 'oauth_code');
  assert.ok(!opLog.includes('consent'), 'observe-only must not send a consent action');
});

test('flow: a callback whose state does not match the request is rejected', async (t) => {
  const { res } = await runOAuthFlow(t, { callbackState: 'wrong-state' });
  assert.notEqual(res.state, 'oauth_code');
  assert.equal(res.code, undefined);
});

test('flow: a callback on a different path than the registered redirect_uri is rejected', async (t) => {
  const { res } = await runOAuthFlow(t, { callbackPath: '/some-other-page.html' });
  assert.notEqual(res.state, 'oauth_code');
  assert.equal(res.code, undefined);
});

// --- Reach token refresh: pinned to the process's own catalog file ---

import { spawn } from 'node:child_process';
import http from 'node:http';

async function runReachTokenCase({ suffix, startupToken, actToken, readToken }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-reach-'));
  const catalogDir = path.join(tmp, 'mcp-leads');
  fs.mkdirSync(catalogDir, { recursive: true, mode: 0o700 });
  const writeCatalog = (name, token) => fs.writeFileSync(
    path.join(catalogDir, `${name}.json`),
    JSON.stringify({ servers: { workstations: { env: { TEHARNESS_RUN_TOKEN: token } } } }), { mode: 0o600 });
  writeCatalog('lead-1-act', actToken);
  writeCatalog('lead-1-read', readToken);
  const seen = [];
  const hub = http.createServer((req, res) => {
    seen.push(req.headers['x-teharness-run-token']);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, exec: { exitCode: 0, stdout: 'ok\n', stderr: '', computerId: 'ws-1' } }));
  });
  await new Promise((resolve) => hub.listen(0, '127.0.0.1', resolve));
  const port = hub.address().port;
  const env = {
    ...process.env,
    TEHARNESS_HUB_URL: `http://127.0.0.1:${port}`,
    TEHARNESS_LEAD_ID: 'lead-1',
    TEHARNESS_RUN_TOKEN: startupToken,
    TEHARNESS_MCP_CATALOG_DIR: catalogDir,
    TEHARNESS_REACH_WAIT_MS: '5000',
    TEHARNESS_REACH_ROSTER: JSON.stringify([{ id: 'ws-1', name: 'Test WS', platform: 'linux', folder: '/tmp', online: true }]),
  };
  if (suffix) env.TEHARNESS_MCP_CATALOG_SUFFIX = suffix;
  const child = spawn(process.execPath, [new URL('../bin/workstations-mcp.mjs', import.meta.url).pathname], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, idx))); buf = buf.slice(idx + 1); }
  });
  const waitFor = async (id) => {
    for (let i = 0; i < 100; i += 1) {
      const found = lines.find((l) => l.id === id);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('no response for ' + id);
  };
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
    await waitFor(1);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'workstation_run', arguments: { computer: 'ws-1', command: 'true' } } }) + '\n');
    const res = await waitFor(2);
    assert.equal(res.result.isError, false, JSON.stringify(res));
    return seen[0];
  } finally {
    child.kill();
    hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const mkToken = (seed) => 'thrun_' + Buffer.from(seed.padEnd(32, 'x')).toString('base64url').slice(0, 43);

test('reach token: a READ-suffixed process refreshes only from the read catalog', async () => {
  const seen = await runReachTokenCase({
    suffix: 'read', startupToken: mkToken('startup-stale'), actToken: mkToken('act-token-0001'), readToken: mkToken('read-token-0001'),
  });
  assert.equal(seen, mkToken('read-token-0001'), 'must not adopt the ACT token');
});

test('reach token: a process without a suffix keeps its startup token', async () => {
  const seen = await runReachTokenCase({
    suffix: null, startupToken: mkToken('worker-token-01'), actToken: mkToken('act-token-0002'), readToken: mkToken('read-token-0002'),
  });
  assert.equal(seen, mkToken('worker-token-01'), 'worker processes never adopt a lead catalog token');
});
