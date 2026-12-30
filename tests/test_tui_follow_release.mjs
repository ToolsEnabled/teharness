import assert from 'node:assert/strict';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const source = fileURLToPath(new URL('../', import.meta.url));

// An install switches releases by moving a link (`current`) to a new folder; the old build's own file never
// changes. A TUI launched with --hot-reload and TEHARNESS_TUI_FOLLOW must restart into the release the link now
// names, after a pause in typing, and keep the draft.
test('hot reload follows a release link into the newly installed release and keeps the draft', { timeout: 60000, skip: process.platform === 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness follow '));
  afterLifo(t, () => rmDirResilient(root));
  const releases = ['r1', 'r2'].map((name) => {
    const dir = path.join(root, 'releases', name);
    for (const item of ['bin', 'server', 'tui', 'web', 'package.json']) {
      fs.cpSync(path.join(source, item), path.join(dir, item), { recursive: true });
    }
    return fs.realpathSync(dir);
  });
  const current = path.join(root, 'current');
  fs.symlinkSync(releases[0], current);
  const lead = { id: 'main', name: 'Main lead', provider: 'claude', messages: [] };
  const state = { activeLeadId: lead.id, sideLeadIds: [], leads: [lead] };
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: state\ndata: ' + JSON.stringify(state) + '\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/state' ? state : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  afterLifo(t, () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const url = 'http://127.0.0.1:' + server.address().port;
  // The launcher is the old release's own bin, as when the owner started it before the switch.
  const proc = spawn(process.execPath, [path.join(releases[0], 'bin/teharness.mjs'), 'tui', '--url', url, '--hot-reload'],
    { stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, XDG_STATE_HOME: root, TEHARNESS_TUI_FOLLOW: current } });
  const closed = once(proc, 'close');
  afterLifo(t, async () => {
    if (proc.exitCode !== null) return;
    proc.stdin.end('\x1b[27;5u');
    if (!await Promise.race([closed.then(() => true), delay(2000, false, { ref: false })])) proc.kill();
  });
  let output = '';
  proc.stdout.setEncoding('utf8').on('data', part => { output += part; });
  async function waitFor(predicate, label, ms = 15000) {
    const deadline = Date.now() + ms;
    while (!predicate(output)) {
      assert.ok(proc.exitCode === null && Date.now() < deadline, label);
      await delay(15);
    }
  }
  const see = async (text) => { await waitFor(raw => stripVTControlCharacters(raw).includes(text), 'terminal did not display ' + text); output = ''; };
  const tuiRelease = () => {
    const ppidStr = String(proc.pid);
    const kids = execFileSync('ps', ['-eo', 'ppid=,args='], { encoding: 'utf8' })
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => {
        const m = line.match(/^(\d+)\s+([\s\S]+)$/);
        return m && m[1] === ppidStr;
      })
      .map(line => line.replace(/^\d+\s+/, ''))
      .join('\n');
    const hit = releases.find(r => kids.includes(path.join(r, 'tui', 'teharness-tui.mjs')));
    return hit ? path.basename(hit) : 'unknown: ' + kids.trim();
  };

  await see('Main lead');
  assert.equal(tuiRelease(), 'r1');
  proc.stdin.write('Keep this draft');
  await see('Keep this draft');
  // Switch the link the way an installer does (atomic replace).
  const tmp = path.join(root, '.current-new');
  fs.symlinkSync(releases[1], tmp);
  fs.renameSync(tmp, current);
  // Typing continues right after the switch: no reload while the person is typing.
  proc.stdin.write('!');
  await delay(1600);
  assert.ok(!output.includes('\x1b[?1049l'), 'reloaded while the person was typing');
  await waitFor(raw => raw.includes('\x1b[?1049l') && raw.includes('\x1b[?1049h'), 'terminal did not reopen into the new release', 20000);
  output = output.slice(output.indexOf('\x1b[?1049h'));
  await see('Keep this draft!');
  await waitFor(() => tuiRelease() === 'r2', 'the TUI did not restart from the release the link names');
  proc.stdin.write('\x1b[27;5u');
  assert.deepEqual(await closed, [0, null]);
});
