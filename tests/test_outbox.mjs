/** Messages on their way to the hub: saved at once, sent in order, again after a failure, once only, and by the next window. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOutbox, sendFailure } from '../tui/lib/outbox.mjs';
import { buildSshTunnelArgs } from '../server/lib/remote-tui.mjs';

const folder = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-outbox-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return path.join(dir, 'box'); };
const message = (id, lead = 'a') => ({ leadId: lead, endpoint: `/api/leads/${lead}/message`, body: { requestId: id, text: `text ${id}` }, rawText: `text ${id}` });
const settle = () => new Promise((resolve) => setImmediate(resolve));
const failed = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
function hub(options = {}) {
  const timers = [], log = { sent: [], delivered: [], refused: [] };
  let answer = async () => ({ ok: true });
  const box = createOutbox({ setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; }, clearTimer: (timer) => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); },
    send: async (entry) => { log.sent.push(entry.saved.body.requestId); return answer(entry); },
    delivered: (entry) => log.delivered.push(entry.saved.body.requestId), refused: (entry) => log.refused.push(entry.saved.body.requestId), ...options });
  return { box, log, timers, answer: (fn) => { answer = fn; }, tick: async () => { for (const timer of timers.splice(0)) timer.fn(); await settle(); await settle(); } };
}

test('a message is on the disk, for its owner only, before the hub has answered', (t) => {
  const dir = folder(t), h = hub({ folder: dir });
  h.answer(() => new Promise(() => {}));
  h.box.add(message('one'));
  h.box.add(message('two'));
  const files = fs.readdirSync(dir).sort();
  assert.equal(files.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8')).body.requestId, 'one');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
  assert.deepEqual(h.log.sent, ['one'], 'the second waits for the first of the same chat');
});

test('without a connection it tries again, in order, with the same message, and leaves no file', async (t) => {
  const dir = folder(t), h = hub({ folder: dir });
  h.answer(async () => { throw new Error('fetch failed'); });
  for (const id of ['one', 'two', 'three']) h.box.add(message(id));
  h.box.add(message('other', 'b'));
  await settle(); await settle();
  assert.deepEqual(h.log.sent, ['one', 'other'], 'another chat does not wait');
  for (let i = 0; i < 12; i++) await h.tick();
  assert.equal(h.log.refused.length, 0, 'it never gives up');
  assert.ok(h.timers.every((timer) => timer.ms <= 15000 * 1.25));
  h.answer(async () => ({ ok: true }));
  h.box.retryNow();
  for (let i = 0; i < 8; i++) await settle();
  assert.deepEqual(h.log.delivered.filter((id) => id !== 'other'), ['one', 'two', 'three']);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('what the hub does not take comes back, and the next one goes', async () => {
  const h = hub();
  h.answer(async (entry) => { if (entry.saved.body.requestId === 'bad') throw failed(400); return { ok: true }; });
  h.box.add(message('bad'));
  h.box.add(message('good'));
  for (let i = 0; i < 6; i++) await settle();
  assert.deepEqual([h.log.refused, h.log.delivered], [['bad'], ['good']]);
  h.answer(async () => { throw failed(500); });
  h.box.add(message('broken'));
  for (let i = 0; i < 8; i++) await h.tick();
  assert.deepEqual(h.log.refused, ['bad', 'broken'], 'an error of the hub itself is not tried for ever');
  assert.deepEqual([undefined, 401, 409, 422, 429, 500, 503].map((status) => sendFailure({ status })), ['again', 'again', 'refused', 'refused', 'again', 'error', 'again']);
});

test('the next window sends what a closed one left; one of two gets it, and an open one keeps its own', async (t) => {
  const dir = folder(t), closed = hub({ folder: dir, pid: 11 }), open = hub({ folder: dir, pid: 12 });
  for (const h of [closed, open]) h.answer(() => new Promise(() => {}));
  closed.box.add(message('left'));
  open.box.add(message('kept'));
  fs.writeFileSync(path.join(dir, `${'1'.padStart(15, '0')}-000000-odd.11.json`), 'not json');
  const alive = (pid) => pid !== 11, next = hub({ folder: dir, pid: 13, alive }), other = hub({ folder: dir, pid: 14, alive });
  assert.equal(next.box.adopt() + other.box.adopt(), 1);
  await settle();
  assert.deepEqual([next.log.sent, next.log.delivered], [['left'], ['left']]);
  assert.equal(next.box.adopt(), 0);
  assert.equal(fs.readdirSync(dir).filter((file) => file.endsWith('.json')).length, 1);
});

test('a disk that cannot be written does not stop a message', async () => {
  const h = hub({ folder: '/dev/null/box' });
  h.box.add(message('one'));
  await settle(); await settle();
  assert.deepEqual(h.log.delivered, ['one']);
});

test('the connection for messages is never shared with the first one', () => {
  const own = buildSshTunnelArgs({ sshHost: 'work', localPort: 1234, ownConnection: true }).join(' ');
  assert.match(own, /ControlMaster=no .*ControlPath=none/);
  assert.match(own, /StrictHostKeyChecking=yes/);
  assert.doesNotMatch(buildSshTunnelArgs({ sshHost: 'work', localPort: 1234 }).join(' '), /ControlPath/);
});
