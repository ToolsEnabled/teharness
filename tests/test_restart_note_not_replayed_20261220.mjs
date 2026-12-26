// A hub restart note stored on an assistant message is the hub's text, not the model's. When it was replayed to a
// local model as that model's own earlier reply, the model wrote the note back at the end of a short turn that ran
// no tool and stopped: the lead looked interrupted by a restart that never happened, turn after turn. These tests
// keep the note out of the history the model is given, keep the partial reply of a turn a restart really cut, and
// leave out a finished reply in which the model only copied the note.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildLeadApiHistory } from '../server/teharness-server.mjs';
import { RESTART_NOTE, RESTART_STATUS } from '../server/lib/restart-recovery.mjs';

const lead = (messages) => ({ id: 'lead-t', messages: messages.map((m, i) => ({ id: `m${i}`, ...m })) });
const history = (messages) => buildLeadApiHistory(lead(messages), new Set());
const QUEUED = `${RESTART_NOTE} Queued to continue once.`;
const cut = (text, extra = {}) => ({ role: 'assistant', text, turnStatus: RESTART_STATUS, ...extra });
const ranTool = [{ id: 't1', name: 'shell', status: 'error' }];

test('a turn the hub cut keeps its partial reply; only the note is removed', () => {
  const out = history([
    { role: 'user', text: 'check the build' },
    cut(`The build is running.\n\n---\n\nI will read the log next.\n\n${QUEUED}`, { toolEvents: ranTool }),
    { role: 'user', text: 'keep going' },
  ]);
  assert.deepEqual(out, [
    { role: 'user', content: 'check the build' },
    { role: 'assistant', content: 'The build is running.\n\n---\n\nI will read the log next.' },
    { role: 'user', content: 'keep going' },
  ]);
});

test('a reply that holds nothing but the restart note is not replayed', () => {
  for (const text of [
    RESTART_NOTE,
    QUEUED,
    `${RESTART_NOTE} Superseded by newer steer.`,
    `${RESTART_NOTE} Recovery was interrupted repeatedly. Automatic retry has ended.`,
  ]) {
    for (const message of [cut(text), cut(text, { toolEvents: ranTool }), { role: 'assistant', text }]) {
      const out = history([{ role: 'user', text: 'go' }, message, { role: 'user', text: 'again' }]);
      assert.deepEqual(out.map((m) => m.role), ['user', 'user'], text);
    }
  }
});

test('a finished reply in which the model copied the note and ran no tool is not replayed at all', () => {
  const copied = {
    role: 'assistant',
    text: `Let me check the compile state.\n\n---\n\nI will check it directly.\n\n${QUEUED}`,
    completedAt: '2026-12-20T23:43:47.313Z',
    turnFailed: false,
    toolEvents: [],
  };
  const out = history([
    { role: 'user', text: 'prove the lemma' },
    cut(`I ran the first check.\n\n${QUEUED}`, { toolEvents: ranTool }),
    { role: 'user', text: 'keep going' }, copied,
    { role: 'user', text: 'keep going' }, copied,
    { role: 'user', text: 'keep going' }, copied,
  ]);
  assert.deepEqual(out, [
    { role: 'user', content: 'prove the lemma' },
    { role: 'assistant', content: 'I ran the first check.' },
    { role: 'user', content: 'keep going' },
    { role: 'user', content: 'keep going' },
    { role: 'user', content: 'keep going' },
  ]);
});

test('a reply from an older saved state (no cut marker) that ran tools is kept without the note', () => {
  const out = history([
    { role: 'user', text: 'go' },
    { role: 'assistant', text: `I listed the folder.\n\n${QUEUED}`, toolEvents: ranTool },
  ]);
  assert.deepEqual(out[1], { role: 'assistant', content: 'I listed the folder.' });
});

test('a note that appears twice in one reply is removed completely', () => {
  const out = history([
    { role: 'user', text: 'go' },
    cut(`First part.\n\n${QUEUED}\n\nSecond part.\n\n${QUEUED}`),
  ]);
  assert.ok(!out[1].content.includes(RESTART_NOTE), out[1].content);
  assert.ok(out[1].content.startsWith('First part.') && out[1].content.endsWith('Second part.'), out[1].content);
});

test('what the user wrote and ordinary replies are passed through unchanged', () => {
  const reply = 'Done.  Two spaces stay.\n\n\n\nFour newlines stay.   ';
  const out = history([
    { role: 'user', text: `why does it say "${RESTART_NOTE}"?` },
    { role: 'assistant', text: reply },
  ]);
  assert.equal(out[0].content, `why does it say "${RESTART_NOTE}"?`);
  assert.equal(out[1].content, reply.trim());
});
