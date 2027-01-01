// Operator sign-in for the hub API (server/lib/operator-auth.mjs).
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
import {
  candidateOperatorTokens, chooseOperatorToken, createOperatorGate, ensureOperatorToken, hubAuthHeaders, OPERATOR_POLICY_FILE,
  OPERATOR_PROOF_PATH, OPERATOR_TOKEN_FILE, OPERATOR_TOKEN_PATTERN, operatorProof, pruneLocalHubRegistry, readOperatorToken,
  resolveOperatorAuthPolicy, teciCapabilityToken, TECI_TOKEN_HEADER, TECI_TOKEN_PATTERN, tokenFingerprint,
  verifyHubHoldsToken, writePrivateFile,
} from '../server/lib/operator-auth.mjs';
import { createMachineBridge } from '../server/lib/connect-relay.mjs';
import { createConnectHubProxy } from '../server/lib/remote-tui.mjs';
import { scrubEnvForSubscriptionCli } from '../server/lib/safety-guard.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exec = promisify(execFile);
const posix = process.platform !== 'win32';

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Hub close() can leave a debounced state save that recreates files while
// cleanup runs; retry ENOTEMPTY/EBUSY/EPERM instead of failing the test.
function rmTempDir(dir) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      return;
    } catch (error) {
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function send(port, { method = 'GET', pathName = '/api/state', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers: { connection: 'close', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function withHub(options, run) {
  const dir = tmp('teharness-opauth-');
  const stateDir = path.join(dir, 'state');
  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, ...options });
  try {
    const { url } = await harness.listen();
    const port = Number(new URL(url).port);
    const token = readOperatorToken(fs.realpathSync(stateDir));
    await run({ port, url, token, stateDir: fs.realpathSync(stateDir), harness });
  } finally {
    await harness.close();
    rmTempDir(dir);
  }
}

test('token file is created private and replaced when other users could read it', { skip: !posix }, () => {
  const dir = tmp('teharness-optoken-');
  try {
    const first = ensureOperatorToken(dir);
    assert.ok(first.created);
    assert.match(first.token, OPERATOR_TOKEN_PATTERN);
    assert.equal(fs.statSync(path.join(dir, OPERATOR_TOKEN_FILE)).mode & 0o777, 0o600);
    assert.equal(ensureOperatorToken(dir).token, first.token, 'stable across starts');
    fs.chmodSync(path.join(dir, OPERATOR_TOKEN_FILE), 0o644);
    assert.equal(readOperatorToken(dir), null, 'a world-readable token is not used');
    const second = ensureOperatorToken(dir);
    assert.ok(second.rotated);
    assert.equal(second.reason, 'not_private');
    assert.notEqual(second.token, first.token);
    assert.equal(fs.statSync(path.join(dir, OPERATOR_TOKEN_FILE)).mode & 0o777, 0o600);
  } finally {
    rmTempDir(dir);
  }
});

test('migration policy: new installs require sign-in, existing ones get a bounded transition', () => {
  const dir = tmp('teharness-oppolicy-');
  try {
    const fresh = path.join(dir, 'fresh');
    fs.mkdirSync(fresh);
    assert.equal(resolveOperatorAuthPolicy(fresh, { env: {}, freshState: true }).mode, 'required');

    const existing = path.join(dir, 'existing');
    fs.mkdirSync(existing);
    const now = Date.parse('2026-12-05T00:00:00Z');
    const p = resolveOperatorAuthPolicy(existing, { env: {}, now, freshState: false });
    assert.equal(p.mode, 'transition');
    assert.equal(p.transitionUntil, '2026-12-19T00:00:00.000Z');
    // The record persists: a later start is still in transition, even if it now looks fresh.
    assert.equal(resolveOperatorAuthPolicy(existing, { env: {}, now: now + 1000, freshState: true }).mode, 'transition');
    const later = resolveOperatorAuthPolicy(existing, { env: {}, now: Date.parse('2026-12-19T00:00:01Z') });
    assert.equal(later.mode, 'required');
    assert.equal(later.enforcedBy, 'deadline');
    const saved = JSON.parse(fs.readFileSync(path.join(existing, OPERATOR_POLICY_FILE), 'utf8'));
    assert.equal(saved.mode, 'required');
    assert.equal(resolveOperatorAuthPolicy(existing, { env: { TEHARNESS_OPERATOR_AUTH: 'transition' } }).mode, 'transition');
    assert.throws(() => resolveOperatorAuthPolicy(existing, { env: { TEHARNESS_OPERATOR_AUTH: 'off' } }), /required|transition/);
  } finally {
    rmTempDir(dir);
  }
});

test('required mode: /api needs the token; health and worker routes keep their own rules', async () => {
  await withHub({ operatorAuth: 'required' }, async ({ port, token }) => {
    assert.match(token, OPERATOR_TOKEN_PATTERN);
    const none = await send(port);
    assert.equal(none.status, 401);
    assert.equal(none.json.error, 'operator_auth_required');
    assert.match(none.headers['www-authenticate'], /^Bearer /);
    const wrong = await send(port, { headers: { authorization: `Bearer thop_${'A'.repeat(43)}` } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.error, 'operator_auth_invalid');
    assert.equal((await send(port, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await send(port, { headers: { 'x-teharness-operator': token } })).status, 200);
    // Writes are refused the same way, before any handler runs.
    const post = await send(port, { method: 'POST', pathName: '/api/settings', headers: { 'content-type': 'application/json' }, body: '{"actPermission":"full"}' });
    assert.equal(post.status, 401);

    const health = await send(port, { pathName: '/health' });
    assert.equal(health.status, 200);
    assert.deepEqual(health.json.operatorAuth, { mode: 'required', fingerprint: tokenFingerprint(token) });
    // Pages stay reachable (they hold no data).
    assert.equal((await send(port, { pathName: '/' })).status, 200);
    // Worker routes answer with their own run-token refusal, not the operator one.
    const worker = await send(port, { method: 'POST', pathName: '/api/leads/lead-1/worker-command', headers: { 'x-teharness-run-token': 'thrun_x' }, body: '{}' });
    assert.notEqual(worker.status, 401);
    // The TECI tool route spends TECI credit: it needs the calling lead's TECI capability or the operator token.
    const teciBody = JSON.stringify({ objective: 'x', leadId: 'lead-1' });
    const teciCall = (headers) => send(port, { method: 'POST', pathName: '/api/teci/mcp-call', headers: { 'content-type': 'application/json', ...headers }, body: teciBody });
    const anon = await teciCall({});
    assert.equal(anon.status, 401);
    assert.equal(anon.json.error, 'teci_capability_required');
    const otherLead = await teciCall({ [TECI_TOKEN_HEADER]: teciCapabilityToken(token, 'lead-2') });
    assert.equal(otherLead.status, 401);
    assert.equal(otherLead.json.error, 'teci_capability_invalid');
    const forged = await teciCall({ [TECI_TOKEN_HEADER]: `thteci_${'F'.repeat(43)}` });
    assert.equal(forged.status, 401);
    assert.equal(forged.json.error, 'teci_capability_invalid');
    // The lead's own capability and the operator token both pass sign-in and reach the route's own rules
    // (hosted TECI is off in a fresh hub).
    for (const headers of [{ [TECI_TOKEN_HEADER]: teciCapabilityToken(token, 'lead-1') }, { authorization: `Bearer ${token}` }]) {
      const passed = await teciCall(headers);
      assert.equal(passed.status, 403, JSON.stringify(passed.json));
      assert.equal(passed.json.error, 'teci_api_not_enabled');
    }
  });
});

test('TECI capabilities are bound to one lead and to this hub', () => {
  const a = `thop_${'A'.repeat(43)}`;
  const b = `thop_${'B'.repeat(43)}`;
  assert.match(teciCapabilityToken(a, 'lead-1'), TECI_TOKEN_PATTERN);
  assert.equal(teciCapabilityToken(a, 'lead-1'), teciCapabilityToken(a, 'lead-1'));
  assert.notEqual(teciCapabilityToken(a, 'lead-1'), teciCapabilityToken(a, 'lead-2'));
  assert.notEqual(teciCapabilityToken(a, 'lead-1'), teciCapabilityToken(b, 'lead-1'));
  const dir = tmp('teharness-opteci-');
  try {
    const gate = createOperatorGate({ stateDir: dir, mode: 'required' });
    const cap = gate.teciTokenFor('lead-7');
    assert.equal(gate.checkTeciToken(cap, 'lead-7'), true);
    assert.equal(gate.checkTeciToken(cap, 'lead-8'), false);
    assert.equal(gate.checkTeciToken(gate.tokenForInternalUse(), 'lead-7'), false, 'the operator token is not a TECI capability');
    assert.equal(gate.checkTeciToken('', ''), false);
  } finally {
    rmTempDir(dir);
  }
});

test('proof of possession: programs send the token only to a hub that answers a fresh challenge with it', async () => {
  await withHub({ operatorAuth: 'required' }, async ({ port, url, token }) => {
    const nonce = 'n'.repeat(32);
    const answer = await send(port, { pathName: `${OPERATOR_PROOF_PATH}?nonce=${nonce}` });
    assert.equal(answer.status, 200);
    assert.ok(answer.json.proof === operatorProof(token, nonce), 'proof is HMAC(token, challenge)');
    assert.equal(answer.json.fingerprint, tokenFingerprint(token));
    assert.match(String(answer.headers['cache-control']), /no-store/);
    assert.ok(!JSON.stringify(answer.json).includes(token), 'the proof never carries the token');
    assert.equal((await send(port, { pathName: `${OPERATOR_PROOF_PATH}?nonce=short` })).status, 400);
    assert.equal((await send(port, { pathName: OPERATOR_PROOF_PATH })).status, 400);
    assert.equal(await verifyHubHoldsToken(url, token), true);
    assert.equal(await verifyHubHoldsToken(url, `thop_${'Z'.repeat(43)}`), false);
  });

  // A program that took over the port copies the public /health answer (mode and fingerprint) but cannot
  // answer the challenge, so it is never sent the token.
  const real = `thop_${'R'.repeat(43)}`;
  const seen = [];
  const impostor = http.createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization, operator: req.headers['x-teharness-operator'] });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end(JSON.stringify({ ok: true, operatorAuth: { mode: 'required', fingerprint: tokenFingerprint(real) } }));
    if (req.url.startsWith(OPERATOR_PROOF_PATH)) return res.end(JSON.stringify({ ok: true, fingerprint: tokenFingerprint(real), proof: 'a'.repeat(64) }));
    return res.end('{"ok":true}');
  });
  await new Promise((resolve) => impostor.listen(0, '127.0.0.1', resolve));
  const dir = tmp('teharness-opimpostor-');
  try {
    const impostorUrl = `http://127.0.0.1:${impostor.address().port}`;
    const headers = await hubAuthHeaders(impostorUrl, { stateDir: dir, env: { TEHARNESS_OPERATOR_TOKEN: real } });
    assert.deepEqual(headers, {});
    assert.equal(await verifyHubHoldsToken(impostorUrl, real), false);
    assert.ok(seen.length >= 2, 'health and proof were asked');
    assert.equal(seen.some((row) => row.authorization || row.operator || String(row.url).includes(real)), false, 'the token was never sent');
  } finally {
    await new Promise((resolve) => impostor.close(resolve));
    rmTempDir(dir);
  }
});

