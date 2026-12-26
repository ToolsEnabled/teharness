import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = rel => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const source = read('../tui/teharness-tui.mjs');
const catalog = JSON.parse(read('../server/lib/toolbuilder-catalog.v1.json'));
const builder = source.slice(source.indexOf('const TB_BASES ='), source.indexOf('function renderTopChrome('));
function setup() {
  const make = new Function('ui', 'C', 'RD', 'BOLD', 'RST', 'scheduleRender', 'targetLeadForComposer',
    'activeLead', 'padCell', 'truncPlain', 'cellLen', builder +
    '\nreturn [ensureToolBuilderView(), tbRows, tbFilteredTools, toolBuilderViewKey, renderToolBuilderView];');
  const noop = () => {};
  const colors = new Proxy({}, { get: () => '' });
  const [tb, rows, filtered, key, draw] = make({}, colors, colors, '', '', noop, noop, noop,
    (s, n) => s.slice(0, n), (s, n) => s.slice(0, n), s => s.length);
  tb.tools = catalog.tools;
  tb.loaded = true; tb.page = 'editor';
  tb.categories = ['ALL', ...catalog.categories];
  return { tb, rows: () => rows(tb), filtered: () => filtered(tb),
    press: name => key(name.length === 1 ? name : '', { name }), draw };
}

test('folders open independently, left returns to parent, only children change toolsets', () => {
  const { tb, rows, press, draw } = setup();
  assert.deepEqual(rows().map(x => x.category), catalog.categories);
  tb.cursor = rows().findIndex(x => x.category === 'Knowledge');
  press('return');
  assert.equal(tb.enabledSet.size + tb.disabledSet.size, 0);
  assert.deepEqual(rows().slice(tb.cursor + 1, tb.cursor + 4).map(x => x.id),
    ['action_query', 'entry_check', 'graveyard_read']);
  press('down'); press('space');
  assert.ok(tb.enabledSet.has('action_query') || tb.disabledSet.has('action_query'));
  press('left'); press('left');
  assert.equal(rows().length, catalog.categories.length);
  draw(86, 28).localHits.find(h => h.label === 'TB:Computer Card').action();
  assert.ok(rows().some(t => t.id === 'computer_click'));
  press('return');
  assert.equal(rows().length, catalog.categories.length);
  assert.equal(tb.enabledSet.size + tb.disabledSet.size, 1);
});

test('levels partition the catalog, combine with source, category and search, preserve folder state', () => {
  const { tb, rows, filtered, press, draw } = setup();
  press('return');
  draw(84, 22).localHits.find(h => h.label === 'TB:Level').action();
  const basic = filtered().map(t => t.id);
  assert.ok(basic.includes('git_status') && basic.includes('project_list') && basic.includes('computer_click'));
  press('l');
  const advanced = filtered().map(t => t.id);
  assert.ok(advanced.includes('graveyard_read') && advanced.includes('terraform_apply'));
  assert.equal(new Set([...basic, ...advanced]).size, catalog.tools.length);
  assert.equal(basic.length + advanced.length, catalog.tools.length);
  press('f');
  assert.ok(filtered().every(t => t.availableNow && advanced.includes(t.id)));
  press('f'); press('f'); press('l');
  press(']'); assert.ok(filtered().every(t => t.category === 'Files')); press('[');
  press('/'); for (const c of 'graveyard_read') press(c); press('return');
  assert.ok(rows().some(t => t.id === 'graveyard_read'));
  press('escape');
  assert.ok(rows()[0].open);
  assert.equal(tb.enabledSet.size + tb.disabledSet.size, 0);
});

test('opening at the bottom reveals children and empty results have no tool targets', () => {
  const { tb, rows, press, draw } = setup();
  tb.cursor = rows().length - 1;
  draw(60, 15); press('right');
  assert.ok(draw(60, 15).lines.some(l => l.includes('app_context')));
  tb.search = 'no-matching-tool-xyz';
  const empty = draw(60, 15);
  assert.ok(empty.lines.some(l => l.includes('No matches')));
  assert.equal(empty.localHits.length, 3);
  press('return');
  assert.equal(tb.enabledSet.size, 0);
});
