import assert from 'node:assert/strict';
import test from 'node:test';

import { encodedKey } from '../tui/lib/terminal-input.mjs';
import { readSource } from './ui-vm.mjs';

test('terminal-input decodes Ctrl+C, Ctrl+Shift+C, Ctrl+V, Ctrl+Shift+V, Esc, and Ctrl+Esc across Kitty and modifyOtherKeys', () => {
  const cases = [
    ['\x1b[99;5u', { name: 'c', ctrl: true, shift: false, meta: false }],
    ['\x1b[27;5;99~', { name: 'c', ctrl: true, shift: false, meta: false }],
    ['\x1b[99;6u', { name: 'c', ctrl: true, shift: true, meta: false }],
    ['\x1b[67;6u', { name: 'c', ctrl: true, shift: true, meta: false }],
    ['\x1b[99:67;6u', { name: 'c', ctrl: true, shift: true, meta: false }],
    ['\x1b[99:67;6:1u', { name: 'c', ctrl: true, shift: true, meta: false }],
    ['\x1b[27;6;67~', { name: 'c', ctrl: true, shift: true, meta: false }],
    ['\x1b[118;5u', { name: 'v', ctrl: true, shift: false, meta: false }],
    ['\x1b[118;6u', { name: 'v', ctrl: true, shift: true, meta: false }],
    ['\x1b[118:86;6u', { name: 'v', ctrl: true, shift: true, meta: false }],
    ['\x1b[27;6;86~', { name: 'v', ctrl: true, shift: true, meta: false }],
    ['\x1b[27;5u', { name: 'escape', ctrl: true, shift: false, meta: false }],
    ['\x1b[27;5;27~', { name: 'escape', ctrl: true, shift: false, meta: false }],
  ];
  for (const [seq, expected] of cases) {
    const decoded = encodedKey(seq);
    assert.ok(decoded, `expected ${JSON.stringify(seq)} to decode`);
    for (const [k, v] of Object.entries(expected)) {
      assert.equal(decoded.key[k], v, `${JSON.stringify(seq)} key.${k}`);
    }
  }
  assert.equal(encodedKey('\x1b[99;6:3u'), null, 'Kitty release event must be ignored');
});

test('the desktop window ends when its page asks for it, and only a page of the hub may ask', () => {
  const desktop = readSource('desktop/teharness-window.js');
  assert.match(desktop, /addAction\('quit', \['<Control>q'\]/);
  assert.match(desktop, /handle\('teharnessQuit', \(\) => app\.quit\(\)\);/);
  assert.match(desktop, /script-message-received::\$\{name\}`[^]{0,80}if \(!isSameHubOrigin\(v\.get_uri\(\)\)\) return;/);
});
