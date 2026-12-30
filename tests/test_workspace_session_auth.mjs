// The desktop window's workspace helper (bin/workspace-session.mjs) calls POST /api/workspace-files/session.
// With operator sign-in required, the helper must authorize that call with the hub's token, sent only after
// the hub proves it holds it; without the token the route is refused before the workspace code runs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createHarnessServer } from '../server/teharness-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exec = promisify(execFile);

test('desktop workspace handle is issued with the operator token and refused without it', { skip: process.platform === 'win32' ? 'POSIX profile permissions' : false, timeout: 60_000 }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'th-ws-session-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const credential = 'abcdefghijklmnop';
  const seenAtPortal = [];
  // A local TECI profile: ticket exchange gives the workspace cookie; the session check accepts it.
  const portal = http.createServer((req, res) => {
    seenAtPortal.push({ path: req.url, authorization: req.headers.authorization });
    const json = (status, data, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };
    if (req.method === 'POST' && req.url === '/auth/exchange') {
      return json(200, { ok: true }, { 'set-cookie': `tesi_local_fixture=${credential}; Path=/; HttpOnly` });
    }
    if (req.headers.cookie !== `tesi_local_fixture=${credential}`) return json(401, {});
    if (req.url === '/api/local/session') return json(200, { instanceName: 'fixture', conversationId: 'conv', csrfToken: 'synthetic' });
    return json(404, {});
  });
  await new Promise((resolve) => portal.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => portal.close(resolve)));
  const ctl = path.join(dir, 'ctl.mjs');
  fs.writeFileSync(ctl, `const a = process.argv[2];
if (a === 'describe') process.stdout.write(JSON.stringify({ instance: 'fixture', port: ${portal.address().port}, conversationId: 'conv' }));
else if (a === 'ticket') process.stdout.write('fixture-ticket');
else process.exit(2);
`);

  const stateDir = path.join(dir, 'state');
  const hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, operatorAuth: 'required', execMode: 'preview' });
  t.after(() => hub.close());
  const { url } = await hub.listen();
  const realState = fs.realpathSync(stateDir);
  fs.writeFileSync(path.join(realState, 'workspace-session.json'), JSON.stringify({ harnessOrigin: url, instance: 'fixture', ctl }), { mode: 0o600 });
  fs.chmodSync(path.join(realState, 'workspace-session.json'), 0o600);

  // Without the operator token the route is refused by the sign-in gate.
  const anon = await fetch(`${url}/api/workspace-files/session`, { method: 'POST', headers: { origin: url, cookie: `tesi_local_fixture=${credential}` } });
  assert.equal(anon.status, 401);
  assert.equal((await anon.json()).error, 'operator_auth_required');

  // The helper, as the desktop window runs it, gets a handle.
  const env = { ...process.env, TEHARNESS_STATE_DIR: realState };
  delete env.TEHARNESS_OPERATOR_TOKEN;
  const { stdout } = await exec(process.execPath, [path.join(ROOT, 'bin', 'workspace-session.mjs'), url], { env, timeout: 30_000 });
  assert.match(stdout, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(seenAtPortal.some((row) => row.authorization), false, 'the operator token never goes to the TECI profile');

  // A helper whose state folder holds a different token sends nothing and is refused.
  const other = path.join(dir, 'other');
  fs.mkdirSync(other, { mode: 0o700 });
  fs.writeFileSync(path.join(other, 'operator-token'), `thop_${'W'.repeat(43)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(other, 'workspace-session.json'), JSON.stringify({ harnessOrigin: url, instance: 'fixture', ctl }), { mode: 0o600 });
  const refused = await exec(process.execPath, [path.join(ROOT, 'bin', 'workspace-session.mjs'), url], { env: { ...env, TEHARNESS_STATE_DIR: other }, timeout: 30_000 })
    .then(() => 0, (err) => err.code);
  assert.equal(refused, 1);
});
