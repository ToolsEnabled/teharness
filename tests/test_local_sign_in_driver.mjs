// The hub runs routine assisted sign-in itself (card check, TEVault fill and
// destination verification), so these requests start no provider turn. A
// provider turn is used only as a once-per-request fallback when the local
// browser path itself fails.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { browserSignInMessage, browserSignInResult } from '../server/lib/website-sign-in.mjs';
import { vaultResponse } from '../server/lib/vault-ui.mjs';
import { healthyResources } from './fixture-resources.mjs';

const site = 'portal.example.test';
const account = 'sample@example.com';

async function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-sign-in-'));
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
  assert.equal((await vaultResponse('save_login', { site, username: account, password: 'synthetic-local-pass' }))[0], 200);
  return tmp;
}

// A controllable browser card plus a provider stand-in that records every start.
function rig(tmp, extra = {}) {
  const r = { calls: [], prompts: [], spawns: 0, browser: 'login_required', hub: null, url: null };
  r.start = async () => {
    r.hub = createHarnessServer({ host: '127.0.0.1', port: 0, execMode: 'live-cli', stateDir: path.join(tmp, 'hub'),
      attachConnectors: true, readResources: healthyResources, browserObservationIntervalMs: 60,
      detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
      async signInBrowser(flow, scope, { observeOnly = false } = {}) {
        r.calls.push({ id: flow.id, cardId: flow.cardId, observeOnly });
        if (r.browser === 'signed_in') return { cardId: flow.cardId, state: 'signed_in', account: flow.account || account, url: flow.url };
        if (r.browser === 'throws') throw new Error('card host failed');
        return { cardId: flow.cardId, state: r.browser === 'unavailable' ? 'unavailable' : 'needs_person', reason: r.browser };
      },
      spawnImpl() {
        r.spawns++;
        const child = new EventEmitter();
        Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, pid: 4343 });
        child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
        child.stdin.on('data', buf => {
          r.prompts.push(buf.toString());
          child.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'Finished fixture task.' }) + '\n');
        });
        return child;
      },
      ...extra,
    });
    ({ url: r.url } = await r.hub.listen());
  };
  r.post = async (route, body) => {
    const res = await fetch(new URL(route, r.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  r.lead = async (provider = 'claude') => (await r.post('/api/leads', { name: 'Sign-in ' + provider, provider, workspace: tmp })).lead;
  r.read = async id => (await (await fetch(new URL('/api/leads/' + id, r.url))).json()).lead;
  r.until = async (id, fn) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) { const lead = await r.read(id); if (fn(lead)) return lead; await delay(25); }
    assert.fail('Missing expected state. Last reply: ' + (await r.read(id)).messages.at(-1)?.text);
  };
  r.say = (id, text, extraBody = {}) => r.post('/api/leads/' + id + '/message', { text, ...extraBody });
  r.attempts = () => r.calls.filter(c => !c.observeOnly).length;
  return r;
}

const signedIn = lead => lead.signInWorkflow === null && lead.messages.at(-1)?.browserSignIn?.state === 'signed_in';
const waiting = reason => lead => lead.signInWorkflow?.phase === 'waiting' && lead.signInWorkflow.browserReceipt?.reason === reason;

test('explicit, natural, follow-up and contextual sign-in run in the hub with zero provider turns', async t => {
  const tmp = await fixture(t);
  const r = rig(tmp);
  await r.start();
  try {
    const lead = await r.lead();
    r.browser = 'signed_in';
    for (const text of ['/sign-in sign me in to ' + site + ' as ' + account, 'Please sign me in to ' + site + ' as ' + account,
      'Log me into ' + site + '.']) {
      const before = lead && (await r.read(lead.id)).messages.length;
      const accepted = await r.say(lead.id, text);
      assert.equal(accepted.status, 200);
      assert.equal(accepted.assistantMsg.turnStatus, 'working');
      const done = await r.until(lead.id, l => l.messages.length === before + 2 && signedIn(l));
      assert.equal(done.messages.at(-2).text, text, 'the person sees their own words');
      assert.equal(done.messages.at(-1).text, 'Signed in to ' + site + ' as ' + account + '.');
      assert.equal(done.messages.at(-1).contract.status, 'verified');
      assert.equal(done.messages.at(-1).contract.placement, 'local-only');
    }
    // A person finishes the site's own step, then says "done".
    r.browser = 'login_required';
    await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
    await r.until(lead.id, waiting('login_required'));
    r.browser = 'signed_in';
    assert.equal((await r.say(lead.id, 'done')).status, 200);
    await r.until(lead.id, signedIn);
    // A bare request uses the site in the current conversation.
    r.browser = 'login_required';
    await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
    await r.until(lead.id, waiting('login_required'));
    r.browser = 'signed_in';
    await r.say(lead.id, '/sign-in sign me in');
    await r.until(lead.id, signedIn);
    assert.equal(r.spawns, 0);
    assert.equal(r.prompts.length, 0);
  } finally { await r.hub.close(); }
});

