// Thinking view (tui/teharness-tui.mjs): while a lead works, its row names what it is thinking about, the newest
// **heading** of its reasoning summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tuiJs = fs.readFileSync(path.join(root, 'tui', 'teharness-tui.mjs'), 'utf8');

function topLevel(src, name, kind = 'function') {
  const start = kind === 'function' ? src.indexOf(`\nfunction ${name}(`) : src.indexOf(`\nconst ${name} =`);
  assert.ok(start >= 0, `defines ${name}`);
  const end = kind === 'function' ? src.indexOf('\n}\n', start) + 3 : src.indexOf(';\n', start) + 2;
  return src.slice(start, end);
}

const tui = {};
vm.createContext(tui);
vm.runInContext(`${topLevel(tuiJs, 'latestThinkingHeading')}\nglobalThis.api = { latestThinkingHeading };`, tui);

const SUMMARY = '**Reviewing smaller triples**\n\nChecking 14, 15 and 16 first.\n\n**Verifying the number list**\n\n33 = 3·11, 34 = 2·17, 35 = 5·7.';

test('the newest summary heading is found', () => {
  const f = tui.api.latestThinkingHeading;
  assert.equal(f(SUMMARY), 'Verifying the number list');
  assert.equal(f('plain reasoning without headings'), '');
  assert.equal(f(''), '');
  assert.equal(f('**not\nclosed** across lines'), '');
});

test('terminal: the live trace row and side chat use the newest heading; thinking lines drop the ** markers', () => {
  assert.match(tuiJs, /const headPart = trace\.thinking && msg\.streaming \? latestThinkingHeading\(trace\.thinking\) : '';/);
  // Only the heading is shortened, so the time and the rest of the row stay visible.
  assert.match(tuiJs, /while \(parts\.length > 1 && roomFor\(parts\) < Math\.min\(cellLen\(headPart\), 24\)\) parts\.pop\(\);/);
  assert.match(tuiJs, /bodyTxt = truncPlain\(`Thinking: \$\{truncPlain\(headPart, Math\.max\(6, roomFor\(parts\)\)\)\}\$\{sec\}\$\{rest\}`, bodyBudget\);/);
  assert.match(tuiJs, /const sideHeadFit = sideHead \? truncPlain\(sideHead, /);
  assert.match(tuiJs, /const sideHead = msg\.streaming \? latestThinkingHeading\(sideTrace\.thinking\) : '';/);
  assert.match(tuiJs, /map\(\(l\) => cleanTraceLine\(l\)\.replace\(\/\\\*\\\*\/g, ''\)\)/);
});
