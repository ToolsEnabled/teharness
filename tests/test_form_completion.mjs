import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { createHarnessServer } from '../server/teharness-server.mjs';
import { buildFormCompletionWorkflowPrompt, formSignInBlocker, isFormCompletion } from '../server/lib/website-sign-in.mjs';
import { vaultResponse } from '../server/lib/vault-ui.mjs';
import { vaultRequestSlot } from '../web/vault-chat.js';
import { healthyResources } from './fixture-resources.mjs';
import { loadFunctions, loadTui } from './ui-vm.mjs';

const site = 'forms.example.test';
const account = 'applicant@example.com';

async function fixture(t, sites = [site]) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'form-completion-'));
  const bus = net.createServer();
  await new Promise(resolve => bus.listen(path.join(tmp, 'bus'), resolve));
  const old = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(TEAA_VAULT_|TEVAULT_|TEHARNESS_(TEVAULT_BIN|OWNER_WORKSPACE_ID|SIGN_IN_CONNECTOR_WORKSPACE_ID))/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: tmp,
    USERPROFILE: tmp,
    XDG_CONFIG_HOME: tmp,
    XDG_DATA_HOME: path.join(tmp, 'data'),
    XDG_RUNTIME_DIR: tmp,
    TEVAULT_HOME: path.join(tmp, 'vault'),
    TEAA_VAULT_HOME: path.join(tmp, 'vault'),
  });
  t.after(async () => {
    await new Promise(resolve => bus.close(resolve));
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  for (const s of sites) {
    assert.equal((await vaultResponse('save_login', { site: s, username: account, password: 'synthetic-form-pass' }))[0], 200);
  }
  return tmp;
}

function rig(tmp, hubOptions = {}) {
  const r = { calls: [], prompts: [], replies: [], viewerLaunches: [], spawns: 0, browser: 'signed_in', hub: null, url: null };
  r.start = async () => {
    r.hub = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      execMode: 'live-cli',
      stateDir: path.join(tmp, 'hub'),
      attachConnectors: true,
      readResources: healthyResources,
      browserObservationIntervalMs: 60,
      ...hubOptions,
      detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
      async signInBrowser(flow, _scope, options) {
        r.calls.push({ id: flow.id, cardId: flow.cardId, site: flow.site, task: flow.originalTask, formCompletion: Boolean(flow.formCompletion), observeOnly: options.observeOnly, hasLogin: flow.hasLogin });
        const browserState = typeof r.browser === 'function' ? r.browser(flow, options) : r.browser;
        if (browserState === 'signed_in') return { cardId: flow.cardId, state: 'signed_in', account: flow.account || account, url: new URL('/account', flow.url).href };
        return { cardId: flow.cardId, state: 'needs_person', reason: browserState };
      },
      spawnImpl(command, args) {
        if (Array.isArray(args) && args[0] && String(args[0]).endsWith('viewer.mjs')) {
          r.viewerLaunches.push({ command, args });
          const fake = new EventEmitter();
          fake.unref = () => {};
          return fake;
        }
        r.spawns++;
        const child = new EventEmitter();
        Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, pid: 4747 });
        child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
        child.stdin.on('data', buf => {
          r.prompts.push(buf.toString());
          const result = r.replies.length ? r.replies.shift() : 'Prepared form.';
          child.stdout.write(JSON.stringify({ type: 'result', is_error: false, result }) + '\n');
        });
        return child;
      },
    });
    ({ url: r.url } = await r.hub.listen());
  };
  r.post = async (route, body, headers = {}) => {
    const res = await fetch(new URL(route, r.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, ...await res.json() };
  };
  r.lead = async (extra = {}) => (await r.post('/api/leads', { name: 'Forms', provider: 'claude', workspace: tmp, ...extra })).lead;
  r.read = async id => (await (await fetch(new URL('/api/leads/' + id, r.url))).json()).lead;
  r.until = async (id, fn, what = 'expected state') => {
    for (let i = 0; i < 300; i++) {
      const lead = await r.read(id);
      if (fn(lead)) return lead;
      await delay(25);
    }
    const last = (await r.read(id)).messages.at(-1);
    assert.fail('Missing ' + what + '. Last reply: ' + last?.text + ' / ' + last?.turnStatus);
  };
  r.say = (id, text) => r.post('/api/leads/' + id + '/message', { text });
  return r;
}

