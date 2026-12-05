// Chat markdown in the GUI (web/app.js renderMd): what agents write renders as it should, and nothing from a reply can
// become live HTML. Loads the real functions from web/app.js into a sandbox (no browser needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { messageSubscriptionWait, subscriptionWake, workerSubscriptionWait } from '../web/subscription-wait.js';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');

function topLevel(name, kind = 'function') {
  const start = kind === 'function' ? src.indexOf(`\nfunction ${name}(`) : src.indexOf(`\nconst ${name} =`);
  assert.ok(start >= 0, `web/app.js defines ${name}`);
  const end = kind === 'function' ? src.indexOf('\n}\n', start) + 3 : src.indexOf(';\n', start) + 2;
  return src.slice(start, end);
}

const ctx = {};
vm.createContext(ctx);
vm.runInContext(
  [
    'let codeBlockSeq = 0; let codeBlockScope = "t"; const codeBlockMap = new Map(); const mdRenderCache = new Map();',
    topLevel('esc'),
    topLevel('highlightCodeLine'),
    topLevel('renderCodeBlock'),
    topLevel('mdSafeHref'),
    topLevel('collectMdLinks'),
    topLevel('renderMdInline'),
    topLevel('mdTableCells'),
    topLevel('MD_TABLE_SEP_RE', 'const'),
    topLevel('renderMd'),
    'globalThis.renderMd = renderMd;',
  ].join('\n'),
  ctx
);
const md = (s) => ctx.renderMd(s);

test('tables render as tables, with alignment, and rows keep their cells', () => {
  const html = md('| Check | Pass | Fail |\n|:---|---:|:---:|\n| npm test | 127 | 0 |\n| hero-lock | 1 | 0 |');
  assert.match(html, /<table class="md-table">/);
  assert.equal((html.match(/<th[ >]/g) || []).length, 3);
  assert.equal((html.match(/<tr>/g) || []).length, 3);
  assert.match(html, /<td style="text-align:right">127<\/td>/);
  assert.match(html, /<th style="text-align:center">Fail<\/th>/);
  assert.doesNotMatch(html, /\| npm test \|/);
});

test('a pipe line with no separator row stays text', () => {
  const html = md('a | b | c\nnext line');
  assert.doesNotMatch(html, /<table/);
  assert.match(html, /<p>a \| b \| c<\/p>/);
});

