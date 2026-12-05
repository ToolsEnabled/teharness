import assert from 'node:assert/strict';
import test from 'node:test';
import { vaultRequestSlot } from '../web/vault-chat.js';
import { loadFunctions, loadTui } from './ui-vm.mjs';

const queue = {
  count: 5,
  previews: [
    { id: 'queued"1', preview: '<b>quoted & ready</b>', statusLine: '<host> capacity' },
    { id: 'queued2', preview: 'Second message 界' },
    { id: 'queued3', preview: 'Third message' },
  ],
};
const lead = { id: 'lead-a', name: 'Queue fixture', provider: 'claude', mode: 'READ', status: 'working',
  queue, messages: [{ id: 'm1', role: 'user', text: 'Current conversation', at: '2026-01-01T12:00:00Z' }] };

function guiQueue() {
  let innerHTML = '';
  let writes = 0;
  const section = { dataset: {}, contains: () => false, closest: () => null, hidden: true,
    set innerHTML(value) { innerHTML = value; writes++; },
    get innerHTML() { return innerHTML; },
  };
  const renderCache = { chatQueue: '' };
  const source = loadFunctions('web/app.js', [
    'esc', 'leadQueueSignature', 'workerPlacementFingerprint', 'transcriptKey', 'chatHistory', 'computeStateFingerprint', 'renderChatQueue', 'renderChatView',
  ], {
    $: selector => selector === '#chat-queue' ? section : {},
    renderCache, document: { activeElement: null }, scheduleStreamScrollBottom() {},
    activeLead: () => lead, computerChoicesKey: () => '', diffPaneFingerprint: () => '', state: {},
    deferredChatRender: false,
    olderMessagesByLead: new Map(), isLiveOrHonestBackend: () => true,
    expandedStepMsgs: [], expandedThinkMsgs: [], expandedToolMsgs: [], expandedToolItems: [],
    // Preserve the same in-progress transcript throughout the test.
    hasActiveSelectionInside: () => true,
  });
  return { source, section, renderCache, writes: () => writes };
}