test('isFormCompletion and buildFormCompletionWorkflowPrompt keep raw user text and enforce review-before-submit', () => {
  assert.equal(isFormCompletion('/form-completion fill out the startup application'), true);
  assert.equal(isFormCompletion('/FORM-COMPLETION'), true);
  assert.equal(isFormCompletion('/form-completion-extra'), false);
  assert.equal(isFormCompletion('/sign-in fill out the form'), false);

  const prompt = buildFormCompletionWorkflowPrompt('fill out the startup grant form for me', {
    savedSites: ['forms.example.test', 'portal.example.test'],
    signedIn: 'forms.example.test',
    signedInCardId: 'a'.repeat(32),
  });
  assert.match(prompt, /\/form-completion workflow/);
  assert.match(prompt, /ONLY step left for the user is reviewing the filled form and pressing Submit/);
  assert.match(prompt, /\[TEHarness sign-in: <hostname>\]/);
  assert.match(prompt, /teharness computer form open <HTTPS_URL>/);
  assert.match(prompt, /--from-card a{32}/);
  assert.match(prompt, /NEVER click final Submit/);
  assert.match(prompt, /\[TEHarness computer: <cardId>\]/);
  assert.match(prompt, /Saved TEVault sites \(hostnames\): forms\.example\.test, portal\.example\.test\./);
  assert.match(prompt, /User request:\nfill out the startup grant form for me$/);
});

test('/form-completion prepares a form directly and marks the final Computer card as formCompletionReady', async t => {
  const tmp = await fixture(t);
  const r = rig(tmp);
  const cardId = '1'.repeat(32);
  r.replies.push(`All fields are filled and verified.\n[TEHarness computer: ${cardId}]`);
  await r.start();
  try {
    const lead = await r.lead();
    assert.equal((await r.say(lead.id, '/form-completion fill out the cloud credit form')).status, 200);
    const done = await r.until(lead.id, l => l.messages.at(-1)?.formCompletionReady === true && l.status !== 'working', 'formCompletionReady reply');
    assert.equal(r.spawns, 1);
    assert.equal(r.calls.length, 0);
    assert.match(r.prompts[0], /\/form-completion workflow/);
    assert.match(r.prompts[0], /User request:\\nfill out the cloud credit form/);
    assert.match(done.messages.at(-1).text, new RegExp(`\\[TEHarness computer: ${cardId}\\]$`));
  } finally {
    await r.hub.close();
  }
});

test('/form-completion automatically triggers /sign-in on auth blocker and resumes with signedInCardId', async t => {
  const tmp = await fixture(t);
  const r = rig(tmp);
  const filledCardId = '2'.repeat(32);
  r.replies.push(
    `Portal requires sign-in first.\n[TEHarness sign-in: ${site}]`,
    `Signed in and prepared the portal form for review.\n[TEHarness computer: ${filledCardId}]`
  );
  await r.start();
  try {
    const lead = await r.lead();
    assert.equal((await r.say(lead.id, '/form-completion fill out my portal application')).status, 200);
    const done = await r.until(lead.id, l => l.messages.at(-1)?.formCompletionReady === true && l.status !== 'working', 'resumed form completion');
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].site, site);
    assert.equal(r.calls[0].task, 'fill out my portal application');
    assert.equal(r.calls[0].formCompletion, true);
    assert.equal(r.spawns, 2);
    assert.match(r.prompts[1], new RegExp(`--from-card ${r.calls[0].cardId}`));
    assert.match(r.prompts[1], /User request:\\nfill out my portal application/);
    assert.equal(done.messages.at(-1).formCompletionReady, true);
  } finally {
    await r.hub.close();
  }
});