test('the transition ends at its deadline while the hub keeps running', () => {
  const dir = tmp('teharness-opdeadline-');
  try {
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const policy = resolveOperatorAuthPolicy(dir, { env: {}, now: clock, freshState: false });
    assert.equal(policy.mode, 'transition');
    const logs = [];
    const gate = createOperatorGate({ stateDir: dir, mode: 'transition', policy, now: () => clock, log: (line) => logs.push(line) });
    const anonymous = { method: 'GET', headers: {} };
    assert.equal(gate.check(anonymous, '/api/state').via, 'legacy');
    clock = Date.parse(policy.transitionUntil) - 1;
    assert.equal(gate.check(anonymous, '/api/state').via, 'legacy');
    clock += 2;
    const after = gate.check(anonymous, '/api/state');
    assert.equal(after.ok, false);
    assert.equal(after.status, 401);
    assert.equal(gate.publicStatus().mode, 'required');
    assert.equal(gate.status().enforcedBy, 'deadline');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, OPERATOR_POLICY_FILE), 'utf8'));
    assert.equal(saved.mode, 'required');
    assert.equal(saved.enforcedBy, 'deadline');
    assert.ok(logs.some((line) => /transition ended at its deadline/.test(line)));
    // A mode forced by TEHARNESS_OPERATOR_AUTH is the operator's explicit choice and is left alone.
    const forcedDir = tmp('teharness-opdeadline-env-');
    try {
      const forced = createOperatorGate({ stateDir: forcedDir, mode: 'transition', policy: { ...policy, source: 'env' }, now: () => clock });
      assert.equal(forced.check(anonymous, '/api/state').via, 'legacy');
    } finally {
      rmTempDir(forcedDir);
    }
  } finally {
    rmTempDir(dir);
  }
});

