/** Owner's list of 23 December: a calmer header, and text selections that
 *  scroll in the chat and in the message box, with the mouse and with Alt+Left and Alt+Right. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTui } from './ui-vm.mjs';

const W = 150, H = 40;
function open({ side = false, rail = true, turns = 40 } = {}) {
  const timers = new Set(), clip = [];
  const tui = loadTui({
    fetch: async () => Response.json({ ok: true, items: [] }),
    createAwayView: () => ({ banner: null, dismiss: () => false, scroll: () => false, saveExit() {} }),
    globals: {
      Buffer, process: { argv: ['node', 'tui', '--url', 'http://fixture.invalid'], env: {}, stdin: {}, stdout: { write() {} } },
      setInterval: (fn) => { const t = { fn, unref() {} }; timers.add(t); return t; },
      clearInterval: (t) => timers.delete(t),
      setTimeout: () => ({ unref() {} }), clearTimeout() {},
    },
  });
  const messages = (who) => Array.from({ length: turns }, (_, i) => ({ id: `${who}${i}`, role: i % 2 ? 'assistant' : 'user', text: `${who} line ${i} of the talk` }));
  const lead = (id, name) => ({ id, name, provider: 'gpu', model: 'glimmer', status: 'ready', mode: 'ACT', workspace: '~/work', branch: 'main', workers: [], diffs: [], asks: [], messages: messages(id), modelInstance: { target: 'desktop' } });
  Object.assign(tui.ui, { connected: true, view: 'leads', modal: null, draft: '', cursor: 0, showSideChats: side, showLeftRail: rail, theme: 'dark', themeExplicit: true });
  tui.ui.server = { activeLeadId: 'a', sideLeadIds: side ? ['b'] : [], execMode: 'live-cli', board: [], leads: [lead('a', 'Painter'), lead('b', 'Gardener')],
    cloudAccount: { profile: '95', balanceCu: 0, freeSlots: 0 },
    providers: { gpu: { id: 'gpu', name: 'TE Instance Manager', short: 'GPU', models: [] } }, telogins: { accounts: [] } };
  const draw = () => tui.buildFrame(W, H).map(tui.stripAnsi);
  const key = (name, more = {}) => tui.handleKey('', { name, shift: false, ctrl: false, meta: false, ...more });
  const type = (text) => { for (const ch of text) tui.handleKey(ch, { name: ch, shift: false, ctrl: false, meta: false }); };
  const find = (rows, text) => { const row = rows.findIndex((r) => r.includes(text)); return row < 0 ? null : { row: row + 1, col: rows[row].indexOf(text) + 1 }; };
  const before = timers.size;
  return { tui, ui: tui.ui, draw, key, type, find, timers, scrolling: () => timers.size > before, tick: (n = 1) => { for (let i = 0; i < n; i++) for (const t of [...timers].slice(before)) t.fn(); }, copied: () => tui.selection.text(), point: (...a) => tui.selection.point(...a) };
}

test('the header names the lead and the model; no account and no balance', () => {
  const t = open(), rows = t.draw();
  const head = rows.slice(1, 7).join('\n');
  assert.ok(t.find(rows, 'Painter'));
  assert.doesNotMatch(head, /\bCU\b|\[95/);
  assert.match(head, /TE Instance Manager/);
});

test('Tab opens the side chat and goes between the chats; Ctrl+B and Alt+L show and hide the list of leads', () => {
  const t = open({ side: true });
  t.ui.showSideChats = false;
  t.type('hello');
  t.key('tab');
  assert.deepEqual([t.ui.showSideChats, t.ui.composerTarget, t.ui.showLeftRail], [true, 'b', true]);
  assert.ok(t.find(t.draw(), ' Tab '), 'the side chat names the key');
  t.key('tab');
  assert.deepEqual([t.ui.showSideChats, t.ui.composerTarget, t.ui.showLeftRail, t.ui.draft], [true, 'main', true, 'hello']);
  t.key('b', { ctrl: true });
  assert.deepEqual([t.ui.showLeftRail, t.ui.showSideChats], [false, true]);
  t.key('l', { meta: true });
  assert.equal(t.ui.showLeftRail, true);
});

test('without the list the chat and its text take the whole width', () => {
  const t = open({ rail: false }), rows = t.draw();
  const line = rows.find((r) => r.includes('a line 39'));
  assert.ok(!/^ {3}/.test(line) && !/ {3}$/.test(line), JSON.stringify(line));
  const words = Array.from({ length: 90 }, (_, i) => `w${i}`).join(' ');
  t.ui.server.leads[0].messages.push({ id: 'long', role: 'assistant', text: words });
  const first = t.draw().find((r) => r.includes('w0 w1 '));
  assert.ok(first.trimEnd().replace(/[\s│]+$/, '').length > W - 14, JSON.stringify(first));
  for (const row of t.draw()) assert.equal(t.tui.cellLen(row), W);
  assert.ok(!/^ {3}/.test(open().draw().find((r) => r.includes('a line 39'))), 'none beside the list');
});

for (const rail of [true, false]) test(`a drag past the edge of the chat scrolls it and keeps the start (list ${rail ? 'shown' : 'hidden'})`, () => {
  const t = open({ rail });
  const at = t.find(t.draw(), 'a line 39');
  t.point('down', at.col, at.row, 0);
  t.point('move', at.col, 2, 32);
  assert.ok(t.scrolling(), 'the chat goes on scrolling while the pointer rests');
  for (let i = 0; i < 12; i++) { t.tick(); t.draw(); }
  assert.ok(t.ui.scrollOffset > 12, `offset ${t.ui.scrollOffset}`);
  t.point('up', at.col, 2, 0);
  assert.equal(t.scrolling(), false);
  const text = t.copied();
  for (const i of [33, 34, 35, 36, 37, 38]) assert.ok(text.includes(`a line ${i} of the talk`), `line ${i} in\n${text}`);
  assert.doesNotMatch(text, /[┃│]/, 'the bar beside the text is not copied');
  // and back down again
  t.draw();
  t.point('down', 60, 12, 0);
  t.point('move', 60, H, 32);
  for (let i = 0; i < 200; i++) { t.tick(); t.draw(); }
  assert.equal(t.ui.scrollOffset, 0, 'down to the newest line');
  t.point('up', 60, H, 0);
  assert.ok(t.copied().includes('a line 38'));
});

test('the wheel during a drag takes the selection along; new output does not move it', () => {
  const t = open();
  const at = t.find(t.draw(), 'a line 39');
  t.point('down', at.col, at.row, 0);
  t.point('move', at.col + 9, at.row - 2, 32);
  t.draw();
  for (let i = 0; i < 6; i++) { t.key('scroll-up'); t.draw(); }
  const text = t.copied();
  assert.ok(text.includes('a line 37'), text);
  t.point('up', at.col + 9, at.row - 2, 0);
  const kept = t.copied(), leads = t.ui.server.leads;
  t.ui.server = { ...t.ui.server, leads: [{ ...leads[0], messages: [...leads[0].messages, { id: 'new', role: 'assistant', text: 'one more' }] }, leads[1]] };
  t.draw();
  assert.equal(t.copied(), kept);
});

test('the side chat scrolls under a drag as well', () => {
  const t = open({ side: true });
  const at = t.find(t.draw(), 'b line 39');
  t.point('down', at.col, at.row, 0);
  t.point('move', at.col, 1, 32);
  for (let i = 0; i < 12; i++) { t.tick(); t.draw(); }
  assert.ok(t.ui.sideScrollOffset > 5);
  t.point('up', at.col, 1, 0);
  assert.ok(t.copied().includes('b line 37 of the talk'), t.copied());
  assert.ok(!t.copied().includes('a line'));
});

test('Alt+Left and Alt+Right select the draft letter by letter from the cursor', () => {
  const t = open();
  t.type('one two three');
  for (let i = 0; i < 5; i++) t.key('left', { meta: true });
  assert.equal(t.copied(), 'three');
  t.key('right', { meta: true });
  assert.equal(t.copied(), 'hree');
  t.type('X');
  assert.equal(t.ui.draft, 'one two tX');
  t.key('home');
  for (let i = 0; i < 4; i++) t.key('right', { meta: true });
  assert.equal(t.copied(), 'one ');
  t.key('backspace');
  assert.equal(t.ui.draft, 'two tX');
  t.key('right', { meta: true });
  t.key('right');
  assert.deepEqual([t.copied(), t.ui.cursor, t.ui.draft], ['', 1, 'two tX']);
});

const LONG = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ');
test('Alt+Left in a long draft scrolls the text along', () => {
  const t = open();
  t.type(LONG);
  assert.equal(t.find(t.draw(), 'word3 '), null);
  for (let i = 0; i < LONG.length; i++) { t.key('left', { meta: true }); if (i % 40 === 0) t.draw(); }
  assert.ok(t.find(t.draw(), 'word3 '));
  assert.equal(t.copied(), LONG);
});

test('a drag past the left edge of the message box scrolls the text to the left, and to the right again', () => {
  const t = open();
  t.type(LONG);
  const at = t.find(t.draw(), 'word69');
  t.point('down', at.col + 5, at.row, 0);
  t.point('move', 1, at.row, 32);
  assert.ok(t.scrolling());
  for (let i = 0; i < 400 && t.scrolling(); i++) { t.tick(); t.draw(); }
  assert.ok(t.find(t.draw(), 'word0 '), 'the first word is in sight');
  t.point('up', 1, at.row, 0);
  assert.equal(t.copied(), LONG);
  t.draw();
  t.point('down', 5, at.row, 0);
  t.point('move', W, at.row, 32);
  for (let i = 0; i < 400 && t.scrolling(); i++) { t.tick(); t.draw(); }
  t.point('up', W, at.row, 0);
  assert.equal(t.copied(), LONG);
  for (const row of t.draw()) assert.equal(t.tui.cellLen(row), W);
});

test('a finished message is drawn once; a changed one is drawn again', () => {
  const t = open();
  t.draw();
  const lead = t.ui.server.leads[0], messages = lead.messages.map((m) => (m.id === 'a37' ? { ...m, text: 'a new wording' } : m));
  t.ui.server = { ...t.ui.server, leads: [{ ...lead, messages }, t.ui.server.leads[1]] };
  assert.ok(t.find(t.draw(), 'a new wording'));
  messages[37].text = 'changed in place, longer';
  t.ui.scrollOffset = 1; t.draw(); t.ui.scrollOffset = 0;
  assert.ok(t.find(t.draw(), 'changed in place'));
});
