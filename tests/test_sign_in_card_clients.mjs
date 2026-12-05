// Owner, 2026-12-05: every /sign-in is answered by a TEVault or Computer card (or a site card when
// the website is not known yet), shown by the TUI and the web app themselves. A card row or button
// sends the same local /sign-in command the composer would. The incident's U+258F caret glyph (a
// copied composer caret) must never reach the clipboard or hide /sign-in.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFunctions, loadTui } from './ui-vm.mjs';
import { vaultRequestSlot, mountVaultRequests } from '../web/vault-chat.js';

const at = new Date().toISOString();
const siteCard = { command: '/sign-in', workspaceId: null, kind: 'site', host: 'lead',
  candidates: [{ site: 'www.npmjs.com', source: 'blocker' }, { site: 'login.example.test', source: 'tevault', saved: true }] };
const chooseCard = { command: '/sign-in', workspaceId: null, kind: 'tevault', host: 'lead', site: 'two.example.test',
  url: 'https://two.example.test/', choose: true, accounts: [
    { label: 'personal@example.com', login: true, session: false },
    { label: 'business@example.com', login: true, session: true }] };
const vaultCard = { command: '/sign-in', workspaceId: null, kind: 'tevault', host: 'lead', site: 'login.example.test',
  url: 'https://login.example.test/', account: 'owner@example.com',
  accounts: [{ label: 'owner@example.com', login: true, session: false }] };
const hubCard = { command: '/sign-in', workspaceId: null, kind: 'computer', host: 'hub', site: 'none.example.test',
  cardId: 'c'.repeat(32), note: 'Opens on this hub computer: WIN-PAIR (where this lead runs) cannot show the browser card here.' };
const resetCard = { ...siteCard, command: '/reset-password' };

const reply = (id, text, signInCard) => ({ id, role: 'assistant', streaming: false, at, text, signInCard });

function terminal(main, side) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ path: new URL(url, 'http://fixture.invalid').pathname, method: options.method, body: JSON.parse(options.body || '{}') });
    return Response.json({ ok: true });
  };
  const tui = loadTui({ fetch });
  const leads = [
    { id: 'lead-main', name: 'main', provider: 'codex', model: 'gpt-6.2-astra', status: 'ready', mode: 'ACT', effort: 'xhigh',
      branch: 'main', workspaceId: null, messages: [{ id: 'u1', role: 'user', at, text: '/sign-in' }, ...main] },
    { id: 'lead-side', name: 'side', provider: 'claude', model: 'fable', status: 'ready', mode: 'ACT', effort: 'high',
      branch: 'main', workspaceId: null, messages: [{ id: 'u2', role: 'user', at, text: '/sign-in two.example.test' }, ...side] },
  ];
  Object.assign(tui.ui, { connected: true, view: 'leads', showSideChats: true });
  tui.ui.server = { activeLeadId: 'lead-main', sideLeadIds: ['lead-side'], leads, autoManageLeads: true, execMode: 'live-cli',
    providers: { codex: { id: 'codex', name: 'Codex', short: 'CDX' }, claude: { id: 'claude', name: 'Claude', short: 'CLD' } } };
  const frame = () => tui.buildFrame(160, 48);
  const screen = () => frame().map(tui.stripAnsi).join('\n');
  // Click the card row that shows `text` (main or side card, by label).
  const click = async (label, text) => {
    const lines = frame().map(tui.stripAnsi);
    const hit = tui.ui.hitBoxes.find(box => box.label === label && (lines[box.row - 1] || '').includes(text));
    assert.ok(hit, label + ' row "' + text + '" is clickable; rows: ' +
      tui.ui.hitBoxes.filter(box => box.label === label).map(box => JSON.stringify(lines[box.row - 1] || '')).join(' | '));
    await hit.action();
    await new Promise(resolve => setImmediate(resolve));
  };
  return { tui, calls, screen, frame, click };
}

function sent(calls, leadId, text) {
  assert.equal(calls.length, 1, JSON.stringify(calls));
  assert.equal(calls[0].path, '/api/leads/' + leadId + '/message');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body.text, text);
  assert.equal(calls[0].body.allowAutoRoute, false);
  assert.ok(calls[0].body.requestId);
  calls.length = 0;
}

