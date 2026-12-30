// Tool-trace rows (tui/teharness-tui.mjs): a shell command is both a tool event's name and its
// input; it is shown once, and a long one ends in "…" instead of running under the duration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tuiJs = fs.readFileSync(path.join(root, 'tui', 'teharness-tui.mjs'), 'utf8');

function fn(src, name) {
  const start = src.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `defines ${name}`);
  return src.slice(start, src.indexOf('\n}\n', start) + 3);
}

const tui = {};
vm.createContext(tui);
vm.runInContext(`${fn(tuiJs, 'traceInputRepeatsName')}\nglobalThis.api = { traceInputRepeatsName };`, tui);

const CMD = '/bin/bash -lc "rg -n \'findChrome|return \' server/lib/browser.mjs\nsed -n 1,40p server/lib/browser.mjs"';

test('a repeated input is recognised', () => {
  const f = tui.api.traceInputRepeatsName;
  assert.equal(f(CMD, CMD), true);
  assert.equal(f(CMD.slice(0, 40), CMD), true, 'name cut short');
  assert.equal(f(`${CMD.slice(0, 40)}…`, CMD), true, 'name cut short with an ellipsis');
  assert.equal(f(CMD.replace('\n', ' '), CMD), true, 'line breaks vs spaces');
  assert.equal(f('read', 'readme.md'), false, 'a short name never hides its input');
  assert.equal(f('project_brief', '{"slug":"teharness","section":"CURRENT"}'), false);
  assert.equal(f('tool', ''), false);
});

test('terminal: the expanded trace row uses the shared repeat check; a repeated command or a lone name gets the whole row', () => {
  assert.match(tuiJs, /const repeats = traceInputRepeatsName\(tName, inpRaw\);/);
  assert.match(tuiJs, /const inpClean = repeats \? '' : inpRaw;/);
  assert.match(tuiJs, /const wholeCommand = repeats \? \(tName\.length >= inpRaw\.length \? tName : inpRaw\) : \(\/\\s\/\.test\(tName\) \? tName : ''\);/);
});