test('registry entries of exited hubs are pruned and never used to find a token', { skip: !posix }, () => {
  const dir = tmp('teharness-opprune-');
  const previous = process.env.XDG_STATE_HOME;
  try {
    const hubs = path.join(dir, 'hubs');
    fs.mkdirSync(hubs, { mode: 0o700 });
    const entry = (port, extra) => writePrivateFile(path.join(hubs, `${port}.json`), `${JSON.stringify({ version: 1, port, stateDir: dir, fingerprint: 'x', ...extra })}\n`);
    entry(45001, { pid: process.pid });
    entry(45002, { pid: 2 ** 30 });
    entry(45003, {});
    fs.writeFileSync(path.join(hubs, 'notes.txt'), 'not an entry');
    assert.equal(pruneLocalHubRegistry({ dir: hubs, alive: (pid) => pid === process.pid }), 2);
    assert.deepEqual(fs.readdirSync(hubs).sort(), ['45001.json', 'notes.txt']);

    // A stale entry left behind by a killed hub is not used to pick a token for whatever now holds the port.
    const xdg = path.join(dir, 'xdg');
    const regDir = path.join(xdg, 'teharness', 'hubs');
    fs.mkdirSync(regDir, { recursive: true, mode: 0o700 });
    const oldState = path.join(dir, 'old-hub');
    fs.mkdirSync(oldState, { mode: 0o700 });
    ensureOperatorToken(oldState);
    writePrivateFile(path.join(regDir, '45009.json'), `${JSON.stringify({ version: 1, port: 45009, stateDir: oldState, fingerprint: 'x', pid: 2 ** 30 })}\n`);
    process.env.XDG_STATE_HOME = xdg;
    assert.equal(candidateOperatorTokens('http://127.0.0.1:45009', { env: {} }).some((row) => row.source === 'registry'), false);
    writePrivateFile(path.join(regDir, '45009.json'), `${JSON.stringify({ version: 1, port: 45009, stateDir: oldState, fingerprint: 'x', pid: process.pid })}\n`);
    assert.equal(candidateOperatorTokens('http://127.0.0.1:45009', { env: {} }).some((row) => row.source === 'registry'), true);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    rmTempDir(dir);
  }
});