test('TUI draws the site card and a click sends /sign-in for that site; Another website edits the composer', async () => {
  const { tui, calls, screen, click } = terminal([reply('r1', 'Choose the website to sign in to.', siteCard)], []);
  const view = screen();
  assert.match(view, /TEVAULT · SIGN IN/);
  assert.match(view, /Choose the website to sign in to/);
  assert.match(view, /▸ www\.npmjs\.com/);
  assert.match(view, /▸ login\.example\.test · saved in TEVault/);
  assert.doesNotMatch(view, /Enter \/sign-in|Use \/sign-in/);
  await click('SignInCard', 'www.npmjs.com');
  sent(calls, 'lead-main', '/sign-in www.npmjs.com');
  await click('SignInCard', 'Another website');
  assert.equal(calls.length, 0);
  assert.equal(tui.ui.draft, '/sign-in ');
});

test('TUI TEVault cards: two accounts are a choice, one account signs in with TEVault, in main and side chats', async () => {
  const { calls, screen, click } = terminal([reply('r1', 'Sign in to login.example.test with TEVault.', vaultCard)],
    [reply('r2', 'Choose the TEVault account for two.example.test on the card below.', chooseCard)]);
  const view = screen();
  assert.match(view, /TEVAULT · SAVED LOGIN/);
  assert.match(view, /Choose the account for/);
  assert.match(view, /▸ personal@example\.com · login/);
  assert.match(view, /▸ Sign in with TEVault/);
  await click('SignInCard', 'Sign in with TEVault');
  sent(calls, 'lead-main', '/sign-in https://login.example.test/ as owner@example.com');
  await click('SideSignInCard', 'business@example.com');
  sent(calls, 'lead-side', '/sign-in https://two.example.test/ as business@example.com');
});

test('TUI says on the card when the browser opened on the hub computer, and password recovery keeps its command', async () => {
  const { calls, screen, click } = terminal([reply('r1', 'Sign in to none.example.test in the Computer card.', hubCard)],
    [reply('r2', 'Choose the website for password recovery.', resetCard)]);
  const view = screen();
  assert.match(view, /COMPUTER · SIGN-IN PAGE/);
  assert.match(view, /Opens on this hub computer/);
  assert.match(view, /▸ Open browser/);
  await click('SideSignInCard', 'www.npmjs.com');
  sent(calls, 'lead-side', '/reset-password www.npmjs.com');
});

test('TUI copy never carries the composer caret, and Enter on a pasted "/sign-in\u258F" still sends /sign-in', async () => {
  const { tui, calls, frame } = terminal([], []);

  for (const [draft, text] of [['/sign-in\u258F', '/sign-in'], ['/sign-in we need to get the npm release out\u258F', '/sign-in we need to get the npm release out']]) {
    tui.ui.draft = draft;
    tui.ui.cursor = draft.length;
    tui.handleKey('', { name: 'return' });
    await new Promise(resolve => setImmediate(resolve));
    sent(calls, 'lead-main', text);
  }

  tui.ui.draft = '/sign-in';
  tui.ui.cursor = tui.ui.draft.length;
  const raw = frame().find(line => tui.stripAnsi(line).includes('/sign-in\u258F'));
  assert.ok(raw, 'the composer draws its caret as U+258F');
  assert.equal(typeof tui.copyableRenderedLine, 'function', 'copies go through copyableRenderedLine');
  const copied = tui.copyableRenderedLine(raw);
  assert.match(copied, /\/sign-in/);
  assert.doesNotMatch(copied, /\u258F/);
});

