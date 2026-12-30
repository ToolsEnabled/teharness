#!/usr/bin/env node
/**
 * The keys of our own API (te_ and 48 hex digits, before that teci_ and 48 hex digits) are hidden like every other key: in
 * the conversation, in the saved state and in the events. A key can also come in pieces, while the model still writes: the
 * part of an answer that is already complete when a steer, a stop or a restart comes in between is looked at as a whole.
 * Words of ordinary code that look alike stay as they are.
 *
 * The keys here are made up, and put together so that no key stands in this file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { interruptMessage } from '../server/lib/restart-recovery.mjs';
import { containsSecret, scrubSecrets } from '../server/lib/safety-guard.mjs';
import { busyLead, until } from './fixture-local-lead.mjs';
import { busyCliLead } from './fixture-cli-programs.mjs';

const HEX = 'a1b2c3d4'.repeat(6);
const KEY = `te_${HEX}`;
const OLDER = `teci_${HEX}`;
const HIDDEN = '[REDACTED:te-api-key]';
// Beside our own key one of another kind, which was always known: the pieces are looked at in the same way for all kinds.
const IN_PIECES = {
  'our own key': [['te_', HEX.slice(0, 20), HEX.slice(20)], HIDDEN],
  'another key': [['ghp_', 'A1b2C3d4E5', 'f6G7h8I9j0K1l2M3n4'], '[REDACTED:github-token]'],
};

test('keys of our own API are hidden wherever they stand', () => {
  for (const key of [KEY, OLDER]) {
    for (const [before, after] of [
      ['', ''], ['The key is ', '.'], ['(', ')'], ['TE_API_KEY=', '\nNEXT=1'], ['export KEY="', '"'], ["'", "',"], ['{"api_key":"', '"}'],
      ['{"text":"first line\\n', '\\nlast line"}'], ['a\\t', '\\r'], ['https://example.test/v1?key=', '&page=2'], ['key:', ';'], ['', '_old'], ['`', '`'],
    ]) {
      const text = before + key + after;
      assert.equal(scrubSecrets(text), before + HIDDEN + after, before + after);
      assert.equal(containsSecret(text), true);
    }
    assert.equal(scrubSecrets(`Authorization: Bearer ${key}`).includes(HEX), false);
    assert.equal(scrubSecrets(`${key} and ${key}`), `${HIDDEN} and ${HIDDEN}`);
  }
});

test('words that only look like such a key stay as they are', () => {
  for (const text of [
    'te_something', 'const te_orch = te_harness();', 'te_deadbeef', 'import te_api_key from "./te_keys.mjs"', `te_${HEX.slice(1)}`, `te_${HEX.toUpperCase()}`,
    `te_${'z1'.repeat(24)}`, `state_${HEX}`, `route_${HEX}`, `complete_${HEX}`, `tkey_${HEX.slice(24)}`, `sha256 ${HEX}`, `te-${HEX}`, 'TE_API_KEY', 'te_', 'teci_model',
    'SELECT te_id, te_name FROM te_leads WHERE te_id = 42', 'tests/test_te_instance_manager_spawn_flow_20261215.mjs',
  ]) {
    assert.equal(scrubSecrets(text), text);
    assert.equal(containsSecret(text), false, text);
  }
});

test('a reply that a restart cut off is looked at as a whole', () => {
  const message = { text: `The key is ${KEY}`, steps: [] };
  interruptMessage(message, 'The hub restarted.');
  assert.equal(message.text, `The key is ${HIDDEN}\n\nThe hub restarted.`);
  for (const text of [undefined, null, '']) {
    const empty = { text };
    interruptMessage(empty, 'The hub restarted.');
    assert.equal(empty.text, 'The hub restarted.');
  }
});

const filesBelow = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
const holding = (dir, text) => filesBelow(dir).filter((file) => fs.readFileSync(file, 'latin1').includes(text)).map((file) => path.relative(dir, file));
const BY_HAND = { 'x-teharness-client': 'terminal' };

for (const [what, cut] of Object.entries({
  steer: ({ lead }) => lead.send('Use green paint.', { busyAction: 'steer' }, BY_HAND),
  stop: ({ hub, lead }) => hub.api(`/api/leads/${lead.id}/interrupt`, { source: 'stop' }),
})) {
  for (const [kind, [pieces, hidden]] of Object.entries(IN_PIECES)) {
    test(`${kind}, written piece by piece, is gone from the conversation and the saved files after a ${what}`, async (t) => {
      const ctx = await busyLead(t);
      const { hub, lead, model, second } = ctx;
      const written = async () => (await lead.rows()).at(-1).text;
      for (const [index, piece] of ['I found the key ', ...pieces].entries()) {
        second.writes(piece);
        await until(async () => (await written()).endsWith(piece.trimEnd()), `piece ${index + 1}`);
      }
      const secret = pieces.slice(1).join('');
      model.auto = (call) => call.says('Green it is.');
      await cut(ctx);
      await lead.idle();
      const rows = await lead.rows();
      const told = rows.filter((row) => row.role === 'assistant').map((row) => row.text).join('\n');
      assert.ok(told.includes(`I found the key ${hidden}`), told);
      assert.equal(JSON.stringify(rows).includes(secret), false);
      await hub.close();
      assert.deepEqual(holding(hub.stateDir, secret), []);
    });
  }
}

test('and also when a steer goes into the running turn of a command-line program', async (t) => {
  const { hub, program, lead, second } = await busyCliLead(t, 'grok');
  const step = second.runs('echo two', `I found the key ${KEY}.`);
  await until(async () => (await lead.rows()).at(-1).text.includes('I found the key'), 'the text');
  await lead.send('Use green paint.', { busyAction: 'steer' }, BY_HAND);
  step.ends();
  (await program.request(2)).says('Green it is.');
  await lead.idle();
  const rows = await lead.rows();
  assert.ok(rows.some((row) => row.role === 'assistant' && row.text.includes(HIDDEN)));
  await hub.close();
  assert.deepEqual(holding(hub.stateDir, HEX), []);
});