test('every browser receipt produces the same message as browserSignInMessage', async t => {
  const tmp = await fixture(t);
  const r = rig(tmp, { signInFrontierFallback: false });
  await r.start();
  try {
    const lead = await r.lead();
    for (const reason of ['login_required', 'challenge', 'wrong_account', 'unavailable']) {
      r.browser = reason;
      await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
      const l = await r.until(lead.id, waiting(reason));
      const expected = browserSignInMessage(l.signInWorkflow,
        browserSignInResult(l.signInWorkflow, { cardId: l.signInWorkflow.cardId, reason }));
      assert.equal(l.messages.at(-1).text, expected);
      assert.equal(l.messages.at(-1).turnStatus, 'waiting-for-sign-in');
      assert.equal(l.messages.at(-1).contract.status, 'waiting-for-sign-in');
      assert.equal(l.messages.at(-1).contract.checks[0].pass, false);
    }
    assert.equal(r.spawns, 0);
  } finally { await r.hub.close(); }
});

test('a TECI lead signs in locally, and a replayed request never runs the browser twice', async t => {
  const tmp = await fixture(t);
  const r = rig(tmp);
  await r.start();
  try {
    const lead = await r.lead('teci');
    assert.equal(lead.provider, 'teci');
    r.browser = 'login_required';
    const request = { requestId: 'local-sign-in-replay' };
    assert.equal((await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account, request)).status, 200);
    await r.until(lead.id, waiting('login_required'));
    const replay = await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account, request);
    assert.equal(replay.replayed, true);
    await delay(200);
    assert.equal(r.attempts(), 1);
    r.browser = 'signed_in';
    await r.say(lead.id, 'done');
    const done = await r.until(lead.id, signedIn);
    assert.equal(done.messages.at(-1).browserSignIn.account, account);
    assert.equal(r.attempts(), 1, 'the follow-up only observes the card it already filled');
    assert.equal(r.spawns, 0);
  } finally { await r.hub.close(); }
});

test('after a restart a request that never started runs once; a started attempt is only observed', async t => {
  const tmp = await fixture(t);
  const r = rig(tmp);
  t.after(async () => { if (r.hub) await r.hub.close().catch(() => {}); });
  await r.start();
  const lead = await r.lead();
  r.browser = 'challenge';
  await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
  await r.until(lead.id, waiting('challenge'));
  assert.equal(r.attempts(), 1);
  const stateFile = r.hub.stateFile;
  await r.hub.close();
  r.hub = null;
  const edit = fn => {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    fn(saved.leads.find(l => l.id === lead.id).signInWorkflow);
    fs.writeFileSync(stateFile, JSON.stringify(saved));
  };
  // Stopped between acceptance and the browser attempt.
  edit(flow => { flow.phase = 'browser'; delete flow.browserAttempted; delete flow.browserReceipt; });
  r.browser = 'challenge';
  await r.start();
  await r.until(lead.id, waiting('challenge'));
  assert.equal(r.attempts(), 2, 'the never-started attempt runs exactly once');
  await delay(300);
  assert.equal(r.attempts(), 2);
  await r.hub.close();
  r.hub = null;
  // Stopped during an attempt that may already have submitted.
  edit(flow => { flow.phase = 'browser'; flow.browserAttempted = true; });
  r.browser = 'signed_in';
  await r.start();
  try {
    await r.until(lead.id, signedIn);
    assert.equal(r.attempts(), 2, 'a started attempt is observed, never submitted again');
    assert.equal(r.spawns, 0);
  } finally {
    if (r.hub) await r.hub.close().catch(() => {});
    r.hub = null;
  }
});

