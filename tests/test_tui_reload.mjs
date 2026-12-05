import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const source = fileURLToPath(new URL('../', import.meta.url));

test('hot reload keeps drafts and the outstanding request inside the same terminal launcher', { timeout: 45000 }, async (t) => {
  const install = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness reload '));
  afterLifo(t, () => rmDirResilient(install));
  for (const item of ['bin', 'server', 'tui', 'web', 'package.json']) {
    fs.cpSync(path.join(source, item), path.join(install, item), { recursive: true });
  }
  const main = { id: 'main', name: 'Main lead', provider: 'claude', messages: [] };
  const side = { id: 'side', name: 'Side lead', provider: 'claude', messages: [] };
  const state = { activeLeadId: main.id, sideLeadIds: [side.id], leads: [main, side] };
  const requests = [];
  const cutoffs = [];
  const interval = '2026-12-01T14:30:00-08:00';
  let offline = false;
  const server = http.createServer(async (req, res) => {
    if (offline) { res.writeHead(503); res.end(); return; }
    if (req.url.startsWith('/api/away?')) {
      const since = new URL(req.url, 'http://localhost').searchParams.get('since');
      cutoffs.push(since);
      res.end(JSON.stringify({ ok: true, since, through: new Date().toISOString(), leads: [], recent: [], totals: { turnsStopped: 2 } }));
      return;
    }
    if (req.url === '/api/leads/side/queue') {
      res.end(JSON.stringify({ items: [{ id: 'ticket', text: 'Retained queued work' }] }));
      return;
    }
    if (req.url.startsWith('/api/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: state\ndata: ' + JSON.stringify(state) + '\n\n');
      return;
    }
    if (req.url.endsWith('/message')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks)) });
      // First admission is durable while the response is still pending at reload.
      if (requests.length === 1) return;
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, leadId: side.id, queued: true, queueId: 'kept', position: 1, replayed: true }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/state' ? state : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  afterLifo(t, () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const url = 'http://127.0.0.1:' + server.address().port;
  function launch() {
    const proc = spawn(process.execPath, [path.join(install, 'bin/teharness.mjs'), 'tui', '--url', url, '--hot-reload'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, XDG_STATE_HOME: install, LOCALAPPDATA: install } });
    const closed = once(proc, 'close');
    afterLifo(t, async () => {
      if (proc.exitCode !== null) return;
      proc.stdin.end('\x1b[27;5u');
      if (!await Promise.race([closed.then(() => true), delay(2000, false, { ref: false })])) proc.kill();
    });
    let output = '';
    proc.stdout.setEncoding('utf8').on('data', part => { output += part; });
    async function waitFor(predicate, label) {
      const deadline = Date.now() + 15000;
      while (!predicate(output)) {
        assert.ok(proc.exitCode === null && Date.now() < deadline, label);
        await delay(15);
      }
    }
    async function see(text) {
      await waitFor(raw => stripVTControlCharacters(raw).includes(text), 'terminal did not display ' + text);
      output = '';
    }
    async function reopened() {
      await waitFor(raw => raw.includes('\x1b[?1049l') && raw.includes('\x1b[?1049h'), 'terminal did not reopen');
      output = output.slice(output.indexOf('\x1b[?1049h'));
    }
    return { proc, closed, see, waitFor, reopened, clear: () => { output = ''; } };
  }
  const first = launch(), peer = launch();
  await Promise.all([first.see('Main lead'), peer.see('Main lead')]);
  first.proc.stdin.write('Main draft\tPending side prompt\r');
  peer.proc.stdin.write('Other terminal draft');
  await peer.see('Other terminal draft');
  peer.proc.stdin.write('\t/away ' + interval + '\r');
  await peer.see('2 turns stopped');
  peer.proc.stdin.write('/queue\r');
  await peer.see('Retained queued work');
  await first.waitFor(() => requests.length > 0, 'the side message did not reach the hub');
  assert.equal(requests[0].path, '/api/leads/side/message');
  first.clear(); peer.clear();
  const changed = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(install, 'tui/teharness-tui.mjs'), changed, changed);
  await Promise.all([first.reopened(), peer.reopened()]);
  await Promise.all([first.see('Pending side prompt'), peer.see('Retained queued work')]);
  assert.deepEqual(cutoffs, [interval, interval]);
  const visits = path.join(install, 'teharness', 'tui');
  assert.equal(fs.existsSync(visits), false, 'reloading a foreground terminal is not a departure');
  peer.proc.stdin.write('\x1b');
  await peer.see('2 turns stopped');
  peer.proc.stdin.write('\t');
  await peer.see('Other terminal draft');
  first.proc.stdin.write('\t');
  await first.see('Main draft');
  first.proc.stdin.write('\t\r');
  await first.see('Already accepted by Side lead');
  assert.deepEqual(requests, [requests[0], requests[0]]);
  assert.equal(requests[0].body.text, 'Pending side prompt');
  first.proc.stdin.write('\x1b[27;5u'); peer.proc.stdin.write('\x1b[27;5u');
  assert.deepEqual(await Promise.all([first.closed, peer.closed]), [[0, null], [0, null]]);
  const checkpoint = path.join(visits, fs.readdirSync(visits)[0]);
  const previous = fs.readFileSync(checkpoint, 'utf8');
  offline = true;
  const unavailable = launch();
  await unavailable.see('offline');
  unavailable.proc.stdin.write('\x1b[27;5u');
  assert.deepEqual(await unavailable.closed, [0, null]);
  assert.equal(fs.readFileSync(checkpoint, 'utf8'), previous);
});
