// Terminal chat markdown (tui/teharness-tui.mjs): GitHub tables become aligned columns that always fit the pane, and
// [label](target) links show their label. Loads the real functions into a sandbox with colour codes blanked.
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
    topLevel('ANSI_RE', 'const'),
    topLevel('stripAnsi'),
    topLevel('charWidth'),
    topLevel('cellLen'),
    topLevel('truncPlain'),
    topLevel('wrapWords'),
    topLevel('MD_TABLE_SEP_RE', 'const'),
    topLevel('mdLinkLabels'),
    topLevel('mdTableCells'),
    topLevel('mdTableAt'),
    topLevel('renderMdTable'),
    'globalThis.api = { mdLinkLabels, mdTableAt, renderMdTable, cellLen };',
  ].join('\n'),
  ctx
);
const { mdLinkLabels, mdTableAt, renderMdTable, cellLen } = ctx.api;
const rows = ['| Check | Passed | Failed |', '|:---|---:|---:|', '| `npm test` | 130 | 0 |', '| **hero-lock** | 10 | 0 |', '', 'after'];

test('a table becomes aligned columns: header, rule, rows; numbers right-aligned', () => {
  const tbl = mdTableAt(rows, 0);
  assert.equal(tbl.next, 4);
  const lines = renderMdTable(tbl, 60, '');
  assert.equal(lines.length, 4);
  assert.equal(lines[0], 'Check     │ Passed │ Failed');
  assert.equal(lines[1], '──────────┼────────┼───────');
  assert.equal(lines[2], 'npm test  │    130 │      0');
  assert.equal(lines[3], 'hero-lock │     10 │      0');
});

test('every table line fits the pane at any width', () => {
  const wide = ['| A | Description | Path |', '|---|---|---|', `| 1 | ${'long words here '.repeat(8)} | /workspace/very/long/path/to/a/file.md |`];
  for (const w of [12, 20, 30, 44, 60, 100]) {
    for (const line of renderMdTable(mdTableAt(wide, 0), w, '')) assert.ok(cellLen(line) <= w, `width ${w}: ${line}`);
  }
});

test('text that only contains pipes is not a table', () => {
  assert.equal(mdTableAt(['a | b | c', 'next line'], 0), null);
  assert.equal(mdTableAt(['a | b', '---'], 0), null);
});

test('links show their label; inline code and plain text are untouched', () => {
  assert.equal(mdLinkLabels('[Report](/workspace/R.md) · [site](https://example.com/x) and a | pipe'), 'Report · site and a | pipe');
  assert.equal(mdLinkLabels('no links [here] (or here)'), 'no links [here] (or here)');
});
