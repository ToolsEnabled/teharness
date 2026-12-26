import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';

const terminal = fileURLToPath(new URL('../tui/teharness-tui.mjs', import.meta.url));
const execute = promisify(execFile);

test('worker rows keep identifying suffixes at supported sizes, including a wide final grapheme', async (t) => {
  const family = '👨‍👩‍👧‍👦';
  const names = ['Check worker 1', 'Check worker 2', 'Comparison group verification - east',
    'Comparison group verification - west', 'Joined image validation ' + family];
  const workers = names.map((name, i) => ({ id: String(i), name, status: 'working', placement: 'Preview', preview: true }));
  const lead = { id: 'fixture', name: 'Fixture', provider: 'claude', messages: [], workers };
  const state = { activeLeadId: lead.id, leads: [lead] };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/state' ? state : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const size of ['80x24', '100x30', '120x34']) {
    const { stdout } = await execute(process.execPath, [terminal, '--url', `http://127.0.0.1:${server.address().port}`,
      '--snapshot-ansi', size, '--view', 'workers'], { windowsHide: true });
    const rows = stripVTControlCharacters(stdout).split('\n').flatMap(line => {
      const match = /(?:├──|╰──)\s+\S+\s+(.*?)\s+PREVIEW/.exec(line);
      return match ? [match[1].trimEnd()] : [];
    });
    assert.deepEqual(rows.slice(0, 2), names.slice(0, 2), size);
    assert.equal(rows.length, names.length, size);
    assert.match(rows[2], /….*east$/, size);
    assert.match(rows[3], /….*west$/, size);
    assert.ok(rows[4].endsWith(family), size);
  }
});

// The Workers page in words: who works or waits first, the rest folded under a count with its reasons, nothing twice.
test('workers page: active rows first, finished and unfinished ones folded with reasons', async () => {
  const { loadTui } = await import('./ui-vm.mjs');
  const at = (m) => Date.UTC(2026, 11, 4, 2, m);
  const turn = (n, extra, asked = `Question ${n}`) => ({ worker: { id: `w${n}`, name: 'frontier-custom', placement: 'frontier', provider: 'custom', nodes: 1, elapsedSec: 90, checks: [], logs: [], ...extra },
    messages: [{ id: `u${n}`, role: 'user', text: asked, at: at(n) }, { id: `a${n}`, role: 'assistant', workerId: `w${n}`, text: 'x', at: at(n), ...(extra.message || {}) }] });
  const cut = { status: 'interrupted', interruptionReason: 'interrupted-by-restart' };
  const turns = [turn(9, { status: 'running', elapsedSec: 0.1, message: { streaming: true, toolEvents: [{ name: 'Read', status: 'running' }] } }), turn(8, { status: 'done' }), turn(7, cut, 'Same question'), turn(6, cut, 'Same question'),
    turn(5, { status: 'failed', logs: ['[live-cli] server shutting down'] }), turn(4, { status: 'failed', error: 'Upstream SSE stream terminated unexpectedly before completion.' }), turn(3, { status: 'interrupted' }), turn(2, { status: 'stopped' })];
  const tui = loadTui();
  Object.assign(tui.ui, { theme: 'dark', themeExplicit: true, view: 'workers', server: { activeLeadId: 'l', providers: {}, leads: [{ id: 'l', name: 'Parser lead', provider: 'custom', branch: 'main', asks: [], diffs: [],
    workers: turns.map((t) => t.worker), messages: turns.toReversed().flatMap((t) => t.messages) }] } });
  const list = () => tui.buildFrame(170, 48).map(tui.stripAnsi).filter((row) => /│.*(?:├──|╰──) /.test(row)).map((row) => row.replace(/^.*?(?:├──|╰──)\s+/, '').replace(/\s*│.*$/, '').trim());
  const closed = list();
  assert.equal(closed.length, 3, closed.join('\n'));
  assert.match(closed[0], /Parser lead .*Working · running Read · Question 9/);
  assert.match(closed[1], /^▸ 1 finished$/);
  assert.match(closed[2], /^▸ 6 not finished · 3 cut off by a TEHarness restart · 1 lost the connection to the model · 1 no reason recorded · 1 stopped$/);
  assert.doesNotMatch(closed.join('\n'), /frontier|✗/);
  const press = (name) => tui.handleKey('', { name });
  press('down');
  assert.equal(tui.ui.selectedWorkerIdx, 1, 'down goes to the finished one and opens its fold');
  assert.match(list()[2], /✓ Answer .*Question 8/);
  press('down');
  const ended = list();
  assert.equal(tui.ui.selectedWorkerIdx, 2);
  assert.match(ended[1], /^▸ 1 finished$/, 'the fold it left is closed again');
  assert.match(ended[3], /×2 · Cut off by a TEHarness restart · Same question/, 'the same thing twice is one row');
  assert.equal(ended.length, 3 + 5);
  press('up'); press('up');
  assert.equal(tui.ui.selectedWorkerIdx, 0);
  assert.equal(list().length, 3, 'back at the working row everything is folded');
  for (const [w, h] of [[45, 23], [60, 20], [80, 24], [169, 48]]) for (const fold of [null, 'l:ended']) {
    tui.ui.workerFold = fold; const frame = tui.buildFrame(w, h);
    assert.equal(frame.length, h);
    for (const row of frame) assert.equal(tui.cellLen(row), w, `${w}x${h}`);
  }
});