test('web card renders the same actions as buttons and a click or the site form sends /sign-in locally', async () => {
  const lead = { id: 'lead-main', workspaceId: null };
  const site = vaultRequestSlot(lead, reply('r1', 'Choose the website to sign in to.', siteCard));
  assert.match(site, /class="chat-vault-request chat-signin-card" data-signin-kind="site"/);
  assert.match(site, /data-sign-in-send="\/sign-in www\.npmjs\.com"/);
  assert.match(site, /data-sign-in-send="\/sign-in login\.example\.test"/);
  assert.match(site, /data-sign-in-site-form/);
  const choose = vaultRequestSlot(lead, reply('r2', 'Choose the TEVault account.', chooseCard));
  assert.match(choose, /data-sign-in-send="\/sign-in https:\/\/two\.example\.test\/ as personal@example\.com"/);
  assert.match(choose, /data-sign-in-send="\/sign-in https:\/\/two\.example\.test\/ as business@example\.com"/);
  const vault = vaultRequestSlot(lead, reply('r3', 'Sign in with TEVault.', vaultCard));
  assert.match(vault, /data-sign-in-send="\/sign-in https:\/\/login\.example\.test\/ as owner@example\.com">Sign in with TEVault/);
  const hub = vaultRequestSlot(lead, reply('r4', 'Opened.\n[TEHarness computer: ' + 'd'.repeat(32) + ']', hubCard));
  assert.match(hub, /data-open-computer="c{32}"/);
  assert.match(hub, /Opens on this hub computer/);
  assert.equal(vaultRequestSlot({ id: 'x', workspaceId: 'other' }, reply('r5', 'x', siteCard)), '', 'cards stay in their workspace');
  assert.doesNotMatch(site + choose + vault + hub, /password=|cookie|token/i);

  const handlers = { click: [], submit: [], focusout: [] };
  const posted = [];
  const saved = { document: globalThis.document, fetch: globalThis.fetch };
  globalThis.document = { addEventListener: (type, fn) => handlers[type]?.push(fn), dispatchEvent() {} };
  globalThis.fetch = async (url, options) => { posted.push({ url, body: JSON.parse(options.body) }); return Response.json({ ok: true }); };
  try {
    mountVaultRequests();
    const status = { textContent: '' };
    const slot = { dataset: { signInLead: 'lead-main' }, querySelector: () => status };
    const button = { dataset: { signInSend: '/sign-in www.npmjs.com' }, disabled: false, closest: sel => sel === '.chat-signin-card' ? slot : null };
    const click = { target: { closest: sel => sel === '[data-sign-in-send]' ? button : null }, stopPropagation() {} };
    for (const fn of handlers.click) fn(click);
    const form = { dataset: { signInCommand: '/sign-in' }, elements: { site: { value: ' none.example.test ' } }, closest: () => slot };
    for (const fn of handlers.submit) fn({ target: { closest: sel => sel === '[data-sign-in-site-form]' ? form : null }, preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    globalThis.document = saved.document;
    globalThis.fetch = saved.fetch;
  }
  assert.deepEqual(posted.map(p => [p.url, p.body.text, p.body.allowAutoRoute]), [
    ['/api/leads/lead-main/message', '/sign-in www.npmjs.com', false],
    ['/api/leads/lead-main/message', '/sign-in none.example.test', false],
  ]);
});

test('web composer still treats "/sign-in\u258F" (the incident paste) as /sign-in, not a routed prompt', async () => {
  const calls = [];
  const lead = { id: 'lead-main', name: 'main', provider: 'codex', status: 'ready', mode: 'ACT', effort: 'high', messages: [] };
  const input = { value: '', dataset: { draftKey: lead.id }, focus() {} };
  const globals = {
    state: { leads: [lead], activeLeadId: lead.id, autoManageLeads: true },
    fetch: async (url, options) => { calls.push({ path: new URL(url, 'http://fixture.invalid').pathname, body: JSON.parse(options.body) }); return Response.json({ ok: true }); },
    $: () => input, activeLead: () => lead, chatHistory: l => l,
    mainQueueEdit: null, userSentTurn: false, getQueueEditState: () => null, enterBusyMode: 'steer',
    isBroadcastComposer: () => false, showToast() {}, drafts: new Map(), pendingDrafts: new Map(), draftRequests: new Map(),
    saveDrafts() {}, recordDraft() {}, newRequestId: () => 'fixture-id',
    document: { querySelectorAll: () => [input] }, bindDraft: el => { el.value = ''; },
    runLeadAction: (_ids, send) => send(), closeSlashPopover() {}, renderSlashPopover() {},
    slashMatches: [], slashIdx: 0, slashOpen: false, NATIVE_CLI_PROVIDER_BADGES: { codex: 'Codex' },
    nativeCommandsByProvider: { codex: [] }, toggleSidePane() {}, openSettingsModal() {}, toggleTheme() {}, openLeadRename() {},
    openTeloginsModal() {}, openShortcutsModal() {}, quitAppWindow() {},
    resolveGuiNativeCommand: () => null, findOtherGuiProvidersForCmd: () => [], submitNativeSlashCommand() {},
  };
  const web = loadFunctions('web/app.js', ['submitMainComposer', 'tryHandleSlashSubmit', 'submitSignIn', 'sendLeadMessage',
    'sendDraft', 'api', 'showSignInUsage', 'getSlashCommands'], globals);
  for (const text of ['/sign-in\u258F', '/sign-in we need to get the npm release out\u258F', '/reset-password\u200B']) {
    input.value = text;
    await web.submitMainComposer({ preventDefault() {}, target: { closest: () => null } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1, text);
    assert.equal(calls[0].path, '/api/leads/lead-main/message');
    assert.match(calls[0].body.text, /^\/(?:sign-in|reset-password)/);
    assert.equal(calls[0].body.allowAutoRoute, false, 'sent as a sign-in command: ' + JSON.stringify(text));
    calls.length = 0;
  }
});

test('S2 regression: web sign-in card validates cardId & account labels and prevents double-submit races', async () => {
  const lead = { id: 'lead-s2', workspaceId: null };
  const badCard = {
    command: '/sign-in', workspaceId: null, kind: 'tevault', host: 'lead', site: 'two.example.test',
    url: 'https://two.example.test/', choose: true, cardId: 'not-a-valid-32-hex-id',
    accounts: [
      { label: 'good@example.com', login: true, session: false },
      { label: 'bad label --inject', login: true, session: false },
      { label: 'evil\naccount', login: true, session: false },
    ],
  };
  const html = vaultRequestSlot(lead, reply('a-s2-1', 'Choose account.', badCard));
  assert.match(html, /good@example\.com/);
  assert.doesNotMatch(html, /bad label/);
  assert.doesNotMatch(html, /evil/);
  assert.doesNotMatch(html, /data-open-computer=/);

  const badOpenCard = {
    command: '/sign-in', workspaceId: null, kind: 'computer', host: 'lead', site: 'none.example.test',
    url: 'https://none.example.test/', cardId: 'xyz-bad-id', account: 'invalid account',
  };
  const html2 = vaultRequestSlot(lead, reply('a-s2-2', 'Open card.', badOpenCard));
  assert.doesNotMatch(html2, /data-open-computer=/);
  assert.doesNotMatch(html2, /invalid account/);

  let releaseFetch;
  const fetchCalls = [];
  const origDocument = globalThis.document;
  const origFetch = globalThis.fetch;
  const listeners = new Map();
  globalThis.document = {
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
    dispatchEvent() {},
  };
  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url, body: JSON.parse(opts.body) });
    await new Promise((resolve) => { releaseFetch = resolve; });
    return Response.json({ ok: true });
  };
  try {
    mountVaultRequests();
    const statusEl = { textContent: '' };
    const slot = { dataset: { signInLead: 'lead-s2' }, querySelector: () => statusEl };
    const btn = { disabled: false, dataset: { signInSend: '/sign-in https://two.example.test/ as good@example.com' }, closest: (sel) => (sel === '.chat-signin-card' ? slot : null) };
    const clickEvt = { target: { closest: (sel) => (sel === '[data-sign-in-send]' ? btn : null) }, stopPropagation() {} };
    for (const fn of listeners.get('click') || []) fn(clickEvt);
    for (const fn of listeners.get('click') || []) fn(clickEvt);
    assert.equal(fetchCalls.length, 1, 'second click while in flight must be ignored');
    assert.equal(btn.disabled, true, 'button must be disabled while in flight');
    releaseFetch();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(btn.disabled, false, 'button re-enables after completion');
  } finally {
    globalThis.document = origDocument;
    globalThis.fetch = origFetch;
  }
});