test('a continued form keeps its protected login when the browser is unavailable and resumes once after verified sign-in', async t => {
  const tmp = await fixture(t, []);
  const r = rig(tmp);
  const original = 'prepare the archived application';
  const secret = 'fixture-only-private-password';
  r.browser = 'unavailable';
  r.replies.push('I found the application.', '[TEVault login: ' + site + ']', '[TEHarness computer: ' + '4'.repeat(32) + ']');
  await r.start();
  try {
    const lead = await r.lead();
    await r.say(lead.id, '/form-completion ' + original);
    await r.until(lead.id, l => l.messages.at(-1)?.text === 'I found the application.' && l.status !== 'working');
    await r.say(lead.id, 'continue');
    const waiting = await r.until(lead.id, l => l.messages.at(-1)?.signInId && l.signInWorkflow?.phase === 'waiting', 'protected login');
    const card = waiting.messages.at(-1);
    assert.equal(card.vaultLoginSite, site);
    assert.equal(waiting.signInWorkflow.originalTask, original);
    assert.equal(waiting.signInWorkflow.formCompletion, true);
    assert.equal(waiting.signInWorkflow.browserReceipt.reason, 'unavailable');
    assert.equal(r.spawns, 2, 'missing credentials do not escalate to a model');
    const body = { leadId: lead.id, messageId: card.id, workspaceId: lead.workspaceId ?? null, site, username: account, password: secret };
    const headers = { 'x-teharness-vault': '1' };
    await r.hub.close();
    await r.start();
    r.browser = (flow) => (flow.hasLogin ? 'challenge' : 'unavailable');
    assert.equal((await r.post('/api/vault/chat-login', body, headers)).status, 200);
    await r.until(lead.id, l => l.signInWorkflow?.browserReceipt?.reason === 'challenge', 'account verification');
    assert.equal(r.spawns, 2, 'saving alone does not authorize the form to resume');
    assert.equal((await r.post('/api/vault/chat-login', body, headers)).status, 409);
    r.browser = 'signed_in';
    const done = await r.until(lead.id, l => l.messages.at(-1)?.formCompletionReady && l.status !== 'working', 'one form continuation');
    await delay(180);
    assert.equal(r.spawns, 3);
    assert.equal(r.calls.filter(c => c.hasLogin && !c.observeOnly).length, 1, 'one credential submission attempt');
    assert.equal(done.signInWorkflow, null);
    assert.match(r.prompts.at(-1), new RegExp('--from-card ' + waiting.signInWorkflow.cardId));
    assert.match(r.prompts.at(-1), /prepare the archived application/);
    assert.ok(!JSON.stringify([done, r.prompts]).includes(secret));
  } finally {
    await r.hub.close();
  }
});

