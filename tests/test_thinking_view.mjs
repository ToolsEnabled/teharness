// Thinking view (web/app.js, tui/teharness-tui.mjs): while a lead works, both clients name what it is thinking about
// (the newest **heading** of its reasoning summary), and the GUI renders thinking as markdown that is escaped first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appJs = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
const tuiJs = fs.readFileSync(path.join(root, 'tui', 'teharness-tui.mjs'), 'utf8');

function topLevel(src, name, kind = 'function') {
  const start = kind === 'function' ? src.indexOf(`\nfunction ${name}(`) : src.indexOf(`\nconst ${name} =`);
  assert.ok(start >= 0, `defines ${name}`);
  const end = kind === 'function' ? src.indexOf('\n}\n', start) + 3 : src.indexOf(';\n', start) + 2;
  return src.slice(start, end);
}

// Load the real functions with every top-level function and UPPER_CASE constant they use, found from the source, so a
// helper added to renderMd later does not break this test.
const FNS = new Set([...appJs.matchAll(/\nfunction ([A-Za-z_$][\w$]*)\(/g)].map((m) => m[1]));
const CONSTS = new Set([...appJs.matchAll(/\nconst ([A-Z][A-Z0-9_]*) = /g)].map((m) => m[1]));
function withDeps(roots) {
  const seen = new Set();
  const out = [];
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const body = FNS.has(name) ? topLevel(appJs, name) : topLevel(appJs, name, 'const');
    for (const m of body.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      if (m[1] !== name && (FNS.has(m[1]) || CONSTS.has(m[1]))) visit(m[1]);
    }
    out.push(body);
  };
  roots.forEach(visit);
  return out;
}
const gui = {};
vm.createContext(gui);
vm.runInContext([
  'let codeBlockSeq = 0; let codeBlockScope = "t"; const codeBlockMap = new Map(); const mdRenderCache = new Map();',
  'const expandedThinkMsgs = new Set();',
  ...withDeps(['esc', 'renderMd', 'latestThinkingHeading', 'renderThinkingDropdown']),
  'globalThis.api = { latestThinkingHeading, renderThinkingDropdown, expandedThinkMsgs };',
].join('\n'), gui);
const tui = {};
vm.createContext(tui);
vm.runInContext(`${topLevel(tuiJs, 'latestThinkingHeading')}\nglobalThis.api = { latestThinkingHeading };`, tui);

const SUMMARY = '**Reviewing smaller triples**\n\nChecking 14, 15 and 16 first.\n\n**Verifying the number list**\n\n33 = 3·11, 34 = 2·17, 35 = 5·7.';

test('the newest summary heading is found the same way in the GUI and the terminal', () => {
  assert.equal(topLevel(appJs, 'latestThinkingHeading'), topLevel(tuiJs, 'latestThinkingHeading'));
  for (const f of [gui.api.latestThinkingHeading, tui.api.latestThinkingHeading]) {
    assert.equal(f(SUMMARY), 'Verifying the number list');
    assert.equal(f('plain reasoning without headings'), '');
    assert.equal(f(''), '');
    assert.equal(f('**not\nclosed** across lines'), '');
  }
});

test('GUI: a working lead\'s Thinking button names the newest heading; a finished one just says Thinking', () => {
  const live = gui.api.renderThinkingDropdown({ id: 'a', streaming: true, thinking: SUMMARY, thinkingSec: 12 });
  assert.match(live, /<span class="trace-run-label">Thinking · Verifying the number list<\/span><span class="trace-run-count"> · 12s<\/span>/);
  const done = gui.api.renderThinkingDropdown({ id: 'b', streaming: false, thinking: SUMMARY, thinkingSec: 12 });
  assert.match(done, /<span>Thinking · 12s<\/span>/);
  assert.doesNotMatch(done, /Verifying/, 'collapsed panel hides the text');
});

test('GUI: the open thinking panel is markdown, escaped first', () => {
  gui.api.expandedThinkMsgs.add('c');
  const html = gui.api.renderThinkingDropdown({ id: 'c', thinking: `${SUMMARY}\n\n<img src=x onerror=alert(1)>`, thinkingSec: 3 });
  assert.match(html, /<div class="trace-think-panel md-think">/);
  assert.match(html, /<strong>Verifying the number list<\/strong>/);
  assert.doesNotMatch(html, /\*\*/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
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
