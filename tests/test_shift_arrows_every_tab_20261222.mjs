/** Shift+Left and Shift+Right go to the previous and the next tab from every tab. ToolBuilder kept the keys for itself. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTui } from './ui-vm.mjs';

const TABS = ['leads', 'workers', 'diffs', 'offload', 'system', 'instances', 'toolbuilder', 'hero'];
const at = (index) => TABS[((index % TABS.length) + TABS.length) % TABS.length];

function open(view, { side = false } = {}) {
  const tui = loadTui({
    fetch: async () => Response.json({ ok: true, items: [], tools: [], categories: [], toolsets: [] }),
    createAwayView: () => ({ banner: null, dismiss: () => false, scroll: () => false, saveExit() {} }),
    globals: { setInterval: () => ({ unref() {} }) },
  });
  const lead = (id, name) => ({ id, name, provider: 'codex', model: 'gpt-6.2-sol', status: 'ready', mode: 'ACT', workspace: '~/work', workers: [], diffs: [], asks: [], messages: [] });
  Object.assign(tui.ui, { connected: true, view, modal: null, draft: '', cursor: 0, showSideChats: side });
  tui.ui.server = { activeLeadId: 'a', sideLeadIds: side ? ['b'] : [], execMode: 'live-cli', board: [], leads: [lead('a', 'Painter'), lead('b', 'Gardener')],
    providers: { codex: { id: 'codex', name: 'Codex CLI', short: 'CDX', models: [] } }, telogins: { accounts: [] } };
  if (view === 'toolbuilder') {
    tui.handleKey('', { name: 'up' }); // the tab makes its own state at the first key
    Object.assign(tui.ui.toolBuilderView, { loaded: true, categories: ['ALL', 'Files'],
      tools: [{ id: 'read_file', category: 'Files' }, { id: 'write_file', category: 'Files' }] });
  }
  return tui;
}
const press = (tui, name, shift = true) => tui.handleKey('', { name, shift, ctrl: false, meta: false });

const PLACES = {
  'the list of presets': {},
  'the list of tools': { page: 'editor' },
  'the search field': { page: 'editor', searching: true, search: 'read' },
  'the name field': { page: 'editor', editingName: true, draftName: 'mine' },
  'the saving editor': { page: 'editor', saving: true },
};
for (const [place, state] of Object.entries(PLACES)) {
  test(`ToolBuilder, ${place}: Shift+arrows change the tab and nothing in it`, () => {
    for (const [name, next] of [['left', 'instances'], ['right', 'hero']]) {
      const tui = open('toolbuilder');
      Object.assign(tui.ui.toolBuilderView, state);
      press(tui, name);
      assert.equal(tui.ui.view, next, name);
      const tb = tui.ui.toolBuilderView;
      assert.deepEqual([tb.search || '', tb.draftName === 'mine'], [state.search || '', state.draftName === 'mine']);
    }
    const tui = open('toolbuilder');
    Object.assign(tui.ui.toolBuilderView, state);
    press(tui, 'left', false);
    assert.equal(tui.ui.view, 'toolbuilder', 'a plain arrow stays in the tab');
  });
}

test('Builder: the two pages of the tab, and Shift+arrows from the RuntimeBuilder page and its form', () => {
  const tui = open('toolbuilder');
  press(tui, 'right', false);
  assert.equal(tui.ui.builderPage, 'runtime');
  press(tui, 'left', false);
  assert.equal(tui.ui.builderPage, 'tools');
  press(tui, 'right', false);
  tui.handleKey('n', { name: 'n' });
  assert.ok(tui.ui.runtimeBuilder.editing());
  press(tui, 'right');
  assert.equal(tui.ui.view, 'hero');
});

test('every tab, both ways, once around', () => {
  TABS.forEach((view, index) => {
    for (const [name, step] of [['left', -1], ['right', 1]]) {
      const tui = open(view);
      press(tui, name);
      assert.equal(tui.ui.view, at(index + step), `${view}, Shift+${name}`);
    }
  });
  for (const [name, step] of [['left', -1], ['right', 1]]) {
    const tui = open('leads');
    for (let i = 1; i <= TABS.length * 2; i += 1) {
      press(tui, name);
      assert.equal(tui.ui.view, at(step * i), `${i} times Shift+${name}`);
    }
  }
});

test('with a side chat open, the walk stops there once and still goes around', () => {
  const tui = open('leads', { side: true });
  const seen = [];
  for (let i = 0; i <= TABS.length; i += 1) { press(tui, 'right'); seen.push(tui.ui.view); }
  assert.deepEqual(seen, ['leads', ...TABS.slice(1), 'leads']);
});

test('text in the message box is no hindrance, and an open menu keeps the keys', () => {
  for (const view of TABS.filter((id) => id !== 'instances')) {
    const typed = open(view);
    Object.assign(typed.ui, { draft: 'paint the wall', cursor: 5 });
    press(typed, 'right');
    assert.deepEqual([typed.ui.view, typed.ui.draft, typed.ui.cursor], [at(TABS.indexOf(view) + 1), 'paint the wall', 5], view);
    const menu = open(view);
    menu.ui.modal = 'help';
    press(menu, 'right');
    assert.equal(menu.ui.view, view, `${view} behind a menu`);
  }
});
