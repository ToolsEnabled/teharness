import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { needsAttention, needsDetails, needsApprovalEndpoint } from '../web/needs.js';
import { createNeedsTab, installNeedsView } from '../web/needs-view.js';
import { createNeedsTerminal, readNeedsBell, terminalNeedsTitle } from '../tui/lib/needs-terminal.mjs';
import { loadFunctions, loadTui } from './ui-vm.mjs';

const at = n => `2026-12-02T12:0${n}:00.000Z`;
const seed = () => ({
  activeLeadId: 'one',
  execMode: 'preview',
  leads: [{
    id: 'one', name: 'First', provider: 'claude',
    asks: [{ id: 'ask', summary: 'Check <this>', at: at(1) }, { id: 'answered', resolved: true }],
    parkedTurns: [{ replyId: 'reply', reasonKind: 'needs-sign-in', parkedAt: at(3), workerId: 'mirror' },
      { replyId: 'known', reasonKind: 'subscription-limit', resetsAt: at(5), parkedAt: at(1) },
      { replyId: 'unknown', reasonKind: 'subscription-limit', retryAt: at(5), parkedAt: at(1) }],
    workers: [
      { id: 'mirror', status: 'waiting-for-reset', limitInfo: { reasonKind: 'needs-sign-in' } },
      { id: 'sign', name: 'Alpha', status: 'waiting-for-reset', subscriptionWait: { reasonKind: 'needs-sign-in', parkedAt: at(4) } },
      { id: 'parked', status: 'waiting-for-reset', subscriptionWait: { reasonKind: 'subscription-limit', resetsAt: at(7) }, receipt: { limitReached: true } },
      { id: 'limit', name: 'Beta', status: 'stopped', receipt: { limitReached: true }, stoppedAt: at(5) },
      { id: 'continued', status: 'done', receipt: { limitReached: true } },
      { id: 'plain-stop', status: 'stopped' },
      { id: 'resources', status: 'waiting-for-resources' },
    ],
    messages: [{ id: 'out', role: 'assistant', turnStatus: 'stopped: subscription limit reached', stoppedAt: at(6) }],
  }, {
    id: 'two', name: 'Second', provider: 'claude', asks: [{ id: 'later', createdAt: at(7), summary: 'Another question' }],
    approvals: [{ id: 'historical', status: 'pending' }],
  }],
  pendingApprovals: [
    { id: 'live', leadId: 'two', workerId: 'worker', messageId: 'msg', status: 'pending', summary: 'Check tool', requestedAt: at(2) },
    { id: 'timed-out', leadId: 'two', status: 'timed-out' },
    { id: 'removed-lead', leadId: 'lost', status: 'pending' },
  ],
});

test('needs projection covers each actionable state and excludes automatic waits and closed records', () => {
  const state = seed();
  const original = JSON.stringify(state);
  const items = needsAttention(state);
  assert.deepEqual(items.map(item => [item.kind, item.id, item.leadName, item.since]), [
    ['ask', 'ask', 'First', at(1)], ['approval', 'live', 'Second', at(2)],
    ['turn-sign-in', 'reply', 'First', at(3)], ['worker-sign-in', 'sign', 'First', at(4)],
    ['worker-limit', 'limit', 'First', at(5)], ['turn-limit', 'out', 'First', at(6)],
    ['ask', 'later', 'Second', at(7)],
  ]);
  assert.equal(needsApprovalEndpoint(items[1]), '/api/leads/two/workers/worker/approvals/live');
  assert.equal(needsApprovalEndpoint({ ...items[1], workerId: null }), '/api/leads/two/approvals/live');
  assert.equal(JSON.stringify(state), original);
  state.leads[0].messages.push({ id: 'follow-up', role: 'user' });
  assert.ok(!needsAttention(state).some(item => item.id === 'out'));
  assert.deepEqual(needsAttention(undefined), []);
});

test('approval detail keeps the full scrubbed summary before a decision', () => {
  const state = seed();
  const summary = 'Check the operation. '.repeat(7) + 'Verify the final argument';
  state.pendingApprovals[0].summary = summary;
  const item = needsAttention(state).find(row => row.kind === 'approval');
  assert.ok(item.text.endsWith('…'));
  assert.equal(needsDetails(state, item), 'Approval · Second · ' + summary);
});

