import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { PassThrough } from 'node:stream';
import { emitKeypressEvents } from 'node:readline';

const source = readFileSync(new URL('../tui/teharness-tui.mjs', import.meta.url), 'utf8');
const functions = ['handleKey', 'instancesViewKey', 'editInstanceValue', 'startInstanceEdit',
  'walkLeadsVertical', 'walkHorizontalPanes', 'instancePasteTarget', 'applyInstancePaste'];
const controls = functions.map(name => {
  const start = source.indexOf('function ' + name + '(');
  if (start < 0 && /Paste/.test(name)) return '';
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}).join('\n') + '\n' + source.match(/const INSTANCE_FIELDS = \{[\s\S]*?\n\};/)[0];
function fixture(extra = {}, draft = '') {
  const iv = { step: 2, tuneIdx: 3, ctx: 8000, ...extra };
  const ui = { view: 'instances', instancesView: iv, draft };
  const effects = [];
  const hit = key => () => effects.push(key);
  const noop = () => {};
  const context = { ui, terminalSuspended: false, syncComposerDraft: noop, promptAttempts: new Map(),
    draftLeadId: 'middle', pasteBuffer: null, selection: null, mainViewMemo: {},
    shouldPreserveSelectionOnKey: () => false, getMatchingSlashCommands: () => [],
    scheduleRender: noop, ensureInstancesView: () => iv, getInstanceManagerPresets: () => [],
    NON_HERO_VIEWS: ['leads','hero','instances'].map(id => ({ id })),
    activeLead: () => ({ id:'middle' }), orderedLeadsForNav: () => ['first','middle','last'].map(id => ({ id })),
    selectLead: id => effects.push(id), openHelpModal: hit('help'), toggleMouseSelectMode: hit('mouse'),
    targetLeadForComposer: () => ({ mode:'READ' }), patchTargetLead: patch => effects.push(patch.mode),
    cycleComposerTarget: hit('side'), toggleLeftSidebar: hit('leads list'), draftSelection: () => null, selectionShown: false, stepLeadEffort: (_, n) => effects.push(n),
    cycleLeadParallelism: n => effects.push(n), extendDraftSelection: n => effects.push('select ' + n), openPaletteModal: hit('palette'), insertPaste: hit('lead paste') };
  const input = new PassThrough();
  emitKeypressEvents(input);
  input.on('keypress', runInNewContext(controls + '\nhandleKey', context));
  return { iv, ui, effects, send: keys => input.write(keys) };
}
for (const [label, extra] of Object.entries({ list: {}, editing: {edit:{value:'11'}},
  confirmation: {confirm:{ action: () => assert.fail('unexpected confirmation') }},
  busy: {busy:true}, authorization: {oauthOpen:true,oauthCode:'before'} })) {
  test('Instance Manager keeps native navigation during ' + label, () => {
    for (const [key, expected] of [['A','first'],['B','last'],['C','leads'],['D','hero']]) {
      const {send, iv, ui, effects} = fixture(extra);
      const start = JSON.stringify(iv);
      send('\x1b[1;2' + key);
      assert.equal(effects[0] || ui.view, expected);
      assert.equal(JSON.stringify(iv), start);
    }
    const {send, effects} = fixture(extra);
    for (const key of ['\x1bOP','\x1bOQ','\x1b[Z','\t','\x1b[1;3A','\x1b[1;3D','\x10']) send(key);
    assert.deepEqual(effects, ['help','mouse','ACT','side',1,'select -1','palette']);
  });
}
test('Plain arrows and context edit stay local', () => {
  const {send, iv, effects} = fixture();
  send('\x1b[B');
  assert.equal(iv.tuneIdx, 4);
  send('\x1b[A');
  assert.equal(iv.tuneIdx, 3);
  send('\x1b[18~');
  assert.equal(iv.edit.key, 'ctx');
  send('\x1b[200~24k\x1b[201~');
  assert.equal(iv.edit.value,'24k');
  assert.deepEqual(effects, []);
});
test('Instance authorization input is separate from the saved lead draft', () => {
  const {send, iv, effects, ui} = fixture({oauthOpen:true, oauthCode:''}, 'draft');
  send('A/B');
  send('\x1b[200~abc/def\x1b[201~');
  assert.equal(iv.oauthCode, 'A/Babc/def');
  send('\x1b[200~another');
  ui.view = 'leads';
  send('\x1b[201~');
  assert.equal(ui.draft, 'draft');
  assert.equal(iv.oauthCode, 'A/Babc/def');
  assert.deepEqual(effects, []);
});