test('browser sign-in: one-time code becomes an HttpOnly SameSite=Strict session that survives a restart', async () => {
  const dir = tmp('teharness-opsession-');
  const stateDir = path.join(dir, 'state');
  let cookie;
  try {
    for (const round of [1, 2]) {
      const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, operatorAuth: 'required' });
      try {
        const { url } = await harness.listen();
        const port = Number(new URL(url).port);
        const token = readOperatorToken(fs.realpathSync(stateDir));
        if (round === 1) {
          // Without the token nobody can mint a code.
          assert.equal((await send(port, { method: 'POST', pathName: '/api/operator/login-code' })).status, 401);
          const minted = await send(port, { method: 'POST', pathName: '/api/operator/login-code', headers: { authorization: `Bearer ${token}` } });
          assert.equal(minted.status, 200);
          assert.equal(minted.json.url, `http://127.0.0.1:${port}/?login=${minted.json.code}`);
          const login = await send(port, { pathName: `/?login=${minted.json.code}` });
          assert.equal(login.status, 302);
          assert.equal(login.headers.location, '/');
          const setCookie = String(login.headers['set-cookie']);
          assert.match(setCookie, new RegExp(`^teharness_op_${port}=[A-Za-z0-9_-]{43};`));
          assert.match(setCookie, /HttpOnly/);
          assert.match(setCookie, /SameSite=Strict/);
          cookie = `teharness_op_${port}=${setCookie.split(';')[0].split('=')[1]}`;
          assert.equal((await send(port, { headers: { cookie } })).status, 200, 'session cookie works');
          const reused = await send(port, { pathName: `/?login=${minted.json.code}` });
          assert.equal(reused.status, 302);
          assert.equal(reused.headers['set-cookie'], undefined, 'a code works once');
          // A session cannot mint further codes.
          assert.equal((await send(port, { method: 'POST', pathName: '/api/operator/login-code', headers: { cookie } })).status, 403);
          // Cookie names carry the port, so the next hub on another port gets the same session under its name.
          cookie = cookie.split('=')[1];
        } else {
          const named = `teharness_op_${port}=${cookie}`;
          assert.equal((await send(port, { headers: { cookie: named } })).status, 200, 'sessions persist across restarts');
          const out = await send(port, { method: 'POST', pathName: '/api/operator/logout', headers: { cookie: named } });
          assert.equal(out.status, 200);
          assert.match(String(out.headers['set-cookie']), /Max-Age=0/);
          assert.equal((await send(port, { headers: { cookie: named } })).status, 401, 'logged-out session is refused');
        }
      } finally {
        await harness.close();
      }
    }
    if (posix) {
      assert.equal(fs.statSync(path.join(fs.realpathSync(stateDir), 'operator-sessions.json')).mode & 0o777, 0o600);
    }
  } finally {
    rmTempDir(dir);
  }
});

