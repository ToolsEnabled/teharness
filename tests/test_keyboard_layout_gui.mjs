import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { encodedKey } from '../tui/lib/terminal-input.mjs';
import { loadFunctions, readSource } from './ui-vm.mjs';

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

test('GUI quitAppWindow prefers WebKit teharnesQuit bridge and falls back cleanly', () => {
  const posted = [];
  const toasts = [];
  let closed = 0;

  const withBridge = loadFunctions('web/app.js', ['quitAppWindow'], {
    window: {
      webkit: { messageHandlers: { teharnesQuit: null, teharnessQuit: { postMessage: (v) => posted.push(v) } } },
      close() { closed += 1; },
    },
    showToast: (m) => toasts.push(m),
  });
  withBridge.quitAppWindow();
  assert.deepEqual(posted, ['quit']);
  assert.equal(closed, 0);
  assert.equal(toasts.length, 0);

  const withoutBridge = loadFunctions('web/app.js', ['quitAppWindow'], {
    window: { close() { closed += 1; } },
    showToast: (m) => toasts.push(m),
  });
  withoutBridge.quitAppWindow();
  assert.equal(closed, 1);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /Close this tab/i);
});

test('GUI keydown handler: Ctrl+C copies when text selected, interrupts when unselected; Esc closes dialog first; Ctrl+Esc quits', () => {
  const appSource = readSource('web/app.js');
  const start = appSource.indexOf("  window.addEventListener('keydown', (e) => {");
  const end = appSource.indexOf("  document.addEventListener('selectionchange',", start);
  assert.ok(start > 0 && end > start, 'Could not locate GUI keydown handler');

  const keydownBlock = appSource.slice(start, end);
  const helpersSource = [
    appSource.slice(appSource.indexOf('function hasActiveTextSelection('), appSource.indexOf('function getSlashCommands(')),
  ].join('\n');

  const listeners = new Map();
  let selectionText = '';
  let shownDialog = null;
  let slashOpen = false;
  let activeView = 'chat';
  let leadStatus = 'working';
  const interrupts = [];
  const quitCalls = [];
  const closedModals = [];
  const closedSlash = [];

  class FakeInput {
    constructor(startPos = 0, endPos = 0) { this.selectionStart = startPos; this.selectionEnd = endPos; }
  }
  class FakeTextarea extends FakeInput {}

  const ctx = {
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextarea,
    document: { activeElement: null },
    window: {
      addEventListener(ev, fn) { listeners.set(ev, fn); },
      getSelection: () => ({ isCollapsed: !selectionText, toString: () => selectionText }),
      webkit: { messageHandlers: { teharnessQuit: { postMessage: (v) => quitCalls.push(v) } } },
      close() { quitCalls.push('window.close'); },
    },
    $: (sel) => sel === '#left-rail' ? { classList: { contains: () => false } } : null,
    isCompositionKey: () => false,
    isEditableTarget: (t) => t instanceof FakeInput,
    needsView: { closeList: () => false, next: () => false },
    closeSlashPopover: () => { closedSlash.push(true); slashOpen = false; },
    closeCompactRail: () => {},
    closeAllModals: () => { closedModals.push(true); shownDialog = null; },
    containTab: () => {},
    openPalette: () => {},
    openShortcutsModal: () => {},
    showToast: () => {},
    pendingLeadSends: new Set(),
    state: { leads: [{ id: 'lead-1', get status() { return leadStatus; } }] },
    activeLead: () => ({ id: 'lead-1', status: leadStatus }),
    interruptLead: (id) => { interrupts.push(id); },
    get shownDialog() { return shownDialog; },
    get slashOpen() { return slashOpen; },
    get activeView() { return activeView; },
  };
  vm.runInNewContext(helpersSource + '\n' + keydownBlock, ctx);
  const onKeydown = listeners.get('keydown');
  assert.equal(typeof onKeydown, 'function');

  const makeEvent = (overrides) => ({
    key: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    defaultPrevented: false, repeat: false, target: { closest: () => null },
    preventDefault() { this.defaultPrevented = true; },
    ...overrides,
  });

  // 1. Ctrl+C WITH active DOM selection must NOT preventDefault and must NOT interrupt (native copy)
  selectionText = 'selected chat text';
  const copyEv = makeEvent({ key: 'c', ctrlKey: true });
  onKeydown(copyEv);
  assert.equal(copyEv.defaultPrevented, false);
  assert.deepEqual(interrupts, []);

  // 2. Ctrl+C WITH input selection must NOT interrupt
  selectionText = '';
  const inputSel = new FakeTextarea(0, 5);
  const inputCopyEv = makeEvent({ key: 'c', ctrlKey: true, target: inputSel });
  onKeydown(inputCopyEv);
  assert.equal(inputCopyEv.defaultPrevented, false);
  assert.deepEqual(interrupts, []);

  // 3. Ctrl+C WITHOUT selection interrupts active working turn
  const interruptEv = makeEvent({ key: 'c', ctrlKey: true });
  onKeydown(interruptEv);
  assert.equal(interruptEv.defaultPrevented, true);
  assert.deepEqual(interrupts, ['lead-1']);

  // 4. Esc with open dialog closes dialog first without interrupting
  shownDialog = { id: 'modal-backdrop' };
  const escDialogEv = makeEvent({ key: 'Escape' });
  onKeydown(escDialogEv);
  assert.equal(escDialogEv.defaultPrevented, true);
  assert.equal(closedModals.length, 1);
  assert.deepEqual(interrupts, ['lead-1']);

  // 5. Esc with no dialog interrupts active working turn
  const escInterruptEv = makeEvent({ key: 'Escape' });
  onKeydown(escInterruptEv);
  assert.equal(escInterruptEv.defaultPrevented, true);
  assert.deepEqual(interrupts, ['lead-1', 'lead-1']);

  // 6. Ctrl+Esc invokes quitAppWindow
  const ctrlEscEv = makeEvent({ key: 'Escape', ctrlKey: true });
  onKeydown(ctrlEscEv);
  assert.equal(ctrlEscEv.defaultPrevented, true);
  assert.deepEqual(quitCalls, ['quit']);
});

test('desktop window wires <Control>Escape and same-origin teharnessQuit bridge, and CSS keeps queue text selectable', () => {
  const desktop = readSource('desktop/teharness-window.js');
  assert.match(desktop, /addAction\('quit',\s*\['<Control>q',\s*'<Control>Escape'\]/);
  assert.match(desktop, /register_script_message_handler\('teharnessQuit'/);
  assert.match(desktop, /script-message-received::teharnessQuit[\s\S]*isSameHubOrigin\(v\.get_uri\(\)\)[\s\S]*app\.quit\(\)/);

  const css = readSource('web/app.css');
  assert.match(css, /\.chat-queue-text\s*\{[^}]*user-select:\s*text/);
});