function fakeDocument() {
  const elements = new Map();
  let title = 'TEHarness — Multi-Lead GUI';
  let titleWrites = 0;
  const doc = { activeElement: null, createElement: () => new Element(doc),
    querySelector: selector => elements.get(selector),
    get title() { return title; },
    set title(value) { titleWrites++; title = value; },
  };
  for (const selector of ['link[rel="icon"]', '#btn-needs', '#needs-panel', '#needs-list',
    '#needs-detail', '#needs-detail-text', '#needs-actions']) elements.set(selector, doc.createElement());
  doc.querySelector('link[rel="icon"]').setAttribute('href', '/assets/brand-icon.svg');
  return { doc, titleWrites: () => titleWrites };
}

class Element {
  constructor(doc) { this.ownerDocument = doc; this.hidden = true; this.children = []; this.handlers = {}; this.attributes = new Map(); }
  append(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, val) { this.attributes.set(key, val); }
  getAttribute(key) { return this.attributes.get(key); }
  addEventListener(event, callback) { this.handlers[event] = callback; }
  querySelector() { return this.querySelectorAll()[0]; }
  querySelectorAll() { return this.children.flatMap(child => child.children); }
  focus() { this.ownerDocument.activeElement = this; }
}

test('GUI sets and clears title and favicon, and leaves the idle title alone', () => {
  const { doc, titleWrites } = fakeDocument();
  const icon = doc.querySelector('link[rel="icon"]');
  const title = createNeedsTab(doc);
  title(0);
  assert.equal(titleWrites(), 0);
  title(2);
  assert.equal(doc.title, '(2) TEHarness');
  assert.equal(icon.getAttribute('href'), '/assets/brand-icon-needs.svg');
  title(2);
  assert.equal(titleWrites(), 1);
  title(0);
  assert.equal(doc.title, 'TEHarness — Multi-Lead GUI');
  assert.equal(icon.getAttribute('href'), '/assets/brand-icon.svg');
});

test('GUI updates the needs projection on authoritative snapshots even with the tab hidden', () => {
  const updates = [];
  const globals = { awaitingSelectionReceipt: null, acceptSnapshot: version => version !== 1, knownUiBuildId: null,
    latestHubSnapshot: null, restoreSelections: [], needsView: { update: value => updates.push(value.snapshotVersion) },
    displaySnapshot() {}, renderAway() {}, document: { hidden: true } };
  const { applyIncomingState } = loadFunctions('web/app.js', ['applyIncomingState'], globals);
  applyIncomingState({ snapshotVersion: 2 });
  applyIncomingState({ snapshotVersion: 1 });
  assert.deepEqual(updates, [2]);
});

test('GUI chip list and keyboard cycling follow the same needs order', () => {
  const { doc } = fakeDocument();
  const visited = [];
  const view = installNeedsView(doc, item => visited.push(item.id));
  view.update(seed());
  const chip = doc.querySelector('#btn-needs');
  const list = doc.querySelector('#needs-list');
  assert.equal(chip.hidden, false);
  assert.equal(chip.textContent, 'Needs you · 7');
  chip.handlers.click();
  assert.equal(chip.getAttribute('aria-expanded'), 'true');
  assert.equal(list.children[0].children[0].textContent, 'Worker Ask · First · Check <this>');
  assert.equal(list.children[1].children[0].textContent, 'Approval · Second · Check tool');
  list.children[0].children[0].handlers.click();
  view.next();
  assert.deepEqual(visited, ['ask', 'live']);
  view.update({ leads: [] });
  assert.equal(chip.hidden, true);
  assert.equal(doc.querySelector('#needs-panel').hidden, true);
});

test('TUI working header displays the exact count and /needs opens the ordered list', async () => {
  const tui = loadTui();
  tui.ui.connected = true;
  tui.ui.server = seed();
  for (const [width, height] of [[144, 40], [80, 24], [40, 16]]) {
    const frame = tui.buildFrame(width, height);
    assert.match(frame.slice(0, 3).map(tui.stripAnsi).join('\n'), /Needs you 7(?=\s|$)/);
    assert.ok(frame.every(line => tui.cellLen(line) === width));
  }
  await tui.handleSlashCommand('/needs');
  assert.equal(tui.ui.modal, 'needs');
  const modal = tui.buildFrame(144, 40).map(tui.stripAnsi).join('\n');
  assert.match(modal, /1\. Worker Ask · First · Check <this>/);
  assert.match(modal, /2\. Approval · Second · Check tool/);
});

