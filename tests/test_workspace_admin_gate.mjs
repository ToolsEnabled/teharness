// Workspace-admin gate (global:D192): only an operator-token caller presenting the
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });
const admin = (stateDir) => ({ [WORKSPACE_ADMIN_TOKEN_HEADER]: ensureWorkspaceAdminToken(stateDir) });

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

test('a signed-in browser session can create workspaces without the capability', async () => {
  await withHub(async ({ port, token }) => {
    // Mint a one-time sign-in code with the operator token, then redeem it for a
    // session cookie (sessions are only ever minted from the operator token).
    const login = await send(port, { method: 'POST', pathName: '/api/operator/login-code', headers: bearer(token), body: '{}' });
    assert.equal(login.status, 200, JSON.stringify(login.json).slice(0, 200));
    assert.ok(login.json.code);
    const redeem = await send(port, { method: 'GET', pathName: `/?login=${login.json.code}` });
    assert.equal(redeem.status, 302);
    const setCookie = redeem.headers['set-cookie'];
    assert.ok(Array.isArray(setCookie) && setCookie.length > 0, 'sign-in must set a session cookie');
    const cookie = setCookie[0].split(';')[0];

    // Cookie only: no bearer, no workspace-admin header — the browser workflow works.
    const body = JSON.stringify({ action: 'upsert', id: 'ws-browser', name: 'Browser', path: '/tmp/browser' });
    const res = await send(port, { method: 'POST', headers: { cookie }, body });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
    assert.ok((res.json.workspaces || []).some((w) => w.id === 'ws-browser'));
  });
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
