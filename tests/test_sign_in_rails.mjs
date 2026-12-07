// Frontier rails for /sign-in [USER PROMPT] (owner rule teharness D261): the hub never
// parses the prompt for a site. The lead receives the raw prompt with tight rails and
// the saved TEVault hostnames as context, decides the website with no tool calls, and
// the hub opens the Computer card, fills the saved login, verifies it and sends the
// raw prompt back signed in. Every live local lead gets the card, whatever its provider.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { buildSignInWorkflowPrompt } from '../server/lib/website-sign-in.mjs';
import { vaultResponse } from '../server/lib/vault-ui.mjs';
import { healthyResources } from './fixture-resources.mjs';

const site = 'portal.example.test';
const account = 'sample@example.com';

async function fixture(t, sites = [site]) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-in-rails-'));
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
  for (const s of sites) assert.equal((await vaultResponse('save_login', { site: s, username: account, password: 'synthetic-rails-pass' }))[0], 200);
  return tmp;
}

// A controllable card and a provider stand-in whose replies are scripted.
function rig(tmp, hubOptions = {}) {
  const r = { calls: [], prompts: [], replies: [], spawns: 0, browser: 'signed_in', hub: null, url: null };
  r.start = async () => {
    r.hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
      attachConnectors: true, readResources: healthyResources, browserObservationIntervalMs: 60, ...hubOptions,
      detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
      async signInBrowser(flow, scope, { observeOnly = false } = {}) {
        r.calls.push({ id: flow.id, cardId: flow.cardId, observeOnly, site: flow.site, task: flow.originalTask, spawnsBefore: r.spawns });
        if (r.browser === 'signed_in') return { cardId: flow.cardId, state: 'signed_in', account: flow.account || account, url: flow.url };
        return { cardId: flow.cardId, state: 'needs_person', reason: r.browser };
      },
      spawnImpl(...args) {
        // A test can run a real tool-less agent process instead of the scripted stand-in.
        const real = r.spawnOverride?.(...args);
        if (real) return real;
        r.spawns++;
        const child = new EventEmitter();
        Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, pid: 4545 });
        child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
        child.stdin.on('data', buf => {
          r.prompts.push(buf.toString());
          const result = r.replies.length ? r.replies.shift() : 'Finished fixture task.';
          child.stdout.write(JSON.stringify({ type: 'result', is_error: false, result }) + '\n');
        });
        return child;
      },
    });
    ({ url: r.url } = await r.hub.listen());
  };
  r.post = async (route, body) => {
    const res = await fetch(new URL(route, r.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  r.lead = async (extra = {}) => (await r.post('/api/leads', { name: 'Rails', provider: 'claude', workspace: tmp, ...extra })).lead;
  r.read = async id => (await (await fetch(new URL('/api/leads/' + id, r.url))).json()).lead;
  r.until = async (id, fn, what = 'expected state') => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) { const lead = await r.read(id); if (fn(lead)) return lead; await delay(25); }
    const last = (await r.read(id)).messages.at(-1);
    assert.fail('Missing ' + what + '. Last reply: ' + last?.text + ' / ' + last?.turnStatus);
  };
  r.say = (id, text) => r.post('/api/leads/' + id + '/message', { text });
  r.attempts = () => r.calls.filter(c => !c.observeOnly).length;
  r.users = lead => lead.messages.filter(m => m.role === 'user').map(m => m.text);
  return r;
}