test('transition mode keeps old clients working, records them, and can be ended', async () => {
  await withHub({ operatorAuth: 'transition' }, async ({ port, token }) => {
    const legacy = await send(port, { headers: { 'user-agent': 'old-tui/1' } });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers['x-teharness-operator-auth'], 'transition');
    assert.equal((await send(port, { headers: { authorization: `Bearer thop_${'B'.repeat(43)}` } })).status, 401, 'a wrong token is still refused');
    assert.equal((await send(port, { method: 'POST', pathName: '/api/operator/login-code' })).status, 403, 'no codes without the token');
    assert.equal((await send(port, { method: 'POST', pathName: '/api/operator/enforce' })).status, 403, 'no enforcing without a credential');
    const status = await send(port, { pathName: '/api/operator/auth', headers: { authorization: `Bearer ${token}` } });
    assert.equal(status.json.operatorAuth.mode, 'transition');
    assert.ok(status.json.operatorAuth.legacy.count >= 1);
    assert.ok(Object.keys(status.json.operatorAuth.legacy.clients).includes('old-tui/1'));
    const enforced = await send(port, { method: 'POST', pathName: '/api/operator/enforce', headers: { authorization: `Bearer ${token}` } });
    assert.equal(enforced.json.operatorAuth.mode, 'required');
    assert.equal((await send(port)).status, 401, 'enforced at once');
  });
});