test('web links become safe anchors; local paths show their label and copy the path', () => {
  const html = md('[Report](https://example.com/r?a=1&b=2) and [Progress](/workspace/lane/PROGRESS.md)');
  assert.match(html, /<a class="md-link" href="https:\/\/example.com\/r\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Report<\/a>/);
  assert.match(html, /<span class="md-link md-path"[^>]*data-copy-path="\/workspace\/lane\/PROGRESS.md">Progress<\/span>/);
  assert.doesNotMatch(html, /\]\(/);
});

test('file links retain spaces, balanced parentheses, Windows separators and line numbers', () => {
  const paths = [
    ['</reports/June Notes.md:8>', '/reports/June Notes.md:8'],
    ['/reports/(June)/status.md', '/reports/(June)/status.md'],
    [String.raw`<C:\Local Notes\run (two).txt>`, String.raw`C:\Local Notes\run (two).txt`],
    [String.raw`/notes/review\(one\).md`, '/notes/review(one).md'],
  ];
  for (const [destination, expected] of paths) {
    const html = md(`[Notes](${destination}) after`);
    assert.ok(html.includes(`data-copy-path="${expected}">Notes</span> after`), html);
  }
  assert.match(md('[website](https://example.com/A_(B))'), /href="https:\/\/example.com\/A_\(B\)"/);
  assert.doesNotMatch(md('[incomplete](/a(b) tail'), /data-copy-path/);
});

test('nothing in a reply becomes live HTML or a script link', () => {
  const html = md('<img src=x onerror=alert(1)> [x](javascript:alert(1)) [<b>y</b>](https://e.com/"onmouseover="z) **<i>**');
  assert.doesNotMatch(html, /<img|<b>|<i>|href="javascript/i);
  assert.doesNotMatch(html, /"onmouseover="/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('snake_case and FILE_NAMES are not italicised; _emphasis_ still is', () => {
  const html = md('Read INTEGRATE_WD_BRIEF.md and my_var_name, then _really_ do it.');
  assert.match(html, /INTEGRATE_WD_BRIEF\.md/);
  assert.match(html, /my_var_name/);
  assert.match(html, /<em>really<\/em>/);
  assert.equal((html.match(/<em>/g) || []).length, 1);
});

test('inline code is literal: no links, bold or italics inside it', () => {
  const html = md('Run `a_b_c [x](y) **z**` now');
  assert.match(html, /<code>a_b_c \[x\]\(y\) \*\*z\*\*<\/code>/);
});

test('headings, numbered lists and rules', () => {
  const html = md('## Results\n1. first\n2. second\n\n3. third\n---\n- dash\n* star');
  assert.match(html, /<h4 class="md-h">Results<\/h4>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(html, /<ol start="3"><li>third<\/li><\/ol>/);
  assert.match(html, /<hr class="md-hr">/);
  assert.match(html, /<ul><li>dash<\/li><li>star<\/li><\/ul>/);
  assert.doesNotMatch(md('#123 is fixed'), /<h\d/);
});

test('earlier behaviour is unchanged: paragraphs, bullets, quotes, bold, code blocks', () => {
  assert.equal(md('hello **there**'), '<p>hello <strong>there</strong></p>');
  assert.equal(md('- a\n• b'), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(md('> quoted'), '<blockquote>quoted</blockquote>');
  const code = md('```py\nx = 1\n```');
  assert.match(code, /class="code-block"/);
  assert.match(code, /code-lang-pill">py</);
  assert.match(md('```js\nconst a = 1;'), /class="code-block"/);
  assert.equal(md(''), '');
});

test('parked chat renders the next eligible reset without labelling the turn stopped', () => {
  const resetsAt = '2026-12-02T15:00:00.000Z';
  const lead = { parkedTurns: [{ replyId: 'parked', resetsAt }] };
  const render = vm.runInNewContext(`(${topLevel('renderMessageSubscriptionBanner')})`,
    { messageSubscriptionWait, subscriptionWake, esc: String });
  const html = render(lead, { id: 'parked', turnStatus: 'waiting-for-reset',
    limitInfo: { resetsAtText: '2026-12-02T18:00:00.000Z' } });
  assert.match(html, /Waiting for subscription/);
  assert.ok(html.includes(resetsAt));
  assert.doesNotMatch(html, /stopped|18:00/);
});

test('parked worker cards and inspector share truthful status, deadline and check rendering', () => {
  const render = vm.runInNewContext([topLevel('isPreviewWorker'), topLevel('workerStatusLabel'), topLevel('renderWorkerReset'),
    topLevel('renderWorkerChecks'), '({ workerStatusLabel, renderWorkerReset, renderWorkerChecks })'].join('\n'),
  { subscriptionWake, workerSubscriptionWait, esc: ctx.esc });
  const worker = { status: 'waiting-for-reset', subscriptionWait: { retryAt: '2026-12-02T18:00:00.000Z' },
    checks: [{ name: '<limit check>', pass: false }, 'Existing check'] };
  assert.equal(render.workerStatusLabel(worker), 'Waiting for subscription');
  assert.match(render.renderWorkerReset({}, worker), /Next check 2026-12-02T18:00:00.000Z/);
  assert.match(render.renderWorkerChecks(worker), /✗ &lt;limit check&gt;/);
  assert.match(render.renderWorkerChecks(worker), /✓ Existing check/);
  assert.equal(render.renderWorkerReset({}, { ...worker, status: 'done' }), '');
  assert.equal(render.workerStatusLabel({ placement: 'preview' }), 'Preview only');
  assert.match(render.renderWorkerChecks({ ...worker, placement: 'preview' }), /○ Existing check/);
});