test('frontier fallback runs once only when the local browser path itself fails', async t => {
  const tmp = await fixture(t);
  const r = rig(tmp);
  await r.start();
  try {
    // Person-only states never spend a model turn.
    const lead = await r.lead();
    for (const reason of ['login_required', 'challenge', 'wrong_account']) {
      r.browser = reason;
      await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
      await r.until(lead.id, waiting(reason));
    }
    assert.equal(r.spawns, 0);
    // An unreachable card hands the same request to one full agent through TEVault.
    r.browser = 'throws';
    await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
    const handed = await r.until(lead.id, l => l.signInWorkflow === null && l.messages.at(-1)?.text === 'Finished fixture task.');
    assert.equal(r.spawns, 1);
    assert.match(r.prompts[0], /vault_ensure_auth with site portal\.example\.test and exact account sample@example\.com/);
    assert.match(r.prompts[0], /\[TEHarness sign-in: portal\.example\.test\]/);
    assert.doesNotMatch(r.prompts.join('\n'), /synthetic-local-pass/);
    const note = handed.messages.find(m => m.kind === 'sign-in-fallback');
    assert.equal(note?.role, 'system');
    assert.equal(handed.messages.find(m => m.contract?.status === 'escalated')?.turnStatus, 'done');
    // Unreadable account: the first check waits for the person; asking again escalates once.
    r.browser = 'unverified';
    await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
    await r.until(lead.id, waiting('unverified'));
    assert.equal(r.spawns, 1);
    assert.equal((await r.say(lead.id, 'try again')).status, 200);
    await r.until(lead.id, l => l.signInWorkflow === null && r.spawns === 2 && l.messages.at(-1)?.text === 'Finished fixture task.');
  } finally { await r.hub.close(); }
});

test('no frontier fallback for a TECI lead or when the fallback is switched off', async t => {
  const tmp = await fixture(t);
  for (const [provider, extra] of [['teci', {}], ['claude', { signInFrontierFallback: false }]]) {
    const r = rig(tmp, extra);
    await r.start();
    try {
      const lead = await r.lead(provider);
      r.browser = 'unavailable';
      await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
      const l = await r.until(lead.id, waiting('unavailable'));
      assert.match(l.messages.at(-1).text, /couldn’t reach the workspace browser/);
      await delay(250);
      assert.equal(r.spawns, 0);
    } finally { await r.hub.close(); }
  }
});

test('done before and after browser observation stays local only for an outstanding human step', async t => {
  const tmp = await fixture(t);
  // Long interval gives the first acknowledgement exclusive control of the
  // next observation. A short interval after restart drives the other order.
  const configured = { browserObservationIntervalMs: 60000 };
  const r = rig(tmp, configured);
  await r.start();
  const lead = await r.lead();
  const begin = async () => {
    r.browser = 'challenge';
    await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
    await r.until(lead.id, waiting('challenge'));
  };
  try {
    await begin();
    r.browser = 'signed_in';
    const early = await r.say(lead.id, 'done');
    assert.equal(early.status, 200);
    await r.until(lead.id, signedIn);
    assert.equal(r.spawns, 0);
    assert.equal(r.attempts(), 1);

    await r.hub.close();
    configured.browserObservationIntervalMs = 20;
    await r.start();
    await begin();
    r.browser = 'signed_in';
    const observed = await r.until(lead.id, signedIn);
    const before = r.calls.length;
    const request = { requestId: 'acknowledge-browser-confirmation' };
    const late = await r.say(lead.id, "I'm done.", request);
    assert.equal(late.status, 200);
    assert.equal(late.assistantMsg.browserSignIn?.account, account);
    assert.equal(late.userMsg.text, "I'm done.");
    assert.equal((await r.say(lead.id, "I'm done.", request)).replayed, true);
    assert.equal((await r.read(lead.id)).messages.length, observed.messages.length + 2);
    assert.equal(r.spawns, 0);
    assert.equal(r.calls.length, before);
    assert.equal(r.attempts(), 2);

    await r.say(lead.id, 'Summarize the fixture.');
    await r.until(lead.id, l => l.messages.at(-1)?.text === 'Finished fixture task.');
    await r.say(lead.id, 'done');
    await r.until(lead.id, l => l.messages.at(-1)?.text === 'Finished fixture task.' && r.prompts.length === 2);
    assert.equal(r.calls.length, before);

    // A login that was verified immediately never asked the person to do
    // anything. A following "done" is an ordinary conversation turn.
    r.browser = 'signed_in';
    const direct = await r.say(lead.id, '/sign-in sign me in to ' + site + ' as ' + account);
    await r.until(lead.id, l => signedIn(l) && l.messages.at(-1).id === direct.assistantMsg.id);
    await r.say(lead.id, 'done');
    await r.until(lead.id, l => l.messages.at(-1)?.text === 'Finished fixture task.' && r.prompts.length === 3);
    assert.equal(r.attempts(), 3);
  } finally { await r.hub.close(); }
});
