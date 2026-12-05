import assert from 'node:assert/strict';
import test from 'node:test';
import { doneNote, emptyReplyNote, isDoneNote } from '../web/turn-note.js';
import { vaultRequestSlot } from '../web/vault-chat.js';
import { loadFunctions, loadTui } from './ui-vm.mjs';

test('a completed turn with no text reads as done, counting only its tool steps', () => {
  assert.equal(doneNote(undefined), 'Done');
  assert.equal(doneNote([]), 'Done');
  assert.equal(doneNote([{ kind: 'tool' }]), 'Done · worked in 1 tool step');
  assert.equal(doneNote([{ kind: 'tool' }, { kind: 'edit' }, { kind: 'notice' }, { kind: 'permission' }, null]),
    'Done · worked in 2 tool steps');
});

test('the empty-reply note: working, done, earlier saved wording, and a real failure', () => {
  assert.equal(emptyReplyNote({ streaming: true }), 'Working…');
  assert.equal(emptyReplyNote({ streaming: true, statusLine: 'Claude is thinking…' }), 'Claude is thinking…');
  const done = { statusLine: 'Done · worked in 3 tool steps' };
  assert.equal(emptyReplyNote(done), 'Done · worked in 3 tool steps');
  assert.equal(isDoneNote(done), true);
  // Messages saved by earlier releases carry the old wording, which read like an error.
  const saved = { statusLine: 'The provider finished without a written reply.' };
  assert.equal(emptyReplyNote(saved), 'Done');
  assert.equal(isDoneNote(saved), true);
  assert.equal(emptyReplyNote({}), 'Done');
  // A failed turn is not dressed up as done.
  const failed = { turnFailed: true };
  assert.equal(emptyReplyNote(failed), 'The turn ended without a reply.');
  assert.equal(isDoneNote(failed), false);
  assert.equal(isDoneNote({ streaming: true }), false);
  // Any other status (a limit, a wait) is shown as it is.
  const waiting = { statusLine: 'Waiting for the subscription limit to reset' };
  assert.equal(emptyReplyNote(waiting), 'Waiting for the subscription limit to reset');
  assert.equal(isDoneNote(waiting), false);
});

test('both clients show a finished turn without text as a quiet done note, and a failed one plainly', () => {
  const messages = [
    { id: 'u1', role: 'user', text: 'Run the checks', at: '2026-01-01T12:00:00Z' },
    { id: 'a1', role: 'assistant', text: '', statusLine: 'Done · worked in 2 tool steps', at: '2026-01-01T12:00:05Z' },
    { id: 'a2', role: 'assistant', text: '', statusLine: 'The provider finished without a written reply.', at: '2026-01-01T12:01:00Z' },
    { id: 'a3', role: 'assistant', text: '', turnFailed: true, at: '2026-01-01T12:02:00Z' },
  ];
  const lead = { id: 'lead-a', name: 'Note fixture', provider: 'claude', mode: 'ACT', status: 'ready', messages };
  const { renderSingleMessageHtml, buildSideWindowElement } = loadFunctions('web/app.js',
    ['esc', 'chatHistory', 'computerCardIdFromMessage', 'stripComputerCardDirective', 'renderComputerCardSlot', 'renderSingleMessageHtml', 'renderTurnTimeline', 'renderTurnFooter', 'buildSideWindowElement'], {
      vaultRequestSlot, emptyReplyNote, isDoneNote, olderMessagesByLead: new Map(), expandedStepMsgs: new Set(),
      document: { createElement: () => ({ dataset: {}, querySelector: () => null }) },
      getProviderDisplayMeta: () => ({ name: 'Claude', short: 'Claude' }),
      resolveLeadModel: () => ({ label: 'Fixture' }), buildGroupedModelOptionsHtml: () => '',
      fmtTime: () => '', renderMd: text => text, renderLiveStatusLine: () => '',
      renderMessageSubscriptionBanner: () => '', renderStepsRibbon: () => '', renderThinkingDropdown: () => '',
      renderToolEventsDropdown: () => '', parseContractQuorum: () => null, renderQuorumGlyph: () => '',
      renderSideToolBadge: () => '', getLeadModelSelectValue: () => '',
    });
  assert.match(renderSingleMessageHtml(lead, messages[1], true), /<p class="msg-done-note">✓ Done · worked in 2 tool steps<\/p>/);
  assert.match(renderSingleMessageHtml(lead, messages[2], true), /<p class="msg-done-note">✓ Done<\/p>/);
  assert.match(renderSingleMessageHtml(lead, messages[3], true), /<em>The turn ended without a reply\.<\/em>/);
  const side = buildSideWindowElement(lead, false).innerHTML;
  assert.match(side, /<span class="msg-done-note">✓ Done · worked in 2 tool steps<\/span>/);
  assert.doesNotMatch(side, /without a written reply|No written reply/);

  const tui = loadTui();
  tui.ui.connected = true;
  tui.ui.server = { execMode: 'live-cli', activeLeadId: lead.id, leads: [lead], sideLeadIds: [] };
  const frame = tui.buildFrame(140, 42).map(tui.stripAnsi).join('\n');
  assert.match(frame, /✓ Done · worked in 2 tool steps/);
  assert.match(frame, /✓ Done\b/);
  assert.match(frame, /The turn ended without a reply\./);
  assert.doesNotMatch(frame, /without a written reply|No written reply/);
});
