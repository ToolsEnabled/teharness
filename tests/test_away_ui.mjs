import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import * as format from '../web/away-format.js';
import { loadFunctions, loadTui } from './ui-vm.mjs';

const minute = 60_000;
const now = Date.parse('2026-01-01T12:30:00Z');
const iso = time => new Date(time).toISOString();
const since = iso(now - 90 * minute);
const totals = { workersFinished: 2, turnsFinished: 4, failovers: 1, stallsStopped: 2,
  limitsHit: 1, workersFailed: 2, turnsFailed: 1 };
const digest = {
  ok: true, since, through: iso(now), totals,
  leads: [{ leadId: 'known', turnsFinished: 4 }, { leadId: 'gone', workersFailed: 2 }],
  recent: [{ type: 'lead_stall_stopped', at: iso(now - minute), leadId: 'gone' }],
};

test('away format prioritizes exceptions and handles durations and removed leads', () => {
  assert.deepEqual(format.awayPhrases(totals), [
    '1 turn failed', '2 workers failed', '1 limit hit', '2 stalls stopped', '1 failover',
    '4 turns finished', '2 workers finished',
  ]);
  assert.deepEqual(format.awayPhrases({ turnsFinished: 0, workersFailed: 0 }), []);
  assert.equal(format.awayDuration(digest), '1h 30m');
  assert.equal(format.awayDuration({ ...digest, since: iso(now - 59_999) }), 'less than a minute');
  assert.equal(format.awayDuration({ ...digest, since: iso(now - 27 * 60 * minute) }), '1d 3h');
  assert.equal(format.awayLeadName(new Map([['known', 'Release review']]), 'known'), 'Release review');
  assert.equal(format.awayLeadName(new Map(), 'gone'), '(removed lead)');
  assert.equal(format.awayLeadName(new Map(), null), 'Hub');
});

class Element {
  constructor() { this.children = []; this.hidden = true; this.textContent = ''; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  get text() { return this.textContent + this.children.map(item => typeof item === 'string' ? item : item.text).join(' '); }
  addEventListener() {}
  getBoundingClientRect() { return { top: 0 }; }
}

function terminal(fetch) {
  const { requestAway } = loadFunctions('web/away-format.js', ['requestAway'], {
    URLSearchParams, AbortSignal, fetch,
  });
  const { createAwayView } = loadFunctions('tui/away-view.mjs', ['wrapCounts', 'createAwayView'], {
    ...format, requestAway, createHash, path, fs: { readFileSync: () => since },
    userStateDirectory: () => '/fixture', terminalText: String,
  });
  const tui = loadTui({ createAwayView });
  tui.ui.server = { activeLeadId: 'known', leads: [{ id: 'known', name: 'Release review 界', provider: 'claude' }] };
  tui.ui.connected = true;
  return tui;
}

test('away startup banner and full TUI view render at exactly 168 and 80 cells', async () => {
  const tui = terminal(async () => Response.json(digest));
  await tui.away.startup();
  assert.match(tui.away.banner, /4 turns finished.*1 turn failed/);
  assert.match(tui.buildFrame(168, 46).map(tui.stripAnsi).join('\n'), /While you were away: 4 turns finished/);
  await tui.away.open(since);
  for (const [width, height] of [[168, 46], [80, 24]]) {
    const lines = tui.buildFrame(width, height);
    assert.equal(lines.length, height);
    assert.ok(lines.every(line => tui.cellLen(line) === width));
    const screen = lines.map(tui.stripAnsi).join('\n');
    assert.match(screen, /While you were away · 1h 30m/);
    assert.match(screen, /Release review 界/);
    assert.match(screen, /\(removed lead\)/);
    assert.ok(screen.indexOf('1 turn failed') < screen.indexOf('4 turns finished'));
  }
});

test('TUI /away puts current Needs you before historical activity', async () => {
  const tui = terminal(async () => Response.json(digest));
  tui.ui.server.leads[0].asks = [{ id: 'current', at: since, summary: 'Check current release' }];
  await tui.handleSlashCommand('/away');
  await new Promise(setImmediate);
  const screen = tui.buildFrame(80, 24).slice(2).map(tui.stripAnsi).join('\n');
  assert.match(screen, /Needs you · Release review 界 · Check current release/);
  assert.ok(screen.indexOf('Check current release') < screen.indexOf('1 turn failed'));
});

test('TUI /away parses explicit or saved since and surfaces a real HTTP 400 in the status line', async () => {
  const calls = [];
  const tui = terminal(async url => {
    const request = new URL(url);
    calls.push([request.pathname, request.searchParams.get('since'), request.searchParams.get('limit')]);
    return request.searchParams.get('since') === 'yesterday'
      ? Response.json({ error: 'invalid_since' }, { status: 400 }) : Response.json(digest);
  });
  await tui.handleSlashCommand('/away');
  await new Promise(setImmediate);
  assert.equal(tui.away.digest.through, digest.through);
  const explicit = '2026-01-01T09:00:00+00:00';
  tui.ui.view = 'workers';
  await tui.handleSlashCommand('/away ' + explicit);
  await new Promise(setImmediate);
  assert.equal(tui.ui.view, 'leads');
  await tui.handleSlashCommand('/away yesterday');
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['/api/away', since, '5'], ['/api/away', explicit, '5'], ['/api/away', 'yesterday', '5']]);
  assert.equal(tui.ui.toast.msg, 'Away: use an ISO timestamp');
  assert.match(tui.buildFrame(80, 24).map(tui.stripAnsi).join('\n'), /Away: use an ISO timestamp/);
});
