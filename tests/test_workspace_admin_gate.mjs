// Workspace-admin gate: only an operator-token caller presenting the
// workspace-admin capability may create, change, or remove a TEHarness workspace.
// Agents are never given that capability, so they cannot mint workspaces.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';
import {

  readOperatorToken, ensureWorkspaceAdminToken, WORKSPACE_ADMIN_TOKEN_HEADER,
} from '../server/lib/operator-auth.mjs';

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


const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function send(port, { method = 'GET', pathName = '/api/workspaces', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers: { connection: 'close', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function withHub(run) {
  const dir = tmp('teharness-wsgate-');
  const stateDir = path.join(dir, 'state');
  const harness = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, operatorAuth: 'required' });
  try {
    const { url } = await harness.listen();
    const port = Number(new URL(url).port);
    const token = readOperatorToken(fs.realpathSync(stateDir));
    await run({ port, token, stateDir: fs.realpathSync(stateDir) });
  } finally {
    await harness.close();
    rmTempDir(dir);
  }
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });
const admin = (stateDir) => ({ [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(stateDir) });
const adminHeaders = (stateDir) => ({
  authorization: `Bearer ${readOperatorToken(fs.realpathSync(stateDir))}`,
  [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(fs.realpathSync(stateDir)),
});

test('workspace mutations need the workspace-admin capability', async () => {
  await withHub(async ({ port, token, stateDir }) => {
    const createBody = JSON.stringify({ action: 'upsert', id: 'ws-test-gate', name: 'Gate Test', path: '/tmp/gate-test' });

    // Operator token alone (what an agent using the CLI presents) is refused.
    let res = await send(port, { method: 'POST', headers: bearer(token), body: createBody });
    assert.equal(res.status, 403, 'token-only create must be refused');
    assert.equal(res.json.error, 'workspace_admin_required');

    // A wrong capability is refused.
    res = await send(port, { method: 'POST', headers: { ...bearer(token), [WORKSPACE_ADMIN_TOKEN_HEADER]: 'thwsadm_' + 'A'.repeat(43) }, body: createBody });
    assert.equal(res.status, 403);

    // No credential at all is refused by the operator gate.
    res = await send(port, { method: 'POST', body: createBody });
    assert.equal(res.status, 401);

    // The real capability creates the workspace.
    res = await send(port, { method: 'POST', headers: { ...bearer(token), ...admin(stateDir) }, body: createBody });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
    assert.ok((res.json.workspaces || []).some((w) => w.id === 'ws-test-gate'));

    // Removal without the capability is refused; with it, it succeeds.
    const removeBody = JSON.stringify({ action: 'remove', id: 'ws-test-gate' });
    res = await send(port, { method: 'POST', headers: bearer(token), body: removeBody });
    assert.equal(res.status, 403);
    res = await send(port, { method: 'POST', headers: { ...bearer(token), ...admin(stateDir) }, body: removeBody });
    assert.equal(res.status, 200);
    assert.ok(!(res.json.workspaces || []).some((w) => w.id === 'ws-test-gate'));

    // Reading the workspace list stays open with just the operator token.
    res = await send(port, { headers: bearer(token) });
    assert.equal(res.status, 200);
  });
});

test('compute-server createWorkspaceName needs the workspace-admin capability', async () => {
  await withHub(async ({ port, token, stateDir }) => {
    const body = JSON.stringify({ createWorkspaceName: 'Agent Minted', workspacePath: '/tmp/agent-minted' });
    const pathName = '/api/compute-servers/local/workspaces';

    let res = await send(port, { method: 'POST', pathName, headers: bearer(token), body });
    assert.equal(res.status, 403, 'token-only createWorkspaceName must be refused');
    assert.equal(res.json.error, 'workspace_admin_required');

    // With the capability the gate passes and the request proceeds to server lookup.
    res = await send(port, { method: 'POST', pathName, headers: { ...bearer(token), ...admin(stateDir) }, body });
    assert.notEqual(res.status, 403, 'admin capability must pass the gate');

    // The creation is audited with creator and approver after the synchronous save.
    const audit = fs.readFileSync(path.join(stateDir, 'workspace-audit.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line));
    assert.ok(audit.some((r) => r.action === 'create' && r.creator === 'owner' && r.approver === 'owner'),
      'compute-server creation must be audited with creator/approver');
  });
});

test('browser sessions need workspace-admin authority at minting time', async () => {
  await withHub(async ({ port, token, stateDir }) => {
    const mintSession = async (extraHeaders) => {
      const login = await send(port, { method: 'POST', pathName: '/api/operator/login-code',
        headers: { ...bearer(token), ...extraHeaders }, body: '{}' });
      assert.equal(login.status, 200, JSON.stringify(login.json).slice(0, 200));
      assert.ok(login.json.code);
      const redeem = await send(port, { method: 'GET', pathName: `/?login=${login.json.code}` });
      assert.equal(redeem.status, 302);
      const setCookie = redeem.headers['set-cookie'];
      assert.ok(Array.isArray(setCookie) && setCookie.length > 0, 'sign-in must set a session cookie');
      return setCookie[0].split(';')[0];
    };
    const body = JSON.stringify({ action: 'upsert', id: 'ws-browser', name: 'Browser', path: '/tmp/browser' });

    // A session minted from the operator token alone has no workspace-admin authority.
    const plainCookie = await mintSession({});
    let res = await send(port, { method: 'POST', headers: { cookie: plainCookie }, body });
    assert.equal(res.status, 403, 'operator-only session must not create workspaces');
    assert.equal(res.json.error, 'workspace_admin_required');

    // A session minted with the workspace-admin credential carries admin authority.
    const adminCookie = await mintSession(admin(stateDir));
    res = await send(port, { method: 'POST', headers: { cookie: adminCookie }, body });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
    assert.ok((res.json.workspaces || []).some((w) => w.id === 'ws-browser'));
  });
});

test('a pre-existing torn audit tail is repaired before the write-ahead record', async () => {
  await withHub(async ({ port, token, stateDir }) => {
    // Simulate an interrupted append from a previous process: a partial row with no
    // trailing newline. The next change must repair it, not append behind it.
    fs.appendFileSync(path.join(stateDir, 'workspace-audit.jsonl'), '{"at":"2026-12-30T00:00:00.000Z","action":"cre');
    const res = await send(port, { method: 'POST', headers: { ...bearer(token), ...admin(stateDir) },
      body: JSON.stringify({ action: 'upsert', id: 'ws-torn', name: 'Torn', path: '/tmp/torn' }) });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
    const rows = fs.readFileSync(path.join(stateDir, 'workspace-audit.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)); // throws if any row is malformed
    assert.ok(rows.some((r) => r.action === 'create' && r.workspaceId === 'ws-torn' && r.phase === 'pending'));
    assert.ok(rows.some((r) => r.action === 'create' && r.workspaceId === 'ws-torn' && r.phase === 'committed'));
  });
});

test('the workspace-admin credential is fetched only by operator-token callers', async () => {
  await withHub(async ({ port, token, stateDir }) => {
    const pathName = '/api/operator/workspace-admin-token';

    // Operator token: the in-memory credential is returned.
    let res = await send(port, { pathName, headers: bearer(token) });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 200));
    assert.equal(res.json.token, ensureWorkspaceAdminToken(stateDir));

    // No credential: refused by the operator gate.
    res = await send(port, { pathName });
    assert.equal(res.status, 401);

    // A browser session (minted without the capability) must not fetch it.
    const login = await send(port, { method: 'POST', pathName: '/api/operator/login-code',
      headers: bearer(token), body: '{}' });
    assert.equal(login.status, 200);
    const redeem = await send(port, { method: 'GET', pathName: `/?login=${login.json.code}` });
    assert.equal(redeem.status, 302);
    const cookie = redeem.headers['set-cookie'][0].split(';')[0];
    res = await send(port, { pathName, headers: { cookie } });
    assert.equal(res.status, 403, 'browser sessions must not fetch the credential');
    assert.equal(res.json.error, 'operator_token_required');

    // A wrong bearer is refused.
    res = await send(port, { pathName, headers: bearer('thop_' + 'A'.repeat(43)) });
    assert.equal(res.status, 401);
  });
});

test('a failed directory sync is retried on the next audit write, not forgotten', async () => {
  await withHub(async ({ port, token, stateDir }) => {
    const body = JSON.stringify({ action: 'upsert', id: 'ws-dirsync', name: 'DirSync', path: '/tmp/dirsync' });
    const headers = { ...bearer(token), ...admin(stateDir) };
    const realFsync = fs.fsyncSync;
    let dirSyncAttempts = 0;
    let failDirSync = true;
    fs.fsyncSync = (fd) => {
      if (fs.fstatSync(fd).isDirectory()) {
        dirSyncAttempts += 1;
        if (failDirSync) throw new Error('injected directory fsync failure');
      }
      return realFsync(fd);
    };
    try {
      // First attempt: the row is written and file-synced, but the directory
      // sync fails, so the change must be refused.
      let res = await send(port, { method: 'POST', headers, body });
      assert.notEqual(res.status, 200, 'change must be refused while the directory entry is not durable');
      assert.equal(dirSyncAttempts, 1);
      failDirSync = false;
      // Next attempt: the pending directory-sync obligation must be retried
      // even though the audit file now exists.
      res = await send(port, { method: 'POST', headers, body });
      assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
      assert.equal(dirSyncAttempts, 2, 'directory sync must be re-attempted on the next write');
      const rows = fs.readFileSync(path.join(stateDir, 'workspace-audit.jsonl'), 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(rows.filter((r) => r.workspaceId === 'ws-dirsync' && r.phase === 'pending').length, 2,
        'one pending row per attempt, no duplicate appends');
      assert.equal(rows.filter((r) => r.workspaceId === 'ws-dirsync' && r.phase === 'committed').length, 1);
    } finally {
      fs.fsyncSync = realFsync;
    }
  });
});

test('repeated MicroVM start without diskSizeMiB preserves the registry disk size', async () => {
  // Regression: a repeated start that omits diskSizeMiB used to reset the
  // registry entry to the 512 MiB default, losing the size chosen at first
  // start. The registry must keep the originally recorded size.
  const dir = tmp('teharness-wsgate-disk-');
  const server = createHarnessServer({
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    tesiProfile: null,
    attachLeadConnectors: false,
    runImpl: async () => ({ outcome: 'success', stdout: '1.0.0', stderr: '', exitCode: 0 }),
  });
  try {
    const { url } = await server.listen();
    const admin = { 'content-type': 'application/json', ...adminHeaders(dir) };
    const created = await fetch(`${url}/api/workspaces`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({
        id: 'ws-disk', name: 'Disk Size', isolationMode: 'microvm-luks2',
        computers: [{ computerId: 'local', allowWorkers: true }],
      }),
    }).then((r) => r.json());
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300));
    assert.equal(created.workspace.isolationMode, 'microvm-luks2');

    const hostInfo = await fetch(`${url}/api/workspaces/isolation-host`).then((r) => r.json());
    if (!hostInfo.host?.readyForMicroVmLuks2) return; // host cannot boot a VM here

    const registrySize = () => JSON.parse(
      fs.readFileSync(path.join(dir, 'microvms', 'registry.json'), 'utf8')
    ).workspaces['ws-disk'].diskSizeMiB;
    const start = (body) => fetch(`${url}/api/workspaces/ws-disk/runtime/start`, {
      method: 'POST', headers: admin, body: JSON.stringify(body),
    }).then((r) => r.json());
    const stop = () => fetch(`${url}/api/workspaces/ws-disk/runtime/stop`, {
      method: 'POST', headers: admin, body: JSON.stringify({}),
    }).then((r) => r.json());

    const first = await start({ diskSizeMiB: 64, memMiB: 320, vcpus: 1 });
    assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300));
    assert.equal(registrySize(), 64);

    // Repeated start without a size must not reset the recorded size to 512.
    const again = await start({ memMiB: 320, vcpus: 1 });
    assert.equal(again.ok, true, JSON.stringify(again).slice(0, 300));
    assert.equal(registrySize(), 64, 'repeated start without diskSizeMiB must preserve the registry size');

    // Same after a stop/start cycle.
    assert.equal((await stop()).ok, true);
    const restarted = await start({ memMiB: 320, vcpus: 1 });
    assert.equal(restarted.ok, true, JSON.stringify(restarted).slice(0, 300));
    assert.equal(registrySize(), 64, 'restart without diskSizeMiB must preserve the registry size');
    assert.equal((await stop()).ok, true);
  } finally {
    await server.close();
    rmTempDir(dir);
  }
});

test('workspace changes are recorded in the audit log', async () => {
  await withHub(async ({ port, token, stateDir }) => {
    const body = JSON.stringify({ action: 'upsert', id: 'ws-audit', name: 'Audit', path: '/tmp/audit' });
    const res = await send(port, { method: 'POST', headers: { ...bearer(token), ...admin(stateDir) }, body });
    assert.equal(res.status, 200);
    const audit = fs.readFileSync(path.join(stateDir, 'workspace-audit.jsonl'), 'utf8').trim().split('\n');
    const rows = audit.map((line) => JSON.parse(line));
    assert.ok(rows.some((r) => r.action === 'create' && r.workspaceId === 'ws-audit' && r.via === 'workspace-admin'
      && r.creator === 'owner' && r.approver === 'owner'));
  });
});
