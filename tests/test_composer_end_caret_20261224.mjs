// Composer caret at the end of a long draft: the caret must stay at the right edge of the box and the
// text must scroll under it, instead of freezing at 75% of the box with the right quarter blank.
// Regression for the prompt-entry-box bug reported 2026-12-24.
import assert from 'node:assert/strict';
import test from 'node:test';

import { formatDurationSec, parseMaxContinuations, parseTurnTimeoutSec } from '../server/lib/turn-defaults.mjs';
import { loadTui } from './ui-vm.mjs';

const models = (ids) => ids.map((id) => ({ id, label: id, short: id, efforts: ['low', 'medium', 'high'] }));

function makeTui(more = {}) {
  const tui = loadTui({
    fetch: async () => Response.json({ ok: true, items: [] }),
    createAwayView: () => ({ banner: null, dismiss() { return false; }, scroll() { return false; }, saveExit() {} }),
    globals: {
      setInterval: () => ({ unref() {} }), setTimeout: () => ({ unref() {} }), clearTimeout() {},
      formatDurationSec, parseMaxContinuations, parseTurnTimeoutSec, ...more,
    },
  });
  tui.ui.connected = true;
  tui.ui.theme = 'dark';
  tui.ui.themeExplicit = true;
  tui.ui.server = {
    activeLeadId: 'lead-main', sideLeadIds: [], execMode: 'preview',
    providers: { antigravity: { id: 'antigravity', name: 'Antigravity', short: 'AGY', models: models(['gemini-4-neon']) } },
    telogins: { accounts: [] },
    leads: [{ id: 'lead-main', name: 'Main Lead', provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', status: 'idle', mode: 'ACT', branch: 'main', workspace: '~/w', workers: [], diffs: [], asks: [], messages: [] }],
  };
  return tui;
}

function composerRowOf(tui, draft, cursor) {
  Object.assign(tui.ui, { view: 'leads', modal: null, draft, cursor: cursor ?? draft.length });
  tui.buildFrame(100, 30);
}

function composerRow(tui, draft, cursor, width = 100, height = 30) {
  tui.ui.view = 'leads';
  tui.ui.modal = null;
  tui.ui.draft = draft;
  tui.ui.cursor = cursor ?? draft.length;
  const rows = tui.buildFrame(width, height).map(tui.stripAnsi);
  const row = rows.find((r) => r.includes('▏'));
  assert.ok(row, `composer row with caret for draft length ${draft.length}`);
  return { row, layout: tui.ui.composerLayout };
}

test('caret stays at the right edge while typing past the box width', () => {
  const tui = makeTui();
  // W=100: innerW=94, viewBudget=93, text starts at column 4, so the caret at the end sits at 4+93=97.
  for (const n of [10, 60, 69, 93, 94, 100, 120, 200]) {
    const { row, layout } = composerRow(tui, 'a'.repeat(n));
    assert.equal(row.indexOf('▏'), 4 + Math.min(n, 93), `caret column for draft length ${n}`);
    assert.equal(layout.visibleEndRaw, n, `visible end for draft length ${n}`);
    assert.equal(layout.visibleStartRaw, Math.max(0, n - 93), `visible start for draft length ${n}`);
    assert.equal(tui.cellLen(row), 100, `row width for draft length ${n}`);
  }
});

test('caret stays at the right edge with a wide final grapheme', () => {
  const tui = makeTui();
  const draft = 'a'.repeat(93) + '😀';
  const { row, layout } = composerRow(tui, draft);
  assert.equal(row.indexOf('▏'), 97, 'caret at right edge after a wide grapheme');
  assert.equal(layout.visibleEndRaw, draft.length);
});

test('text ahead of the cursor still shows, with the caret left of it', () => {
  const tui = makeTui();
  const { row, layout } = composerRow(tui, 'a'.repeat(120), 60);
  assert.equal(row.indexOf('▏'), 64, 'caret at cursor column');
  assert.ok(layout.visibleEndRaw > 60, 'text ahead of the cursor is visible');
  assert.ok(row.indexOf('▏') < 97, 'caret is not pinned to the right edge when text follows');
});

// A window with a proportional font draws the text of the box itself: cells are wider than letters, so a text cut to the
// number of cells stopped at about four fifths of the box and began to scroll there.
test('a window that draws the text itself gets more of it than the box has cells', () => {
  const tui = makeTui({ process: { argv: ['node', 'tui', '--url', 'http://fixture.invalid'], env: {}, stdin: {}, stdout: { drawsText: true } } });
  const told = () => JSON.parse(tui.windowComposerText().match(/^\x1b\]777;(.*)\x07$/s)[1]);
  composerRowOf(tui, 'i'.repeat(250));
  assert.deepEqual([told().text.length, told().start, told().caret], [250, 0, 250]);
  composerRowOf(tui, 'a😀\nb\tc', 3);
  assert.deepEqual([told().text, told().caret], [['a', '😀', '↵', 'b', '→', 'c'], 2]);
  composerRowOf(tui, 'x'.repeat(5000));
  assert.ok(told().text.length < 1000 && told().start + told().caret === 5000, 'only the part around the cursor is sent');
  composerRowOf(tui, '');
  assert.equal(tui.windowComposerText(), '\x1b]777;\x07', 'an empty box has no text to draw');
});