test('queue rendering stays reachable from the real chat renderer and escapes all queue fields', () => {
  const { source, section } = guiQueue();
  source.renderChatView();
  assert.equal(section.hidden, false);
  assert.equal(section.dataset.leadId, lead.id);
  assert.deepEqual([...section.innerHTML.matchAll(/chat-queue-position">(\d+)<\/span>/g)].map(match => match[1]), ['1', '2', '3']);
  assert.match(section.innerHTML, /&lt;b&gt;quoted &amp; ready&lt;\/b&gt;/);
  assert.match(section.innerHTML, /&lt;host&gt; capacity/);
  assert.match(section.innerHTML, /data-remove-queue="queued&quot;1"/);
  assert.match(section.innerHTML, /\+2 more/);
  assert.doesNotMatch(section.innerHTML, /<b>quoted|<host>/);
});

test('queue-only edits invalidate both GUI snapshot and queue render caches', () => {
  const { source, section, renderCache, writes } = guiQueue();
  const state = { activeLeadId: lead.id, leads: [lead] };
  const before = source.computeStateFingerprint(state);
  source.renderChatView();
  const beforeKey = renderCache.chatQueue;
  source.renderChatView();
  assert.equal(writes(), 1);
  const item = queue.previews[0];
  queue.previews[0] = { ...item, statusLine: '<peer> capacity' };
  try {
    assert.notEqual(source.computeStateFingerprint(state), before);
    source.renderChatView();
    assert.notEqual(renderCache.chatQueue, beforeKey);
    assert.match(section.innerHTML, /&lt;peer&gt; capacity/);
    assert.equal(writes(), 2);
  } finally {
    queue.previews[0] = item;
  }
  source.renderChatQueue({ ...lead, queue: { count: 0, previews: [] } }, {});
  assert.equal(section.hidden, true);
  assert.equal(section.innerHTML, '');
});

test('a real GUI HTTP 202 clears the draft and announces its queue position', async () => {
  const toasts = [];
  const input = { dataset: { draftKey: 'lead:lead-a' }, value: 'A queued draft' };
  const { api, sendDraft } = loadFunctions('web/app.js', ['api', 'sendDraft'], {
    drafts: new Map(), pendingDrafts: new Map(), draftRequests: new Map(), state: { leads: [lead] },
    saveDrafts() {}, newRequestId: () => 'new-id', showToast: text => toasts.push(text),
    runLeadAction: (_ids, send) => send(),
    fetch: async () => new Response(JSON.stringify({ ok: true, queued: true, position: 2 }), { status: 202 }),
    document: { querySelectorAll: () => [input] }, bindDraft: el => { el.value = ''; },
  });
  assert.equal(typeof api, 'function');
  assert.equal((await sendDraft(input, '/api/leads/lead-a/message', {}, ['lead-a'])).position, 2);
  assert.equal(input.value, '');
  assert.deepEqual(toasts, ['Queued · position 2 · runs after the current turn']);
});

test('the actual GUI side card has a count only when the pinned lead has queued messages', () => {
  const { buildSideWindowElement } = loadFunctions('web/app.js', ['esc', 'chatHistory', 'computerCardIdFromMessage', 'stripComputerCardDirective', 'renderComputerCardSlot', 'buildSideWindowElement'], {
    olderMessagesByLead: new Map(),
    document: { createElement: () => ({ dataset: {}, querySelector: () => null }) },
    getProviderDisplayMeta: () => ({ name: 'Claude' }), resolveLeadModel: () => ({ label: 'Fixture' }),
    buildGroupedModelOptionsHtml: () => '',
  });
  const sideLead = { ...lead, messages: [] };
  assert.match(buildSideWindowElement(sideLead, false).innerHTML, /class="side-queue-badge">5 queued</);
  assert.doesNotMatch(buildSideWindowElement({ ...sideLead, queue: { count: 0 } }, true).innerHTML, /side-queue-badge/);
});

function terminal(fetch) {
  const tui = loadTui({ fetch });
  tui.ui.connected = true;
  tui.ui.server = { activeLeadId: lead.id, sideLeadIds: ['lead-b'], execMode: 'preview', leads: [
    structuredClone(lead), { ...lead, id: 'lead-b', name: 'Pinned fixture', messages: [], queue: { count: 7, previews: [] } },
  ] };
  return tui;
}

test('worker results retain their authorship in both chat panes, including older user-role records', () => {
  const { renderSingleMessageHtml, buildSideWindowElement } = loadFunctions('web/app.js',
    ['esc', 'chatHistory', 'computerCardIdFromMessage', 'stripComputerCardDirective', 'renderComputerCardSlot', 'renderSingleMessageHtml', 'buildSideWindowElement'], {
      vaultRequestSlot, olderMessagesByLead: new Map(),
      document: { createElement: () => ({ dataset: {}, querySelector: () => null }) },
      getProviderDisplayMeta: () => ({ name: 'Claude', short: 'Claude' }),
      resolveLeadModel: () => ({ label: 'Fixture' }), buildGroupedModelOptionsHtml: () => '',
      fmtTime: () => '', renderMd: text => text, renderLiveStatusLine: () => '',
      renderMessageSubscriptionBanner: () => '',
    });
  for (const role of ['user', 'system']) {
    const result = { id: 'result-1', role, kind: 'worker-result', text: 'Background work completed' };
    const chat = { ...lead, messages: [...lead.messages, result] };
    const main = renderSingleMessageHtml(chat, result, true);
    const side = buildSideWindowElement(chat, false).innerHTML;
    assert.match(main, /class="msg-who">Worker result</);
    assert.doesNotMatch(main, /\bis-user\b|>You</);
    assert.match(renderSingleMessageHtml(chat, lead.messages[0], true), /class="msg-who">You</);
    assert.match(side, />Worker result<\/strong>/);
    assert.match(side, />You<\/strong>/);
    assert.doesNotMatch(side, /class="side-msg[^"]*\bis-user[^"]*" data-msg-id="result-1"/);

    const tui = terminal();
    const [mainLead, sideLead] = tui.ui.server.leads;
    mainLead.messages = [...chat.messages];
    sideLead.messages = [{ ...result, id: 'result-2', text: 'Side worker completed' }];
    const lines = tui.buildFrame(168, 46);
    assert.ok(lines.every(line => tui.cellLen(line) === 168));
    const screen = lines.map(tui.stripAnsi).join('\n');
    assert.equal((screen.match(/Worker result/g) || []).length, 2);
    assert.equal((screen.match(/\bYou\b/g) || []).length, 1);
    assert.match(screen, /Background work completed/);
    assert.match(screen, /Side worker completed/);
  }
});

test('the real TUI renders queue rows, the side badge and same-length queued edits at exact cell widths', () => {
  const tui = terminal();
  for (const [width, height] of [[168, 46], [80, 24]]) {
    const lines = tui.buildFrame(width, height);
    assert.equal(lines.length, height);
    assert.ok(lines.every(line => tui.cellLen(line) === width));
    const screen = lines.map(tui.stripAnsi).join('\n');
    assert.match(screen, /Queued 1 · <b>quoted & ready<\/b> · <host> capacity/);
    assert.match(screen, /Queued 2 · Second message 界/);
    assert.match(screen, /\+2 more · \/queue/);
    assert.match(screen, /Current conversation/);
    assert.ok(screen.indexOf('Queued 1 ·') > screen.indexOf('Current conversation'));
    if (width === 168) assert.match(screen, /7 queued/);
    const before = tui.memoKey;
    const row = tui.ui.server.leads[0].queue.previews[0];
    row.statusLine = '<peer> capacity';
    const edited = tui.buildFrame(width, height).map(tui.stripAnsi).join('\n');
    assert.notEqual(tui.memoKey, before);
    assert.match(edited, /<peer> capacity/);
    row.statusLine = '<host> capacity';
  }
});

test('TUI slash dispatch lists, removes by queue ID and clears the composer target', async () => {
  const calls = [];
  const tui = terminal(async (url, options) => {
    const pathname = new URL(url).pathname;
    calls.push([options.method, pathname, options.body]);
    return new Response(JSON.stringify({ ok: true, removed: 4, items: [{ id: 'queued"1', text: 'First' }, { id: 'queued2', text: 'Second' }] }));
  });
  await tui.handleSlashCommand('/queue');
  assert.equal(tui.ui.modal, 'queue');
  assert.equal(tui.ui.queueItems[1].text, 'Second');
  tui.ui.modal = null;
  await tui.handleSlashCommand('/queue remove 2');
  assert.equal(tui.ui.toast.msg, 'Removed queued message 2');
  tui.ui.composerTarget = 'lead-b';
  await tui.handleSlashCommand('/queue clear');
  assert.equal(tui.ui.toast.msg, 'Cleared 4 queued messages');
  assert.deepEqual(calls, [
    ['GET', '/api/leads/lead-a/queue', undefined],
    ['GET', '/api/leads/lead-a/queue', undefined],
    ['DELETE', '/api/leads/lead-a/queue/queued2', undefined],
    ['POST', '/api/leads/lead-b/queue/clear', '{}'],
  ]);
});

test('long GUI transcripts retain every loaded row and show equal-length edits before the tail', () => {
  const messages = Array.from({ length: 64 }, (_, i) => ({ id: 'm' + i, role: 'user', text: 'row-' + String(i).padStart(2, '0') }));
  const chat = { id: 'long', name: 'Long chat', provider: 'codex', messages };
  const history = new Map();
  const transcript = { replaceChildren(bucket) { this.firstElementChild = bucket; } };
  const { renderChatView, buildSideWindowElement, chatHistory, computeStateFingerprint } = loadFunctions('web/app.js', [
    'esc', 'transcriptKey', 'chatHistory', 'computerCardIdFromMessage', 'stripComputerCardDirective', 'renderComputerCardSlot', 'renderChatView', 'buildSideWindowElement', 'computeStateFingerprint', 'leadQueueSignature', 'workerPlacementFingerprint',
    'renderMessageSubscriptionBanner',
  ], {
    vaultRequestSlot, activeLead: () => chat, $: () => transcript, renderChatQueue() {}, state: {}, olderMessagesByLead: history,
    isLiveOrHonestBackend: () => true, expandedStepMsgs: [], expandedThinkMsgs: [], expandedToolMsgs: [], expandedToolItems: [],
    chatBucketCache: new Map(), renderCache: {}, hasActiveSelectionInside: () => false, deferredChatRender: false,
    rememberMarkdownFocus: () => null, codeBlockScope: '', document: { createElement: () => ({ dataset: {}, querySelector: () => null, lastElementChild: {} }) },
    renderSingleMessageHtml: (_lead, m) => '[' + m.text + ']', livePanelScroll: () => null, restoreLivePanelScroll() {},
    scheduleStreamScrollBottom() {}, window: { innerWidth: 1200 }, userSentTurn: false,
    getProviderDisplayMeta: () => ({ name: 'Codex', short: 'CX' }), resolveLeadModel: () => ({ label: 'Fixture' }),
    buildGroupedModelOptionsHtml: () => '', fmtTime: () => '', renderMd: text => text, renderLiveStatusLine: () => '',
    computerChoicesKey: () => '', diffPaneFingerprint: () => '',
  });
  const snapshot = { activeLeadId: chat.id, leads: [chat] };
  const before = computeStateFingerprint(snapshot);
  renderChatView();
  const expected = messages.map(m => m.text);
  for (const html of [transcript.firstElementChild.innerHTML, buildSideWindowElement(chat, false).innerHTML]) {
    assert.deepEqual(html.match(/row-\d+/g), expected);
  }
  messages[0].text = 'NEW-00';
  assert.notEqual(computeStateFingerprint(snapshot), before);
  renderChatView();
  assert.match(transcript.firstElementChild.innerHTML, /NEW-00/);
  messages[32].text = 'NEW-32';
  messages.push({ id: 'm64', role: 'user', text: 'row-64' });
  renderChatView();
  assert.match(transcript.firstElementChild.innerHTML, /NEW-32/);
  assert.doesNotMatch(transcript.firstElementChild.innerHTML, /row-32/);

  // A new snapshot moves the server window forward after the user loaded an older page.
  history.set(chat.id, { start: 10, messages: messages.slice(10, 64) });
  chat.messagesOmitted = 41;
  chat.messages = messages.slice(41);
  assert.deepEqual(Array.from(chatHistory(chat).messages, m => m.id), messages.slice(10).map(m => m.id));
  renderChatView();
  assert.match(transcript.firstElementChild.innerHTML, /Load 10 earlier messages/);
  assert.match(transcript.firstElementChild.innerHTML, /row-10/);
  assert.match(buildSideWindowElement(chat, false).innerHTML, /row-10/);
});

test('terminal Enter steers by default and Alt+Q toggles Enter to queue, retaining the draft and ticket after a lost HTTP receipt', async () => {
  const calls = [];
  let respond, reject;
  const tui = terminal((_url, options) => {
    calls.push(JSON.parse(options.body));
    return new Promise((resolve, fail) => { respond = resolve; reject = fail; });
  });
  const press = (key, meta = false) => tui.handleKey('', { name: key, meta });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  tui.ui.server.leads[0].messages.push({ id: 'active-reply', role: 'assistant', streaming: true });
  assert.equal(tui.ui.enterBusyMode, 'steer');
  tui.ui.draft = 'Follow-up for this turn';
  press('return');
  assert.equal(calls[0].busyAction, 'steer');
  assert.equal(calls[0].expectedReplyId, 'active-reply');
  assert.equal(tui.ui.draft, calls[0].text);
  reject(new Error('connection lost'));
  await settle();
  assert.equal(tui.ui.draft, calls[0].text);
  press('return');
  assert.deepEqual(calls[1], calls[0]);
  respond(Response.json({ ok: true, replayed: true, delivery: 'steered' }));
  await settle();
  assert.equal(tui.ui.draft, '');
  assert.match(tui.ui.toast.msg, /Current turn received/);
  tui.ui.draft = 'After this turn';
  press('q', true);
  assert.equal(tui.ui.enterBusyMode, 'queue');
  assert.equal(calls.length, 2);
  press('return');
  assert.equal(calls[2].busyAction, 'queue');
  assert.notEqual(calls[2].requestId, calls[0].requestId);
  tui.ui.draft = 'Newer edit';
  respond(Response.json({ ok: true, queued: true, position: 1 }, { status: 202 }));
  await settle();
  assert.equal(tui.ui.draft, 'Newer edit');
  assert.match(tui.ui.toast.msg, /Queued for Queue fixture · position 1/);
  press('q', true);
  assert.equal(tui.ui.enterBusyMode, 'steer');
});