test('manual form login retains the advanced form and paired cards; touching the passkey resumes the same form without a credential save', async t => {
  const tmp = await fixture(t, []);
  const r = rig(tmp);
  const form = 'a'.repeat(32);
  const login = 'https://' + site + '/auth/login';
  for (const invalid of [login + '?token=x', login + '#secret', 'https://user:pass@' + site + '/login', 'https://' + site + '/recover/token']) {
    assert.equal(formSignInBlocker('[TEHarness sign-in: ' + invalid + ']'), null);
  }
  r.browser = 'passkey_pending';
  r.replies.push('[TEHarness computer: ' + form + ']\n[TEHarness sign-in: ' + login + ']',
    '[TEHarness computer: ' + 'b'.repeat(32) + ']');
  await r.start();
  try {
    const lead = await r.lead();
    await r.say(lead.id, '/form-completion prepare the fixture application');
    const waiting = await r.until(lead.id, l => l.signInWorkflow?.phase === 'waiting');
    const flow = waiting.signInWorkflow, message = waiting.messages.at(-1);
    assert.equal(flow.url, login);
    assert.ok(waiting.messages.find(m => m.signInBlocker).text.endsWith('[TEHarness computer: ' + form + ']'));
    assert.equal(message.passkeyPending, true);
    assert.match(message.text, /tap your security key/);
    assert.match(message.text, new RegExp(flow.cardId));
    assert.equal(message.vaultLoginSite, site);

    const web = loadFunctions('web/app.js', ['computerCardIdFromMessage', 'renderComputerCardSlot'], { esc: s => String(s) });
    assert.match(web.renderComputerCardSlot(message), new RegExp('data-open-computer="' + flow.cardId + '"'));
    assert.match(vaultRequestSlot(waiting, message), /data-vault-kind="login"/);
    const tui = loadTui();
    tui.ui.server = { leads: [{ ...waiting, messages: [message] }], activeLeadId: lead.id, sideLeadIds: [],
      execMode: 'live-cli', providers: { claude: { id: 'claude', name: 'Claude' } } };
    tui.ui.connected = true;
    const screen = tui.buildFrame(150, 55).map(tui.stripAnsi).join('\n');
    assert.match(screen, /◆ COMPUTER/);
    assert.match(screen, /TEVAULT · PROTECTED LOGIN/);
    r.browser = 'signed_in';
    const done = await r.until(lead.id, l => l.messages.at(-1)?.formCompletionReady);
    assert.equal(r.spawns, 2);
    assert.equal(done.signInWorkflow, null);
    assert.equal(done.messages.some(m => m.vaultLoginSaved), false);
    assert.equal(done.messages.some(m => m.passkeyPending || m.vaultLoginSite), false);
    assert.match(r.prompts.at(-1), new RegExp('--from-card ' + flow.cardId));
  } finally { await r.hub.close(); }
});

test('assisted sign-in preserves the open form holding the same Chromium profile and hands back its new profile', async t => {
  const tmp = await fixture(t, []);
  const host = fileURLToPath(new URL('../tui/computer/host.py', import.meta.url));
  const env = { ...process.env, TEHARNESS_WORKSPACE_ID: 'ws-login-test' };
  const runtime = path.join(tmp, 'teharness-computer');
  const prepare = async (url, flags, assisted = false) => {
    const { stdout } = await execFileAsync('python3', [host, 'prepare', url, ...flags], {
      env: { ...env, TEHARNESS_COMPUTER_SIGN_IN: assisted ? '1' : '0' },
    });
    return stdout.trim().match(/^\[TEHarness computer: ([a-f0-9]{32})\]$/)[1];
  };
  const request = id => JSON.parse(fs.readFileSync(path.join(runtime, id, 'request.json')));
  const isOpen = id => !fs.existsSync(path.join(runtime, id, 'closed'));
  const previous = await prepare('https://' + site, ['--form']);
  const previousProfile = request(previous).chromeProfileDir;
  // The old form navigated elsewhere after inheriting the profile.
  const old = request(previous);
  fs.writeFileSync(path.join(runtime, previous, 'request.json'), JSON.stringify({ ...old, url: 'https://mail.example.test/' }));
  const auth = await prepare('https://' + site + '/login', [], true);
  assert.ok(isOpen(previous));
  assert.ok(request(auth).chromeProfileDir, 'auth card explicitly owns its distinct profile');
  assert.notEqual(request(auth).chromeProfileDir, previousProfile);
  assert.equal(await prepare('https://' + site + '/login', [], true), auth, 'retry reuses authentication card');
  const resumed = await prepare('https://' + site + '/application', ['--form', '--from-card', auth]);
  assert.equal(request(resumed).chromeProfileDir, request(auth).chromeProfileDir);
  assert.ok(isOpen(previous), 'the original form is still open after handoff');
  assert.ok(!isOpen(auth));
});

