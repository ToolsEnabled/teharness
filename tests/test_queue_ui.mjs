import assert from 'node:assert/strict';
import test from 'node:test';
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

function terminal(fetch) {
  const tui = loadTui({ fetch });
  tui.ui.connected = true;
  tui.ui.server = { activeLeadId: lead.id, sideLeadIds: ['lead-b'], execMode: 'preview', leads: [
    structuredClone(lead), { ...lead, id: 'lead-b', name: 'Pinned fixture', messages: [], queue: { count: 7, previews: [] } },
  ] };
  return tui;
}

test('worker results retain their authorship in both chat panes, including older user-role records', () => {
  for (const role of ['user', 'system']) {
    const result = { id: 'result-1', role, kind: 'worker-result', text: 'Background work completed' };
    const chat = { ...lead, messages: [...lead.messages, result] };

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

test('terminal Enter steers by default and Alt+Q toggles Enter to queue, retrying via durable outbox after a lost HTTP receipt', async () => {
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
  // Durable outbox clears the composer immediately once accepted into the local outbox
  assert.equal(tui.ui.draft, '');
  reject(new Error('connection lost'));
  const deadline = Date.now() + 3000;
  while (calls.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(calls.length, 2, 'Durable outbox must automatically retry after transient network failure');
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