test('the action-first /sign-in rails give the lead the raw request, TEVault tools, saved sites, and 4-step hub handoff', () => {
  const rails = buildSignInWorkflowPrompt('the domain thing is broken again', { hubCard: true, blockedSite: 'app.mailforge.ai', savedSites: ['app.mailforge.ai', 'github.com'] });
  assert.match(rails, /Complete the entire user request below/);
  assert.match(rails, /The request is raw user text: you decide which website it needs/);
  assert.match(rails, /make the call yourself/);
  assert.match(rails, /\[TEHarness sign-in: <hostname>\]/);
  assert.match(rails, /vault_ensure_auth/);
  assert.match(rails, /ToolsEngine opaque entry/);
  assert.match(rails, /Never ask for passwords/);
  assert.match(rails, /Never tell the user to switch computers/i);
  assert.doesNotMatch(rails, /only job.*website|do not start the rest/i);
  assert.doesNotMatch(rails, /ask one short question|which website\?/i);
  assert.match(rails, /Saved TEVault sites \(hostnames\): app\.mailforge\.ai, github\.com\./);
  assert.match(rails, /Pending sign-in blocker in this conversation: app\.mailforge\.ai/);
  assert.match(rails, /User request:\nthe domain thing is broken again$/);
  assert.match(buildSignInWorkflowPrompt('x', { hubCard: true }), /saved TEVault site list is unavailable right now; vault_list returns it/);
  const full = buildSignInWorkflowPrompt('x', {});
  assert.match(full, /vault_list/);
  assert.doesNotMatch(full, /only job.*website|do not start the rest/i);
  assert.match(buildSignInWorkflowPrompt('x', { hubCard: true, signedIn: site, signedInCardId: 'a'.repeat(32) }), /TEHarness signed the operator in to portal\.example\.test/);
  assert.match(buildSignInWorkflowPrompt('x', { hubCard: true, signedIn: site, signedInCardId: 'a'.repeat(32) }), /Verified workspace browser session:/);
});

test('/sign-in [USER PROMPT]: the lead decides from the raw prompt and saved sites, then the hub signs in and resumes the raw prompt', async t => {
  const tmp = await fixture(t, [site, 'app.mailforge.ai']);
  const r = rig(tmp);
  r.replies.push('Mailforge.\n[TEHarness sign-in: app.mailforge.ai]', 'Campaigns checked.');
  await r.start();
  try {
    const lead = await r.lead();
    assert.equal((await r.say(lead.id, '/sign-in check my mailforge campaigns')).status, 200);
    const done = await r.until(lead.id, l => l.messages.at(-1)?.text === 'Campaigns checked.' && l.status !== 'working', 'resumed prompt');
    // The hub opened nothing before the lead decided: the raw prompt went to the lead first.
    assert.deepEqual(r.calls.map(c => [c.site, c.task, c.observeOnly, c.spawnsBefore]), [['app.mailforge.ai', 'check my mailforge campaigns', false, 1]]);
    assert.match(r.prompts[0], /User request:\\ncheck my mailforge campaigns/);
    assert.match(r.prompts[0], /Saved TEVault sites \(hostnames\): app\.mailforge\.ai, portal\.example\.test\./);
    // The deciding turn carries no delegation, Fleet or overlay text that asks for the whole task.
    assert.doesNotMatch(r.prompts[0], /teharness worker start|Fleet is |only job.*website|do not start the rest/i);
    assert.equal(r.spawns, 2);
    assert.match(r.prompts[1], /Signed in to app\.mailforge\.ai as sample@example\.com\./);
    assert.match(r.prompts[1], /check my mailforge campaigns/);
    assert.equal(done.messages.find(m => m.localSignIn)?.browserSignIn?.state, 'signed_in');
    assert.equal(done.messages.filter(m => m.role === 'user').length, 2);
  } finally { await r.hub.close(); }
});

test('a person-only challenge waits in the card; done resumes the raw prompt once', async t => {
  const tmp = await fixture(t);
  const r = rig(tmp);
  r.browser = 'challenge';
  r.replies.push('Your portal.\n[TEHarness sign-in: ' + site + ']', 'Updated the portal settings.');
  await r.start();
  try {
    const lead = await r.lead();
    assert.equal((await r.say(lead.id, '/sign-in update the portal settings')).status, 200);
    const waiting = await r.until(lead.id, l => l.messages.at(-1)?.turnStatus === 'waiting-for-sign-in' && l.messages.at(-1)?.localSignIn, 'waiting card');
    assert.match(waiting.messages.at(-1).text, /\[TEHarness computer: [a-f0-9]{32}\]/);
    assert.equal(r.spawns, 1);
    r.browser = 'signed_in';
    assert.equal((await r.say(lead.id, 'done')).status, 200);
    await r.until(lead.id, l => l.messages.at(-1)?.text === 'Updated the portal settings.' && l.status !== 'working', 'resumed prompt');
    assert.equal(r.spawns, 2);
    assert.equal(r.prompts.filter(p => /Signed in to portal\.example\.test/.test(p)).length, 1);
  } finally { await r.hub.close(); }
});