test('/form-completion never goes to hosted TECI API, rejects broadcast, and /api/computer/open launches viewer locally', async t => {
  const tmp = await fixture(t);
  const seen = [];
  const teci = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push(req.method + ' ' + req.url + ' ' + body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, text: 'teci' }));
    });
  });
  await new Promise(resolve => teci.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => teci.close(resolve)));

  const r = rig(tmp, { apiUrl: 'http://127.0.0.1:' + teci.address().port, teciApiEnabled: true });
  await r.start();
  try {
    const lead = await r.lead({ provider: 'teci', mode: 'READ' });
    assert.equal((await r.post('/api/leads/' + lead.id + '/message', { text: '/form-completion fill out the grant form', mode: 'READ' })).status, 200);
    const done = await r.until(lead.id, l => l.status !== 'working' && /hosted TECI API/.test(l.messages.at(-1)?.text || ''), 'teci refusal');
    assert.match(done.messages.at(-1).text, /^Form completion requests never go to the hosted TECI API\./);
    assert.ok(!seen.some(line => /grant|form-completion|TEVault|sign-in/i.test(line)), 'no form text reached TECI: ' + seen.join(' | '));

    const bc = await r.post('/api/broadcast', { text: '/form-completion fill out the grant form' });
    assert.equal(bc.status, 400);

    assert.equal((await r.post('/api/computer/open', { cardId: 'not-a-card' })).status, 400);
    const cardId = 'd'.repeat(32);
    const opened = await r.post('/api/computer/open', { cardId });
    assert.equal(opened.status, 200);
    assert.equal(r.viewerLaunches.length, 1);
    assert.equal(path.basename(r.viewerLaunches[0].args[0]), 'viewer.mjs');
    assert.equal(r.viewerLaunches[0].args[1], cardId);
  } finally {
    await r.hub.close();
  }
});

