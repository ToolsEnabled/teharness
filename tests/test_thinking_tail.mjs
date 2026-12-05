// Thinking tail (tui/teharness-tui.mjs): the expanded Thinking section shows the newest reasoning, like the tool list below it.
// Loads the real helper with the terminal's own wrap/width functions into a sandbox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tuiJs = fs.readFileSync(path.join(root, 'tui', 'teharness-tui.mjs'), 'utf8');

function topLevel(name, kind = 'function') {
  const start = kind === 'function' ? tuiJs.indexOf(`\nfunction ${name}(`) : tuiJs.indexOf(`\nconst ${name} =`);
  assert.ok(start >= 0, `defines ${name}`);
  const end = kind === 'function' ? tuiJs.indexOf('\n}\n', start) + 3 : tuiJs.indexOf(';\n', start) + 2;
  return tuiJs.slice(start, end);
}
// Every top-level function and UPPER_CASE constant the helper uses, found from the source.
const FNS = new Set([...tuiJs.matchAll(/\nfunction ([A-Za-z_$][\w$]*)\(/g)].map((m) => m[1]));
const CONSTS = new Set([...tuiJs.matchAll(/\nconst ([A-Z][A-Z0-9_]*) = /g)].map((m) => m[1]));
function withDeps(roots) {
  const seen = new Set();
  const out = [];
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const body = FNS.has(name) ? topLevel(name) : topLevel(name, 'const');
    for (const m of body.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      if (m[1] !== name && (FNS.has(m[1]) || CONSTS.has(m[1]))) visit(m[1]);
    }
    out.push(body);
  };
  roots.forEach(visit);
  return out;
}
const ctx = {};
vm.createContext(ctx);
vm.runInContext([...withDeps(['thinkingTailRows', 'cellLen']), 'globalThis.api = { thinkingTailRows, cellLen };'].join('\n'), ctx);
const { thinkingTailRows, cellLen } = ctx.api;

const steps = (n) => Array.from({ length: n }, (_, i) => `Step ${i + 1}`);

test('a long summary shows its newest steps, the first marked as continued', () => {
  assert.deepEqual([...thinkingTailRows(steps(11), 40)], ['… Step 8', 'Step 9', 'Step 10', 'Step 11']);
});

test('a short summary is shown whole, with no marker', () => {
  assert.deepEqual([...thinkingTailRows(steps(4), 40)], ['Step 1', 'Step 2', 'Step 3', 'Step 4']);
  assert.deepEqual([...thinkingTailRows(steps(1), 40)], ['Step 1']);
  assert.deepEqual([...thinkingTailRows([], 40)], []);
});

test('one long paragraph shows its last wrapped lines, each within the width', () => {
  const para = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  const rows = [...thinkingTailRows([para], 20)];
  assert.equal(rows.length, 4);
  assert.ok(rows[0].startsWith('… '));
  assert.ok(rows[3].endsWith('word29'));
  for (const r of rows) assert.ok(cellLen(r) <= 20, `${r} fits`);
});

test('the expanded trace uses the helper at the content width', () => {
  assert.match(tuiJs, /const shownTh = thinkingTailRows\(rawThLines, Math\.max\(10, innerW - 4\)\);/);
  assert.doesNotMatch(tuiJs, /wrappedTh\.slice\(0, 4\)/);
});
