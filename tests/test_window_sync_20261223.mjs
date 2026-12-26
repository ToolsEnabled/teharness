// Chat typing regression (2026-12-23): the hidden key-sink sync() used a
// one-space sentinel, so every IME session deleted one real draft character,
// and counted code points instead of grapheme clusters, so emoji / flags /
// accented letters deleted extra characters. Extract the real sync() and
// clusters() from web/window.js and drive them with a stub sink.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'window.js'), 'utf8');
const start = src.indexOf('const segmenter');
const end = src.indexOf("keys.addEventListener('input'");
assert.ok(start > 0 && end > start, 'sync block not found in window.js');
const sent = [];
const keys = { value: '', setSelectionRange() {} };
const sandbox = { Intl, send: (s) => sent.push(s), keys, TOUCH: false };
const fn = new Function('Intl', 'send', 'keys', 'TOUCH', `${src.slice(start, end)}\nreturn { sync, rest, clusters };`);
const { sync, rest, clusters } = fn(sandbox.Intl, sandbox.send, keys, false);

test('sync: first IME text inserts without deleting a draft character', () => {
  sent.length = 0; keys.value = 'hello'; sync();
  assert.deepEqual(sent, ['hello'], 'no backspace for the old sentinel space');
});

test('sync: replacing composed text deletes exactly one grapheme per cluster', () => {
  // Touch path: typed persists between syncs, so a replacement deletes the
  // previously sent grapheme cluster (one backspace), not its code points.
  const touch = new Function('Intl', 'send', 'keys', 'TOUCH', `${src.slice(start, end)}\nreturn { sync };`);
  const tSent = [];
  const tKeys = { value: '', setSelectionRange() {} };
  const { sync: tSync } = touch(sandbox.Intl, (s) => tSent.push(s), tKeys, true);
  tKeys.value = '👨‍👩‍👧'; tSync(); // one ZWJ family grapheme
  assert.deepEqual(tSent, ['👨‍👩‍👧']);
  tSent.length = 0; tKeys.value = 'é'; tSync(); // e + combining accent: one cluster
  assert.deepEqual(tSent, ['\x7f' + 'é'], 'one backspace, not two code points');
});

test('sync: rest() clears the sink to empty, not a sentinel space', () => {
  keys.value = 'abc'; rest();
  assert.equal(keys.value, '');
  assert.equal(clusters('🇺🇸').length, 1, 'flag is one grapheme cluster');
});