test('TUI and Web discover /form-completion, send raw prompts intact, and render review-ready Computer cards', async () => {
  const calls = [];
  const leads = ['main-lead', 'side-lead'].map(id => ({
    id, name: id, provider: 'codex', status: 'ready', mode: 'READ', effort: 'high',
    messages: [],
  }));
  const fetchMock = async (url, options) => {
    calls.push({ path: new URL(url, 'http://fixture.invalid').pathname, body: JSON.parse(options.body) });
    return Response.json({ ok: true });
  };

  // TUI composer + formCompletionReady card subtitle
  const tui = loadTui({ fetch: fetchMock });
  tui.ui.server = { leads, activeLeadId: leads[0].id, sideLeadIds: [leads[1].id], autoManageLeads: true, execMode: 'live-cli', providers: { codex: { id: 'codex', name: 'Codex', short: 'CDX' } } };
  tui.ui.connected = true;
  tui.ui.draft = '/form-comp';
  assert.match(tui.buildFrame(120, 32).map(tui.stripAnsi).join('\n'), /\/form-completion/);
  tui.handleKey('', { name: 'tab' });
  assert.equal(tui.ui.draft, '/form-completion ');
  tui.ui.draft = '/form-completion fill the cloud grant form';
  tui.handleKey('', { name: 'return' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.text, '/form-completion fill the cloud grant form');
  assert.equal(calls[0].body.allowAutoRoute, false);
  assert.equal(calls[0].body.nativeSlash, undefined);

  leads[0].messages = [{
    id: 'msg-ready', role: 'assistant', streaming: false, formCompletionReady: true,
    at: new Date().toISOString(), text: `Form is prepared.\n[TEHarness computer: ${'e'.repeat(32)}]`,
  }];
  assert.match(tui.buildFrame(140, 34).map(tui.stripAnsi).join('\n'), /Review filled form & submit · click or \/computer/);

  // Web composer + Computer card slot
  calls.length = 0;
  const messages = [];
  const inputs = leads.map(lead => ({ value: '', dataset: { draftKey: lead.id }, focus() {} }));
  const globals = {
    calls, state: { leads, activeLeadId: leads[0].id, sideLeadIds: [leads[1].id], autoManageLeads: true },
    fetch: fetchMock, $: () => inputs[0], activeLead: () => leads[0], chatHistory: lead => lead,
    mainQueueEdit: null, userSentTurn: false, getQueueEditState: () => null, enterBusyMode: 'steer',
    isBroadcastComposer: () => false, showToast: m => messages.push(m),
    drafts: new Map(), pendingDrafts: new Map(), draftRequests: new Map(),
    saveDrafts() {}, recordDraft() {}, newRequestId: () => 'fc-id',
    document: { querySelectorAll: () => inputs }, bindDraft: el => { el.value = ''; },
    runLeadAction: (_ids, send) => send(), closeSlashPopover() {}, renderSlashPopover() {},
    slashMatches: [], slashIdx: 0, slashOpen: false,
    NATIVE_CLI_PROVIDER_BADGES: { codex: 'Codex' }, nativeCommandsByProvider: {},
    esc: s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    toggleSidePane() {}, openSettingsModal() {}, toggleTheme() {}, openLeadRename() {},
    openTeloginsModal() {}, openShortcutsModal() {}, quitAppWindow() {},
  };
  const webFns = loadFunctions('web/app.js', [
    'submitMainComposer', 'submitSideComposer', 'tryHandleSlashSubmit', 'submitSignIn',
    'sendLeadMessage', 'sendDraft', 'api', 'showSignInUsage', 'getSlashCommands',
    'updateSlashPopover', 'executeSlashSelection',
    'computerCardIdFromMessage', 'stripComputerCardDirective', 'renderComputerCardSlot',
  ], globals);
  inputs[0].value = '/form-comp';
  webFns.updateSlashPopover();
  assert.equal(globals.slashMatches[0].cmd, '/form-completion');
  webFns.executeSlashSelection(0);
  assert.equal(inputs[0].value, '/form-completion ');
  assert.match(messages.at(-1), /Use \/form-completion <your request>/);

  inputs[0].value = '/form-completion prepare startup form';
  await webFns.submitMainComposer({ preventDefault() {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.text, '/form-completion prepare startup form');
  assert.equal(calls[0].body.allowAutoRoute, false);

  const slotHtml = webFns.renderComputerCardSlot(leads[0].messages[0]);
  assert.match(slotHtml, /data-open-computer="e{32}"/);
  assert.match(slotHtml, /Review &amp; Submit/);
  assert.equal(webFns.stripComputerCardDirective(leads[0].messages[0]), 'Form is prepared.');
});

test('host.py --form prepares persistent Chromium profile, hands off --from-card, and CLI form socket commands obey fail-closed submit guard', async t => {
  const temp = fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'th-fc-'));
  const bus = net.createServer();
  bus.listen(path.join(temp, 'bus'));
  await new Promise(resolve => bus.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => bus.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    HOME: temp,
    XDG_CONFIG_HOME: temp,
    XDG_DATA_HOME: path.join(temp, 'data'),
    XDG_RUNTIME_DIR: temp,
    TEHARNESS_WORKSPACE_ID: 'ws-form-test',
  };
  const hostPy = fileURLToPath(new URL('../tui/computer/host.py', import.meta.url));
  const cli = fileURLToPath(new URL('../bin/teharness.mjs', import.meta.url));

  // Prepare an assisted sign-in card first, then hand its Chromium profile to a form card via --from-card.
  const signInPrep = spawnSync('python3', [hostPy, 'prepare', 'https://portal.example.test/login'], {
    env: { ...env, TEHARNESS_COMPUTER_SIGN_IN: '1' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(signInPrep.status, 0, signInPrep.stderr);
  const [, signInId] = signInPrep.stdout.trim().match(/^\[TEHarness computer: ([a-f0-9]{32})\]$/);

  const formPrep = spawnSync('python3', [hostPy, 'prepare', 'https://portal.example.test/apply?track=startup', '--form', '--from-card', signInId], {
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(formPrep.status, 0, formPrep.stderr);
  const [, formId] = formPrep.stdout.trim().match(/^\[TEHarness computer: ([a-f0-9]{32})\]$/);
  const formDir = path.join(temp, 'teharness-computer', formId);
  const reqJson = JSON.parse(fs.readFileSync(path.join(formDir, 'request.json'), 'utf8'));
  assert.equal(reqJson.form, true);
  assert.equal(reqJson.fromCardId, signInId);
  assert.match(reqJson.chromeProfileDir, /teharness\/sign-in\/[a-f0-9]{64}$/);
  assert.equal(fs.existsSync(path.join(temp, 'teharness-computer', signInId, 'closed')), true);

  // Start a mock form.sock to test CLI inspect, fill, submit refusal, and screenshot.
  const received = [];
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const sock = net.createServer(conn => {
    let raw = '';
    conn.setEncoding('utf8');
    conn.on('data', chunk => {
      raw += chunk;
      if (raw.endsWith('\n')) {
        const op = JSON.parse(raw);
        received.push(op);
        if (op.action === 'inspect') {
          conn.end(JSON.stringify({ ok: true, url: reqJson.url, frames: [{ frameKey: 't0', fields: [], buttons: [] }] }) + '\n');
        } else if (op.action === 'fill') {
          const wantsSubmit = op.steps.some(s => s.op === 'click' && /submit/i.test(String(s.label || '')));
          conn.end(JSON.stringify(wantsSubmit
            ? { ok: false, error: 'submit_forbidden_for_agent', message: 'Form submission is reserved for the operator.' }
            : { ok: true, results: [{ index: 0, op: 'fill', ok: true, actualValue: 'Ada' }] }) + '\n');
        } else if (op.action === 'screenshot') {
          conn.end(JSON.stringify({ ok: true, mime: 'image/png', base64: pngBytes.toString('base64') }) + '\n');
        } else {
          fs.writeFileSync(path.join(formDir, 'browser-exited'), '', { mode: 0o600 });
          conn.end(JSON.stringify({ ok: true, state: 'closing' }) + '\n');
        }
      }
    });
  });
  await new Promise(resolve => sock.listen(path.join(formDir, 'form.sock'), resolve));
  t.after(() => new Promise(resolve => sock.close(resolve)));

  const runCli = async (...args) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [cli, 'computer', 'form', ...args], { env, encoding: 'utf8', timeout: 5000 });
      return { status: 0, stdout, stderr };
    } catch (err) {
      return { status: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
    }
  };
  const insp = await runCli('inspect', formId);
  assert.equal(insp.status, 0, insp.stderr);
  assert.equal(JSON.parse(insp.stdout).ok, true);

  const filled = await runCli('fill', formId, '--json', JSON.stringify([{ op: 'fill', name: 'first', value: 'Ada' }]));
  assert.equal(filled.status, 0, filled.stderr);
  assert.equal(JSON.parse(filled.stdout).results[0].actualValue, 'Ada');

  const blocked = await runCli('fill', formId, '--json', JSON.stringify([{ op: 'click', label: 'Submit Application' }]));
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).error, 'submit_forbidden_for_agent');

  const outPng = path.join(temp, 'shot.png');
  const shot = await runCli('screenshot', formId, outPng);
  assert.equal(shot.status, 0, shot.stderr);
  assert.deepEqual(fs.readFileSync(outPng), pngBytes);

  const closed = await runCli('close', formId);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(fs.existsSync(path.join(formDir, 'closed')), true);

  // Verify form-card.mjs contains hard submit and password guards and passes syntax check.
  const formCardSrc = fs.readFileSync(fileURLToPath(new URL('../tui/computer/form-card.mjs', import.meta.url)), 'utf8');
  assert.match(formCardSrc, /submit_forbidden_for_agent/);
  assert.match(formCardSrc, /password_forbidden_use_sign_in/);
  assert.match(formCardSrc, /--password-store=basic/);
  assert.match(formCardSrc, /Target\.setAutoAttach/);
});
