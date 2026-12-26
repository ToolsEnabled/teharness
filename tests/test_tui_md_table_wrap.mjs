// Terminal chat tables (tui/teharness-tui.mjs renderBoxedMdTable): a cell wider than its column wraps onto more
// lines inside the column instead of being cut off with "…"; the box stays closed and every line fits the pane.
// A pane too narrow for any grid shows each row as "Header: value" lines. Loads the real functions into a sandbox
// with colour codes blanked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'tui', 'teharness-tui.mjs'), 'utf8');

function topLevel(name, kind = 'function') {
  const start = kind === 'function' ? src.indexOf(`\nfunction ${name}(`) : src.indexOf(`\nconst ${name} =`);
  assert.ok(start >= 0, `tui/teharness-tui.mjs defines ${name}`);
  const end = kind === 'function' ? src.indexOf('\n}\n', start) + 3 : src.indexOf(';\n', start) + 2;
  return src.slice(start, end);
}

const ctx = {};
vm.createContext(ctx);
vm.runInContext(
  [
    "const blank = new Proxy({}, { get: () => '' }); const C = blank; const RD = blank; const BOLD = ''; const RST = '';",
    'const outsideHero = true;',
    "function uiExt() { return { tableZebraBg: '' }; }",
    'function tokenizeInlineMd(s) { return [{ text: String(s).replace(/\\*\\*|`|~~/g, "") }]; }',
    "function renderStyledLine(spans) { return spans.map((x) => x.text).join(''); }",
    topLevel('ANSI_RE', 'const'),
    topLevel('stripAnsi'),
    topLevel('graphemes', 'const'),
    topLevel('charWidth'),
    topLevel('cellLen'),
    topLevel('truncPlain'),
    topLevel('wrapWords'),
    topLevel('MD_TABLE_SEP_RE', 'const'),
    topLevel('mdLinkLabels'),
    topLevel('mdTableCells'),
    topLevel('mdTableAt'),
    topLevel('renderMdTable'),
    topLevel('wrapCellPlain'),
    topLevel('mdTableColumnWidths'),
    topLevel('renderStackedMdTable'),
    topLevel('renderBoxedMdTable'),
    'globalThis.api = { mdTableAt, renderBoxedMdTable, wrapCellPlain, cellLen };',
  ].join('\n'),
  ctx
);
const { mdTableAt, renderBoxedMdTable, wrapCellPlain, cellLen } = ctx.api;

// The table that was being cut off in chat (2026-12-20).
const owner = [
  '| | What goes out | Can outsiders check our claims? | What stays private |',
  '|---|---|---|---|',
  '| **1** | Paper plus result files and proofs | No, they have to trust the numbers | Everything |',
  '| **2** | Paper, weights and a free compiled TESolo (no source) | Yes, on their own 16 GB GPU | Engine source, quantizer, Glimmer |',
  '| **3** | Option 2 plus the TESolo source under the same 2-year non-compete license as TEHarness | Yes, and they can rebuild it | Quantizer, Glimmer |',
];
const words = (s) => String(s).replace(/\*\*/g, '').split(/\s+/).filter(Boolean);
const ownerWords = owner.filter((_l, i) => i !== 1).flatMap((l) => l.split('|').flatMap(words));

// Wrapping interleaves columns line by line, so check that every word of every cell is shown as often as it
// appears in the source, and that nothing was cut off with an ellipsis.
function assertNoLoss(lines, expectedWords) {
  const text = lines.join(' ');
  assert.ok(!text.includes('…'), 'no cell is cut off with an ellipsis');
  const got = new Map();
  for (const w of text.replace(/[│├┼┤╭┬╮╰┴╯─]/g, ' ').split(/\s+/).filter(Boolean)) got.set(w, (got.get(w) || 0) + 1);
  const want = new Map();
  for (const w of expectedWords) want.set(w, (want.get(w) || 0) + 1);
  for (const [w, n] of want) assert.ok((got.get(w) || 0) >= n, `word "${w}" is shown ${n} time(s)`);
}

for (const width of [50, 60, 80, 100, 120]) {
  test(`owner table at width ${width}: wraps, keeps every word, box closed and inside the pane`, () => {
    const lines = renderBoxedMdTable(mdTableAt(owner, 0), width, '');
    const widths = new Set(lines.map((l) => cellLen(l)));
    assert.equal(widths.size, 1, 'every box line has the same width');
    assert.ok([...widths][0] <= width, 'the box fits the pane');
    assert.match(lines[0], /^╭.*╮$/);
    assert.match(lines.at(-1), /^╰.*╯$/);
    for (const l of lines.slice(1, -1)) assert.match(l, /^[│├].*[│┤]$/);
    assertNoLoss(lines, ownerWords);
  });
}

test('a table that already fits renders one line per row, unchanged layout', () => {
  const rows = ['| Check | Passed |', '|:---|---:|', '| `npm test` | 130 |', '| hero-lock | 10 |'];
  const lines = renderBoxedMdTable(mdTableAt(rows, 0), 80, '');
  assert.deepEqual(JSON.parse(JSON.stringify(lines)), [
    '╭───────────┬────────╮',
    '│ Check     │ Passed │',
    '├───────────┼────────┤',
    '│ npm test  │    130 │',
    '│ hero-lock │     10 │',
    '╰───────────┴────────╯',
  ]);
});

test('a pane too narrow for a grid shows "Header: value" lines without losing text', () => {
  const lines = renderBoxedMdTable(mdTableAt(owner, 0), 28, '');
  for (const l of lines) assert.ok(cellLen(l) <= 28, `fits: ${l}`);
  assert.ok(lines.some((l) => l.startsWith('What goes out: Paper plus')));
  // Headers repeat once per row as labels ("claims?" gains a colon), so check the cell words only.
  assertNoLoss(lines, owner.slice(2).flatMap((l) => l.split('|').flatMap(words)));
});

test('wide characters and very long tokens wrap by display width', () => {
  for (const piece of wrapCellPlain('漢字テキスト 🙂🙂🙂 averyveryverylongidentifier_without_spaces', 9)) assert.ok(cellLen(piece) <= 9, piece);
  const rows = ['| 名前 | 説明 |', '|---|---|', '| 漢字 | 長い説明文が続きます 長い説明文が続きます 長い説明文が続きます |'];
  const lines = renderBoxedMdTable(mdTableAt(rows, 0), 30, '');
  assert.equal(new Set(lines.map((l) => cellLen(l))).size, 1);
  assert.ok(cellLen(lines[0]) <= 30);
});
