import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';

const terminal = fileURLToPath(new URL('../tui/teharness-tui.mjs', import.meta.url));

test('terminal shows each pending queue and preserves the original recipient and request on replay', { timeout: 45000 }, async (t) => {
  const main = { id: 'main', name: 'Main chat', provider: 'claude', messages: [] };
  const side = { id: 'side', name: 'Side chat', provider: 'claude', messages: [] };
  const state = { activeLeadId: main.id, sideLeadIds: [side.id], leads: [main, side] };
  const requests = [];
  let completeQueue = [];
  const deleted = [];
  let streams = 0;
  let stream;
  let onConnected;
  const connected = new Promise((resolve) => { onConnected = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/leads/main/queue') return res.end(JSON.stringify({ items: completeQueue }));
    if (req.method === 'DELETE') { deleted.push(req.url); return res.end('{"ok":true}'); }
    if (req.url.startsWith('/api/events')) {
      streams++;
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      onConnected(res);
      return;
    }
    if (req.url === '/api/leads/main/message') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks)));
      if (requests.length === 2) return res.destroy();
      res.writeHead(202, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true, queued: true, leadId: side.id, position: requests.length === 1 ? 2 : 3,
        queueId: requests.length === 1 ? 'ticket-a' : 'ticket-b', replayed: requests.length === 3,
      }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/state' ? state : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const args = [terminal, '--url', `http://127.0.0.1:${server.address().port}`];
  const snapshot = async () => stripVTControlCharacters((await promisify(execFile)(process.execPath,
    [...args, '--snapshot-ansi', '160x36'])).stdout);
  assert.doesNotMatch(await snapshot(), /Queued \(/);
  main.queue = { count: 1, previews: [{ id: 'main-ticket', preview: 'Read chapter one' }] };
  side.queue = { count: 2, previews: [{ id: 'side-ticket', preview: 'Compare\nchapter two' }] };
  const frame = await snapshot();
  assert.match(frame, /Queued \(1\) · Read chapter one/);
  assert.match(frame, /Queued \(2\) · Compare chapter two/);

  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (part) => { output += part; });
  async function see(text) {
    const deadline = Date.now() + 15000;
    while (!stripVTControlCharacters(output).includes(text)) {
      assert.ok(child.exitCode === null && Date.now() < deadline, `terminal did not render ${text}`);
      await delay(10);
    }
    output = '';
  }
  await see('Read chapter one');
  await connected;
  main.queue.previews[0] = { id: 'replacement', preview: 'Review replacement' };
  stream.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
  await see('Review replacement');
  completeQueue = ['first', 'second', 'third', 'fourth', 'fifth'].map(id => ({ id, text: 'Detail for ' + id }));
  main.queue = { count: 5, lastId: 'fifth', previews: completeQueue.slice(0, 3).map(({ id, text }) => ({ id, preview: text })) };
  stream.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
  await see('Detail for first');
  child.stdin.write('/queue\r');
  await see('Detail for fifth');
  completeQueue.splice(3, 1);
  completeQueue.push({ id: 'sixth', text: 'Detail for sixth' });
  main.queue.lastId = 'sixth';
  stream.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
  await see('Detail for sixth');
  child.stdin.write('\x1b');
  await see('Detail for first');
  // A peer removes the fourth ticket between the list the user saw and the remove request.
  completeQueue.splice(3, 1);
  child.stdin.write('/queue remove 4\r');
  await see('Queue changed');
  assert.deepEqual(deleted, []);
  child.stdin.write('Prompt A\r');
  await see('Queued for Side chat · position 2');
  child.stdin.write('Prompt B\r');
  while (requests.length < 2) await delay(10);   // the answer to this one is lost on the way
  await see('Already accepted by Side chat');   // sent again by itself, with the same request
  side.queue = { count: 0, previews: [] };
  main.queue.previews[0].preview = 'Fresh after reconnect';
  stream.destroy();
  await see('Fresh after reconnect');
  assert.equal(streams, 2);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].text, 'Prompt B');
  assert.deepEqual(requests[2], requests[1]);
  child.stdin.write('Main draft');
  await see('Main draft');
  child.stdin.write('\x1bwSide draft');
  await see('Side draft');
  state.leads = [main];
  state.sideLeadIds = [];
  state.sideChatsExplicit = true;
  stream.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
  await see('SIDE CHAT · unavailable');
  child.stdin.write(' edited');
  await see('Side draft edited');
  child.stdin.write('\r');
  await see('Side chat changed');
  assert.equal(requests.length, 3);
  child.stdin.write('\x1bw');
  await see('Main draft');
  child.stdin.write('\x1b[27;5u');
  assert.deepEqual(await closed, [0, null]);
});