test('/needs opens the selected approval on its lead and sends the explicit decision to the item', async () => {
  const state = seed();
  const calls = [];
  const tui = loadTui({ fetch: async (url, opts) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(opts.body);
    calls.push([opts.method, path, body]);
    return Response.json(path === '/api/settings'
      ? { state: { ...state, activeLeadId: body.activeLeadId } } : { ok: true });
  } });
  tui.ui.server = state;
  await tui.handleSlashCommand('/needs 2');
  assert.equal(tui.ui.server.activeLeadId, 'two');
  assert.equal(tui.ui.modal, 'needs-item');
  assert.match(tui.buildFrame(144, 40).map(tui.stripAnsi).join('\n'), /Approval · Second · Check tool/);
  tui.handleKey('d', { name: 'd' });
  await new Promise(setImmediate);
  assert.deepEqual(calls, [
    ['POST', '/api/settings', { activeLeadId: 'two' }],
    ['POST', '/api/leads/two/workers/worker/approvals/live', { decision: 'deny' }],
  ]);
});

function fakeTerminal() {
  const proc = new EventEmitter();
  const output = [];
  Object.assign(proc, {
    env: {}, argv: ['node', 'tui', '--url', 'http://fixture.invalid'], platform: 'linux',
    stdout: { isTTY: true, write: (text, then) => { output.push(text); then?.(); } },
    stdin: { setRawMode() {} },
    exit: code => { proc.exitCode = code; proc.emit('exit', code); },
  });
  const tui = loadTui({ globals: { process: proc, fs: {
    statSync: () => ({ mtimeMs: 0 }), writeSync: (_fd, text) => output.push(text),
  } } });
  return { tui, proc, output };
}

test('TUI title is exact on update and clear, and exit, SIGHUP and crash pop the prior title once', () => {
  const title = '\x1b]2;(7) TEHarness\x1b\\';
  const restored = '\x1b[23;2t';
  assert.equal(terminalNeedsTitle(7), title);
  for (const exit of ['normal', 'SIGHUP', 'crash']) {
    const { tui, proc, output } = fakeTerminal();
    tui.ui.server = seed();
    tui.installTerminalRestoration();
    assert.equal(output[0], '\x1b[22;2t' + title);
    tui.applyHubState({ leads: [] });
    assert.equal(output[1], '\x1b]2;TEHarness\x1b\\');
    if (exit === 'normal') tui.cleanupAndExit();
    if (exit === 'SIGHUP') proc.emit('SIGHUP');
    if (exit === 'crash') proc.emit('exit', 1);
    assert.equal(output.join('').split(restored).length, 2);
    assert.ok(output.at(-1).endsWith(restored));
    if (exit === 'SIGHUP') assert.equal(proc.exitCode, 129);
  }
});

test('terminal bell is silent by default and rings once for a new item when enabled', async () => {
  const home = await mkdtemp(join(tmpdir(), 'needs-bell-test-'));
  try {
    // Extract only the actual preference reader and give it a private directory.
    const { readNeedsBell: privateReader } = loadFunctions('tui/lib/needs-terminal.mjs', ['readNeedsBell'],
      { fs: { readFileSync() { throw new Error('No preference'); } }, path: { join }, userStateDirectory: () => home });
    assert.equal(privateReader(), false);
    assert.equal(typeof readNeedsBell, 'function');
    const output = [];
    const terminal = createNeedsTerminal(text => output.push(text));
    const [first, second, third] = needsAttention(seed());
    terminal.start([]);
    terminal.update([first]);
    terminal.update([first, second]);
    assert.ok(!output.join('').includes('\x07'));
    terminal.setBell(true);
    terminal.update([first, second]);
    terminal.update([first, third]);
    terminal.update([first, third]);
    assert.equal(output.at(-1), '\x07');
    assert.equal(output.join('').split('\x07').length, 2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
