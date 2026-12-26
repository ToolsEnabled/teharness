#!/usr/bin/env node
/**
 * The shared board holds what people and leads write. A restart is one line there, whatever the number of leads that it
 * interrupted, and no line of the hub goes into a prompt. Earlier versions wrote one line per lead and restart without
 * a mark: these stay in the saved state, but no window shows them, no lead reads them, and they take no room.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { fixture, leadApi, openHub, until } from './fixture-local-lead.mjs';
import { readHarnessState } from './fixture-state-path.mjs';
import { loadTui } from './ui-vm.mjs';
import { RESTART_NOTE } from '../server/lib/restart-recovery.mjs';
import { collectUnreadBoardPosts, fitBoard, isAutomaticLine, markBoardPostsSeen, visibleBoard } from '../server/lib/shared-board-context.mjs';

const at = (minute) => new Date(Date.UTC(2026, 11, 20, 8, minute)).toISOString();
const oldLines = (count) => Array.from({ length: count }, (_, i) => ({
  id: `old-${i}`, at: at(count - i), author: `lead-${i % 8}`, provider: 'codex', tag: 'RESTART',
  text: `Lead ${i % 8}: ${RESTART_NOTE} It goes on by itself.`,
}));
const note = { id: 'b-note', at: at(5), author: 'Roof lead', provider: 'custom', tag: 'NOTE', text: 'The ladder is broken, use the other one.' };
const reader = () => ({ id: 'lead-reader', name: 'Painter' });

test('a lead reads the real note among 20 restart lines, and nothing when there is none', () => {
  const lines = oldLines(20);
  const lead = reader();
  const unread = collectUnreadBoardPosts(lead, [...lines.slice(0, 12), note, ...lines.slice(12)]);
  assert.deepEqual([unread.count, unread.newestId, unread.entries], [1, note.id, [note]]);
  assert.match(unread.text, /The ladder is broken/);
  assert.doesNotMatch(unread.text, /restarted/);
  markBoardPostsSeen(lead, unread);
  assert.equal(collectUnreadBoardPosts(lead, [...oldLines(4), ...lines.slice(0, 12), note, ...lines.slice(12)]).count, 0, 'read once');

  assert.deepEqual(collectUnreadBoardPosts(reader(), lines), { entries: [], text: null, newestId: null, newestAt: null, count: 0 });
  const marked = { id: 'b-1', at: at(30), author: 'TEHarness', tag: 'RESTART', text: 'TEHarness restarted. 8 leads went on.', generatedBy: 'harness' };
  assert.equal(collectUnreadBoardPosts(reader(), [marked]).count, 0);
});

test('only the lines that the hub wrote count as automatic', () => {
  const [line] = oldLines(1);
  assert.equal(isAutomaticLine(line), true);
  assert.equal(isAutomaticLine({ ...line, text: 'Painter: outstanding tool approval expired when the hub restarted.' }), true);
  assert.equal(isAutomaticLine({ ...note, generatedBy: 'doctor' }), true);
  // The tag and the words are free for everyone. Only both together are the old line.
  assert.equal(isAutomaticLine({ ...line, tag: 'NOTE' }), false);
  assert.equal(isAutomaticLine({ ...note, tag: 'RESTART', text: 'Please restart the build server tonight.' }), false);
  assert.deepEqual(visibleBoard([line, note]), [note]);
  assert.deepEqual(visibleBoard(undefined), []);
});

test('old lines take no room, and automatic lines give way before notes do', () => {
  const automatic = Array.from({ length: 4 }, (_, i) => ({ id: `auto-${i}`, tag: 'STALL', text: `Line ${i}`, generatedBy: 'harness' }));
  const notes = Array.from({ length: 5 }, (_, i) => ({ ...note, id: `note-${i}` }));
  const ids = (board) => board.map((entry) => entry.id);
  const full = [...automatic, ...oldLines(365), ...notes];
  assert.equal(fitBoard(full, 9), full, 'nothing goes while the visible lines fit');
  assert.deepEqual(ids(visibleBoard(fitBoard(full, 7))), ['auto-0', 'auto-1', ...ids(notes)]);
  assert.equal(fitBoard(full, 7).length, full.length - 2, 'what an earlier version stored stays');
  assert.deepEqual(ids(visibleBoard(fitBoard(full, 3))), ['auto-0', ...ids(notes)], 'no note goes for an automatic line');
  assert.deepEqual(ids(visibleBoard(fitBoard([{ ...note, id: 'new' }, ...full], 3, { forNote: true }))), ['new', 'note-0', 'note-1']);
});

test('the terminal shows what people and leads wrote, and when TEHarness started again', async () => {
  const tui = loadTui({ globals: { setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => ({ unref() {} }) } });
  const activity = { id: 'b-1', at: at(31), author: 'lead-1', provider: 'custom', tag: 'LIVE-CLI', text: 'Painter: Paint the house. (local-model, 3s)', generatedBy: 'harness' };
  const restart = { id: 'b-2', at: at(30), author: 'TEHarness', provider: null, tag: 'RESTART', text: 'TEHarness restarted. 8 leads went on.', generatedBy: 'harness' };
  Object.assign(tui.ui, { connected: true, server: { leads: [], board: [activity, restart, note] } });
  const shown = () => tui.buildFrame(120, 40).map(tui.stripAnsi).join('\n');
  await tui.handleSlashCommand('/board');
  assert.match(shown(), /1\/2 entries/);
  assert.match(shown(), /The ladder is broken/);
  assert.match(shown(), /8 leads went on/);
  assert.doesNotMatch(shown(), /Paint the house/);
  tui.ui.server.board = [activity];
  assert.match(shown(), /No shared board entries yet/);
});

test('a restart is one line on the board, in no prompt, and in the chat of every lead that it interrupted', async (t) => {
  const { dir, workspace, model, hub, lead } = await fixture(t);
  const leads = [lead];
  for (const name of ['Second lead', 'Idle lead']) {
    const { json } = await hub.api('/api/leads', { name, provider: 'custom', customProviderId: 'local-fixture', model: 'fixture-model', mode: 'ACT', workspace });
    leads.push(leadApi(hub, json.lead.id));
  }
  const busy = leads.slice(0, 2);
  for (const each of busy) await each.send('Paint the house.');
  await until(() => model.calls.length === 2, 'both turns');
  for (const each of busy) await until(() => each.saved()?.inflight, 'the turn on disk');
  await hub.close();

  // The board of an earlier version: 365 lines about restarts, and the note of a lead that is older than most of them.
  const stateDir = path.join(dir, 'state');
  const saved = readHarnessState(stateDir);
  assert.deepEqual(saved.board.filter((entry) => entry.tag === 'RESTART'), []);
  const lines = oldLines(365);
  saved.board = [...lines.slice(0, 340), note, ...lines.slice(340)];
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify(saved));

  model.auto = (call) => call.says('The house is white.');
  const again = await openHub(t, stateDir, workspace);
  const after = leads.map((each) => leadApi(again, each.id));
  for (const each of after.slice(0, 2)) await until(async () => (await each.rows()).at(-1)?.text.includes('The house is white.'), 'the turn after the restart');
  const { board } = (await again.api('/api/state')).json;
  const [line] = board.filter((entry) => entry.tag === 'RESTART');
  assert.deepEqual([line.author, line.text, line.generatedBy], ['TEHarness', 'TEHarness restarted. 2 leads went on.', 'harness']);
  assert.equal(board.filter((entry) => /restarted/.test(entry.text)).length, 1);
  assert.ok(board.some((entry) => entry.id === note.id), 'the real note stays');
  assert.deepEqual((await again.api('/api/board?limit=300')).json.entries, board);
  assert.equal((await again.api('/api/board?q=restarted')).json.total, 1);
  for (const each of after.slice(0, 2)) assert.ok(JSON.stringify((await each.view()).messages).includes(RESTART_NOTE), 'said in its own chat');
  assert.doesNotMatch(JSON.stringify((await after[2].view()).messages), /restarted/);

  // The first message after the start brings the note to the lead, and none of the lines about restarts.
  await after[2].send('Is there anything new?');
  await after[2].idle();
  const asked = model.calls.at(-1).users.at(-1);
  assert.match(asked, /The ladder is broken/);
  assert.doesNotMatch(asked, /restarted/);

  // A note of a person pushes out neither the older note nor what an earlier version stored.
  assert.equal((await again.api('/api/board', { text: 'The paint has come.' })).status, 201);
  await again.close();
  const stored = readHarnessState(stateDir).board;
  assert.equal(stored.filter((entry) => entry.id.startsWith('old-')).length, 365);
  assert.deepEqual(visibleBoard(stored).filter((entry) => !entry.generatedBy).map((entry) => entry.text), ['The paint has come.', note.text]);
});

test('a lead that does not go on after a restart is named', async (t) => {
  const { dir, workspace, model, hub, lead } = await fixture(t);
  await hub.api('/api/settings', { resumeOnRestart: false });
  await lead.send('Paint the house.');
  await until(() => model.calls.length, 'the turn');
  await until(() => lead.saved()?.inflight, 'the turn on disk');
  await hub.close();
  const again = await openHub(t, path.join(dir, 'state'), workspace);
  const restarts = async (on) => (await on.api('/api/board')).json.entries.filter((entry) => entry.tag === 'RESTART').map((entry) => entry.text);
  assert.deepEqual(await restarts(again), ['TEHarness restarted. Local lead waits for a message.']);
  await again.close();
  const third = await openHub(t, path.join(dir, 'state'), workspace);
  assert.equal((await restarts(third)).length, 1, 'a restart that interrupts nobody is no news');
});
