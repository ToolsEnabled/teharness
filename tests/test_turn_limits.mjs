// Turn time limit and automatic continuation settings: unlimited, custom values and durations.
import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseTurnTimeoutSec, normalizeTurnTimeoutSec, turnTimeoutMs, timerSafeMs, turnLimitLabel, formatDurationSec,
  parseMaxContinuations, continuationLimit, parseWaitSec, MAX_TIMER_MS,
} from '../server/lib/turn-defaults.mjs';
import { createTurnDeadline } from '../server/lib/approvals.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

test('turn time limit accepts unlimited, any custom seconds and durations', () => {
  for (const v of ['unlimited', 'Unlimited', 'off', 'none', 'never', '∞', 0, '0']) assert.equal(parseTurnTimeoutSec(v), 0, String(v));
  assert.equal(parseTurnTimeoutSec(36_000), 36_000);
  assert.equal(parseTurnTimeoutSec(21_601), 21_601);
  assert.equal(parseTurnTimeoutSec(7 * 86400), 604_800);
  assert.equal(parseTurnTimeoutSec('900'), 900);
  assert.equal(parseTurnTimeoutSec('90m'), 5400);
  assert.equal(parseTurnTimeoutSec('1h30m'), 5400);
  assert.equal(parseTurnTimeoutSec('1.5h'), 5400);
  assert.equal(parseTurnTimeoutSec('2 days'), 172_800);
  assert.equal(parseTurnTimeoutSec(3), 15, 'a positive limit is at least 15 seconds');
  for (const v of ['banana', '5x', -1, '-5', '', NaN, Infinity, {}, [], null, true]) {
    assert.equal(parseTurnTimeoutSec(v), undefined, `rejects ${String(v)}`);
  }
  assert.equal(normalizeTurnTimeoutSec('nope', 1800), 1800);
  assert.equal(turnTimeoutMs(0), Infinity);
  assert.equal(turnTimeoutMs(60), 60_000);
  assert.equal(timerSafeMs(Infinity), MAX_TIMER_MS);
  assert.equal(timerSafeMs(40 * 86_400_000), MAX_TIMER_MS);
  assert.equal(timerSafeMs(5000), 5000);
  assert.equal(turnLimitLabel(1800), '30-minute');
  assert.equal(turnLimitLabel(7200), '2-hour');
  assert.equal(turnLimitLabel(75), '75-second');
  assert.equal(formatDurationSec(0), 'unlimited');
  assert.equal(formatDurationSec(5430), '1h30m30s');
});

test('automatic continuations accept any whole number or unlimited', () => {
  assert.equal(parseMaxContinuations(0), 0);
  assert.equal(parseMaxContinuations(25), 25);
  assert.equal(parseMaxContinuations('7'), 7);
  assert.equal(parseMaxContinuations('unlimited'), 'unlimited');
  for (const v of [-1, 'x', NaN, Infinity, null, '1.5x']) assert.equal(parseMaxContinuations(v), undefined, String(v));
  assert.equal(continuationLimit('unlimited'), Infinity);
  assert.equal(continuationLimit(4), 4);
  assert.equal(continuationLimit(undefined), 2);
});

test('teharness run --timeout accepts durations and unlimited', () => {
  assert.equal(parseWaitSec('5'), 5);
  assert.equal(parseWaitSec('2h'), 7200);
  assert.equal(parseWaitSec('unlimited'), Infinity);
  assert.equal(parseWaitSec('0'), Infinity);
  assert.equal(parseWaitSec('soon'), undefined);
});

test('an unlimited turn deadline never arms a timer', async () => {
  const realSetTimeout = globalThis.setTimeout;
  let armed = 0;
  globalThis.setTimeout = (...args) => { armed++; return realSetTimeout(...args); };
  try {
    for (const ms of [0, Infinity, -5]) {
      const deadline = createTurnDeadline(ms, () => assert.fail('unlimited deadline fired'));
      deadline.pause();
      deadline.resume();
      deadline.close();
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.equal(armed, 0);
});

test('a limit longer than one setTimeout is chained instead of firing at once', () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const realNow = performance.now;
  let now = 0;
  const pending = [];
  globalThis.setTimeout = (fn, ms) => { assert.ok(ms <= MAX_TIMER_MS, `delay ${ms} fits one timer`); pending.push({ fn, ms }); return { unref() {} }; };
  globalThis.clearTimeout = () => {};
  performance.now = () => now;
  let fired = 0;
  try {
    createTurnDeadline(30 * 86_400_000, () => { fired++; });
    while (pending.length) {
      const { fn, ms } = pending.shift();
      now += ms;
      fn();
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClear;
    performance.now = realNow;
  }
  assert.equal(fired, 1);
  assert.equal(now, 30 * 86_400_000, 'fires only after the full 30 days');
});

test('settings refuse an invalid time limit or continuation count and keep the saved choice', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-turn-limits-'));
  afterLifo(t, () => rmDirResilient(dir));
  const hub = createHarnessServer({ port: 0, stateDir: dir, localLlmUrl: 'http://127.0.0.1:1' });
  await hub.listen();
  afterLifo(t, () => hub.close());
  const url = `http://127.0.0.1:${hub.server.address().port}`;
  const post = async (body) => {
    const res = await fetch(`${url}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await post({ turnTimeoutSec: '45m', maxTurnTimeoutContinuations: 12 })).status, 200);
  const bad = await post({ turnTimeoutSec: 'soon' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid_turn_timeout');
  assert.equal((await post({ maxTurnTimeoutContinuations: -3 })).body.error, 'invalid_turn_continuations');
  const saved = await (await fetch(`${url}/api/settings`)).json();
  assert.equal(saved.turnTimeoutSec, 2700);
  assert.equal(saved.maxTurnTimeoutContinuations, 12);
});