test('CLI policy: an existing install starts in transition, a new one in required', async () => {
  const dir = tmp('teharness-opcli-');
  try {
    const existing = path.join(dir, 'existing');
    fs.mkdirSync(existing, { mode: 0o700 });
    fs.writeFileSync(path.join(existing, 'harness-state.json'), JSON.stringify({ leads: [], execMode: 'preview' }), { mode: 0o600 });
    const a = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: existing, operatorAuth: 'policy' });
    try {
      await a.listen();
      assert.equal(a.operatorAuth.mode, 'transition');
    } finally { await a.close(); }
    const fresh = path.join(dir, 'fresh');
    const b = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: fresh, operatorAuth: 'policy' });
    try {
      await b.listen();
      assert.equal(b.operatorAuth.mode, 'required');
    } finally { await b.close(); }
  } finally {
    rmTempDir(dir);
  }
});

test('a CLI with another state folder finds the hub token by port and fingerprint', async () => {
  const dir = tmp('teharness-opreg-');
  const xdg = path.join(dir, 'xdg');
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = xdg;
  const hubState = path.join(dir, 'hub');
  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir: hubState, operatorAuth: 'policy' });
  try {
    const { url } = await harness.listen();
    const port = Number(new URL(url).port);
    const token = readOperatorToken(fs.realpathSync(hubState));
    const health = (await send(port, { pathName: '/health' })).json;
    const otherState = path.join(dir, 'client');
    fs.mkdirSync(otherState, { mode: 0o700 });
    ensureOperatorToken(otherState); // a different hub's token in the client's own folder
    const chosen = chooseOperatorToken(candidateOperatorTokens(url, { stateDir: otherState, env: {} }), health);
    assert.equal(chosen?.source, 'registry');
    assert.ok(chosen.token === token, 'registry token matches the hub');

    // `teharness auth token --port N` prints exactly that token (compared, never printed here).
    const env = { ...process.env, XDG_STATE_HOME: xdg, TEHARNESS_STATE_DIR: otherState };
    delete env.TEHARNESS_OPERATOR_TOKEN;
    const { stdout } = await exec(process.execPath, [path.join(ROOT, 'bin', 'teharness.mjs'), 'auth', 'token', '--port', String(port)], { env, timeout: 30000 });
    assert.ok(stdout.trim() === token, 'auth token answered with the hub token');
    const status = await exec(process.execPath, [path.join(ROOT, 'bin', 'teharness.mjs'), 'auth', 'status', '--port', String(port), '--json'], { env, timeout: 30000 });
    assert.equal(JSON.parse(status.stdout).operatorAuth.mode, 'required');
    const login = await exec(process.execPath, [path.join(ROOT, 'bin', 'teharness.mjs'), 'auth', 'login-url', '--port', String(port), '--json'], { env, timeout: 30000 });
    assert.match(JSON.parse(login.stdout).url, new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?login=[A-Za-z0-9_-]{43}$`));
  } finally {
    await harness.close();
    if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    rmTempDir(dir);
  }
  assert.equal(fs.existsSync(path.join(xdg, 'teharness', 'hubs')) && fs.readdirSync(path.join(xdg, 'teharness', 'hubs')).length, false);
});

test('Connect bridge adds this hub token itself and never forwards a peer credential or sign-in route', async () => {
  const seen = [];
  const token = `thop_${'C'.repeat(43)}`;
  const bridge = createMachineBridge({
    hubUrl: 'http://127.0.0.1:45999',
    hubAuthorization: () => `Bearer ${token}`,
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const ok = await bridge.fetch('http://bridge/teharness/v1/hub/api/state', { method: 'GET', headers: { authorization: 'Bearer thop_peer' } });
  assert.equal(ok.status, 200);
  assert.equal(seen[0].headers.authorization, `Bearer ${token}`);
  const refused = await bridge.fetch('http://bridge/teharness/v1/hub/api/operator/login-code', { method: 'POST', headers: {} });
  assert.equal(refused.status, 403);
  assert.equal(seen.length, 1);
});

test('Connect hub proxy accepts only the terminal holding its own secret', async () => {
  const calls = [];
  const host = {
    peers: () => [{ state: 'connected', relayPairId: 'pair-1', peerDeviceId: 'dev-1' }],
    probe: async () => ({ hasHub: true, name: 'Desk' }),
    request: async (pair, method, bridgePath, init) => {
      calls.push({ method, bridgePath, headers: init.headers });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
    },
  };
  const proxy = await createConnectHubProxy({ host, waitPeerMs: 1000 });
  try {
    assert.match(proxy.operatorToken, OPERATOR_TOKEN_PATTERN);
    const port = proxy.port;
    assert.equal((await send(port)).status, 401, 'another local program without the secret');
    assert.equal((await send(port, { headers: { authorization: `Bearer thop_${'D'.repeat(43)}` } })).status, 401);
    assert.equal((await send(port, { headers: { origin: 'https://example.com', authorization: `Bearer ${proxy.operatorToken}` } })).status, 403, 'a web page');
    const ok = await send(port, { headers: { authorization: `Bearer ${proxy.operatorToken}` } });
    assert.equal(ok.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.authorization, undefined, 'the proxy secret is not forwarded');
    // The terminal checks the proxy before sending its secret: the proxy answers the challenge itself,
    // and only for local programs (not web pages, not forwarded to the remote hub).
    assert.equal(await verifyHubHoldsToken(`http://127.0.0.1:${port}`, proxy.operatorToken), true);
    assert.equal(await verifyHubHoldsToken(`http://127.0.0.1:${port}`, `thop_${'Q'.repeat(43)}`), false);
    assert.equal((await send(port, { pathName: `${OPERATOR_PROOF_PATH}?nonce=${'n'.repeat(32)}`, headers: { origin: 'https://example.com' } })).status, 403);
    assert.equal(calls.length, 1, 'proof requests are not forwarded');
  } finally {
    await proxy.close();
  }
});

