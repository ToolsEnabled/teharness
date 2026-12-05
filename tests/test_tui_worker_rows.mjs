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
  const workers = names.map((name, i) => ({ id: String(i), name, status: 'done', placement: 'Preview', preview: true }));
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