test('a lead without browser tools gets the verified sign-in and a plain note, never a refused or invented continuation', async t => {
  const tmp = await fixture(t, [site, 'app.mailforge.ai']);
  // A custom CLI agent with no TEVault or browser tools: it records each prompt and names the site.
  const log = path.join(tmp, 'custom-prompts.log');
  const script = path.join(tmp, 'custom-agent.cjs');
  fs.writeFileSync(script, 'require("fs").appendFileSync(' + JSON.stringify(log) + ', process.argv[2] + "\\n<<END>>\\n");\n' +
    'process.stdout.write("Mailforge.\\n[TEHarness sign-in: app.mailforge.ai]");\n');
  const r = rig(tmp);
  r.spawnOverride = (command, args, options) => command === process.execPath && args[0] === script ? spawn(command, args, options) : null;
  await r.start();
  try {
    assert.equal((await r.post('/api/telogins', { action: 'add_custom_provider', id: 'cp-rails-cli', kind: 'custom-cli',
      label: 'Rails CLI', command: process.execPath, argsTemplate: [script, '{prompt}'], model: 'rails-echo' })).status, 200);
    const lead = await r.lead({ provider: 'custom', customProviderId: 'cp-rails-cli', computerId: 'local', mode: 'ACT' });
    assert.equal(lead.provider, 'custom');
    assert.equal((await r.say(lead.id, '/sign-in check my mailforge campaigns')).status, 200);
    const done = await r.until(lead.id, l => l.messages.at(-1)?.localSignIn && l.messages.at(-1)?.turnStatus === 'done' &&
      l.status !== 'working', 'verified sign-in');
    await delay(300);
    const after = await r.read(lead.id);
    // The card signed in once, after the lead named the site from the raw prompt.
    assert.deepEqual(r.calls.filter(c => !c.observeOnly).map(c => [c.site, c.task]), [['app.mailforge.ai', 'check my mailforge campaigns']]);
    const prompts = fs.readFileSync(log, 'utf8').split('\n<<END>>\n').filter(Boolean);
    assert.equal(prompts.length, 1, 'only the deciding turn ran on the lead');
    assert.match(prompts[0], /User request:\ncheck my mailforge campaigns/);
    const last = after.messages.at(-1);
    assert.equal(last.browserSignIn?.state, 'signed_in');
    assert.match(last.text, /^Signed in to app\.mailforge\.ai as sample@example\.com\. This lead has no browser tools, so it did not continue the request\./);
    assert.ok(!after.messages.some(m => /Use the original local Work lead/.test(m.text || '')), 'no refused continuation');
    assert.ok(!(after.queue || []).length, 'nothing left queued');
    assert.equal(done.messages.filter(m => m.role === 'user').length, 1);
  } finally { await r.hub.close(); }
});

test('a /sign-in turn never reaches the hosted TECI API, even on a TECI lead in Ask mode with the API on', async t => {
  const tmp = await fixture(t, [site, 'app.mailforge.ai']);
  const seen = [];
  const teci = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push(req.method + ' ' + req.url + ' ' + body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ok', text: 'TECI fixture answer', result: { text: 'TECI fixture answer' } }));
    });
  });
  await new Promise(resolve => teci.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => teci.close(resolve)));
  const r = rig(tmp, { apiUrl: 'http://127.0.0.1:' + teci.address().port, teciApiEnabled: true });
  await r.start();
  try {
    const lead = await r.lead({ provider: 'teci', mode: 'READ' });
    assert.equal((await r.post('/api/leads/' + lead.id + '/message', { text: '/sign-in check my mailforge campaigns', mode: 'READ' })).status, 200);
    const done = await r.until(lead.id, l => l.status !== 'working' && l.messages.at(-1)?.role === 'assistant' &&
      !l.messages.at(-1)?.streaming && /hosted TECI API/.test(l.messages.at(-1)?.text || ''), 'fail-closed answer');
    assert.match(done.messages.at(-1).text, /^Sign-in requests never go to the hosted TECI API\./);
    await delay(200);
    assert.ok(!seen.some(line => /mailforge|TEVault|sign-in/i.test(line)), 'no sign-in text reached the hosted API: ' + seen.join(' | ').slice(0, 300));
    assert.equal(r.calls.length, 0);
    assert.equal(r.spawns, 0);
  } finally { await r.hub.close(); }
});