test('agents never inherit the operator token or a TECI capability', () => {
  const clean = scrubEnvForSubscriptionCli({ PATH: '/bin', TEHARNESS_OPERATOR_TOKEN: `thop_${'E'.repeat(43)}`, TEHARNESS_TECI_TOKEN: `thteci_${'E'.repeat(43)}`, TEHARNESS_WORKSPACE_ADMIN_TOKEN: `thwsadm_${'E'.repeat(43)}` });
  assert.equal(clean.TEHARNESS_OPERATOR_TOKEN, undefined);
  assert.equal(clean.TEHARNESS_TECI_TOKEN, undefined);
  assert.equal(clean.TEHARNESS_WORKSPACE_ADMIN_TOKEN, undefined);
  assert.equal(clean.PATH, '/bin');
});

test('gate unit: invalid modes are refused', () => {
  const dir = tmp('teharness-opgate-');
  try {
    assert.throws(() => createOperatorGate({ stateDir: dir, mode: 'off' }), /Unknown operator sign-in mode/);
  } finally {
    rmTempDir(dir);
  }
});

test('Minor 1 security: login redemption never emits a protocol-relative open redirect', async () => {
  await withHub({}, async ({ port, token }) => {
    const minted = await send(port, {
      method: 'POST',
      pathName: '/api/operator/login-code',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(minted.status, 200);
    const code = minted.json.code;

    for (const crafted of [
      `/.//evil.example/?login=${code}`,
      '/a/..//evil.example?login=invalid',
      '/\\evil.example/?login=invalid',
      '///evil.example/path?login=invalid&keep=1',
    ]) {
      const res = await send(port, { pathName: crafted });
      assert.equal(res.status, 302, `${crafted} should redirect`);
      const loc = String(res.headers.location || '');
      assert.ok(loc.startsWith('/'), `Location must be a local path for ${crafted}: got ${loc}`);
      assert.ok(!/^\/[\\/]/.test(loc), `Location must never be protocol-relative for ${crafted}: got ${loc}`);
      assert.ok(!loc.includes('login='), `login query parameter must be stripped for ${crafted}: got ${loc}`);
    }
  });
});
