// Tool-trace rows (web/app.js, web/app.css, tui/teharness-tui.mjs): a shell command is both a tool event's name and its
// input; it is shown once, and a long one ends in "…" instead of running under the duration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appJs = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
const appCss = fs.readFileSync(path.join(root, 'web', 'app.css'), 'utf8');
const tuiJs = fs.readFileSync(path.join(root, 'tui', 'teharness-tui.mjs'), 'utf8');

function fn(src, name) {
  const start = src.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `defines ${name}`);
  return src.slice(start, src.indexOf('\n}\n', start) + 3);
}

const gui = {};
vm.createContext(gui);
vm.runInContext(`
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  let codeBlockScope = 'chat'; const codeBlockMap = new Map(); const expandedToolMsgs = new Set(); const expandedToolItems = new Set();
  ${fn(appJs, 'traceInputRepeatsName')}
  ${fn(appJs, 'renderToolEventsDropdown')}
  globalThis.api = { traceInputRepeatsName, renderToolEventsDropdown, expandedToolMsgs };
`, gui);
const tui = {};
vm.createContext(tui);
vm.runInContext(`${fn(tuiJs, 'traceInputRepeatsName')}\nglobalThis.api = { traceInputRepeatsName };`, tui);

const CMD = '/bin/bash -lc "rg -n \'findChrome|return \' server/lib/browser.mjs\nsed -n 1,40p server/lib/browser.mjs"';

test('a repeated input is recognised the same way in the GUI and the terminal', () => {
  assert.equal(fn(appJs, 'traceInputRepeatsName'), fn(tuiJs, 'traceInputRepeatsName'));
  for (const f of [gui.api.traceInputRepeatsName, tui.api.traceInputRepeatsName]) {
    assert.equal(f(CMD, CMD), true);
    assert.equal(f(CMD.slice(0, 40), CMD), true, 'name cut short');
    assert.equal(f(`${CMD.slice(0, 40)}…`, CMD), true, 'name cut short with an ellipsis');
    assert.equal(f(CMD.replace('\n', ' '), CMD), true, 'line breaks vs spaces');
    assert.equal(f('read', 'readme.md'), false, 'a short name never hides its input');
    assert.equal(f('project_brief', '{"slug":"teharness","section":"CURRENT"}'), false);
    assert.equal(f('tool', ''), false);
  }
});

test('GUI: an expanded trace shows a shell command once and a different input as its preview', () => {
  const msg = { id: 'm1', toolEvents: [
    { id: 't1', name: CMD, input: CMD, output: 'ok', status: 'done', durationMs: 12 },
    { id: 't2', name: 'project_brief', input: '{"slug":"teharness"}', output: '{}', status: 'done', durationMs: 5 },
  ] };
  gui.api.expandedToolMsgs.add('m1');
  const html = gui.api.renderToolEventsDropdown(msg);
  const rows = html.split('class="trace-tool-item').slice(1);
  assert.equal(rows.length, 2);
  assert.doesNotMatch(rows[0], /trace-tool-preview/, 'the command is not repeated as its preview');
  assert.match(rows[0], /class="trace-tool-name" title="/, 'the full command is on hover');
  assert.match(rows[1], /<span class="trace-tool-preview">\{&quot;slug&quot;:&quot;teharness&quot;\}<\/span>/);
});

test('GUI: the live "Running" label is cut with an ellipsis and keeps its count', () => {
  const msg = { id: 'm2', streaming: true, toolEvents: [{ id: 't1', name: CMD, input: CMD, status: 'running' }] };
  const html = gui.api.renderToolEventsDropdown(msg);
  assert.match(html, /<span class="trace-run-label" title="[^"]+">Running [^<]+…<\/span>\s*<span class="trace-run-count">\(0\/1\)<\/span>/);
});

test('GUI CSS: trace names and the running label shrink with an ellipsis (last rule wins)', () => {
  const last = (sel) => {
    const re = new RegExp(`(^|\\n)${sel.replace('.', '\\.')} \\{([^}]*)\\}`, 'g');
    let m, body = null;
    while ((m = re.exec(appCss))) body = m[2];
    return body || '';
  };
  for (const sel of ['.trace-tool-name', '.trace-run-label']) {
    const body = last(sel);
    assert.match(body, /min-width: 0/, sel);
    assert.match(body, /text-overflow: ellipsis/, sel);
    assert.match(body, /white-space: nowrap/, sel);
  }
  assert.match(last('.trace-tool-name'), /flex: 0 1 auto/);
});

test('terminal: the expanded trace row uses the shared repeat check; a repeated command or a lone name gets the whole row', () => {
  assert.match(tuiJs, /const repeats = traceInputRepeatsName\(tName, inpRaw\);/);
  assert.match(tuiJs, /const inpClean = repeats \? '' : inpRaw;/);
  assert.match(tuiJs, /const wholeCommand = repeats \? \(tName\.length >= inpRaw\.length \? tName : inpRaw\) : \(\/\\s\/\.test\(tName\) \? tName : ''\);/);
});
