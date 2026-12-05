#!/usr/bin/env node
/**
 * test_chat_resume.mjs — End-to-end verification tests for /resume old chat archival & restoration:
 *   (a) Closing a lead durably flushes lead-history/<id>.json and archives complete metadata
 *       (chat title, model/provider/effort, workspace name + path, computer id + name, preview, timestamps).
 *   (b) GET /api/archived-leads supports multi-token filtering across title, model, workspace, computer, preview.
 *   (c) POST /api/archived-leads/:id/resume restores full messages, identity, model, workspace/computer,
 *       appends a calm resume divider, supports pinToSide, removes from archive, and persists across restart.
 *   (d) Native cliSession is preserved on same-route resume; recovered pre-existing orphan histories
 *       reconcile from lead-history/*.json + events.jsonl and populate pendingHandoffContext on resume.
 *   (e) Graceful fallback when the original workspace was deleted before resume.
 *   (f) TUI --modal resume renders cleanly in both dark and light themes showing title, model, workspace & computer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const TUI_SCRIPT = path.join(ROOT_DIR, 'tui', 'teharness-tui.mjs');
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function makeTempDir(prefix = 'teharness-resume-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitForLeadReady(baseUrl, leadId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await (await fetch(`${baseUrl}/api/state`)).json();
    const lead = snap.leads.find((l) => l.id === leadId);
    if (lead && lead.status === 'ready') return { snap, lead };
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for lead ${leadId} to become ready`);
}

test('closing a lead archives title, model, workspace, computer & full history and /resume restores cleanly across restart', async () => {
  const stateDir = makeTempDir('teharness-resume-a-');
  const wsDir = makeTempDir('teharness-resume-ws-');
  let instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    let { url } = await instance.listen();

    // Create a named workspace so workspaceName and folder path are distinct and verifiable.
    const wsRes = await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Launch Ops',
        path: wsDir,
        computerId: 'local',
        allowedWorkerComputers: ['local'],
      }),
    });
    assert.equal(wsRes.status, 200);
    const wsData = await wsRes.json();
    const wsId = wsData.workspace.id;

    // Spawn a lead with explicit title, model, effort, and workspace.
    const spawnRes = await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Release Checklist Chat',
        provider: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        workspaceId: wsId,
        workspace: wsDir,
        computerId: 'local',
      }),
    });
    assert.equal(spawnRes.status, 201);
    const spawned = (await spawnRes.json()).lead;

    // Send a turn so there is real conversation history, then close immediately (before store debounce).
    const msgRes = await fetch(`${url}/api/leads/${spawned.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Verify the release smoke tests and packaging hashes' }),
    });
    assert.equal(msgRes.status, 200);
    const { lead: beforeClose } = await waitForLeadReady(url, spawned.id);
    const msgCountBeforeClose = beforeClose.messages.length;
    assert.ok(msgCountBeforeClose >= 3, 'spawn + user + assistant messages expected');

    const delRes = await fetch(`${url}/api/leads/${spawned.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delData = await delRes.json();
    assert.equal(delData.ok, true);
    assert.equal(delData.deletedId, spawned.id);
    const archived = delData.archivedChat;
    assert.ok(archived, 'DELETE should return archivedChat record');
    assert.equal(archived.id, spawned.id);
    assert.equal(archived.title, 'Release Checklist Chat');
    assert.equal(archived.provider, 'codex');
    assert.equal(archived.model, 'gpt-6.2-sol');
    assert.equal(archived.effort, 'high');
    assert.equal(archived.workspaceId, wsId);
    assert.equal(archived.workspaceName, 'Launch Ops');
    assert.equal(archived.workspace, wsDir);
    assert.equal(archived.computerId, 'local');
    assert.equal(archived.computerName, 'This computer');
    assert.equal(archived.messageCount, msgCountBeforeClose);
    assert.match(archived.preview, /release smoke tests/i);

    // Query GET /api/archived-leads with multi-token filters (title, model, workspace, computer).
    for (const q of ['Release Checklist', 'gpt-6.2-sol', 'Launch Ops', 'This computer', 'codex launch', 'packaging hashes']) {
      const listRes = await fetch(`${url}/api/archived-leads?q=${encodeURIComponent(q)}`);
      assert.equal(listRes.status, 200);
      const listData = await listRes.json();
      assert.equal(listData.chats.length, 1, `filter "${q}" should match archived chat`);
      assert.equal(listData.chats[0].id, spawned.id);
    }

    // Detail endpoint returns transcript messages.
    const detailRes = await fetch(`${url}/api/archived-leads/${spawned.id}`);
    assert.equal(detailRes.status, 200);
    const detailData = await detailRes.json();
    assert.equal(detailData.chat.id, spawned.id);
    assert.equal(detailData.messageCount, msgCountBeforeClose);
    assert.ok(detailData.messages.some((m) => m.role === 'user' && /packaging hashes/.test(m.text)));

    // Resume into main chat.
    const resRes = await fetch(`${url}/api/archived-leads/${spawned.id}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(resRes.status, 200);
    const resData = await resRes.json();
    assert.equal(resData.ok, true);
    assert.equal(resData.resumed, true);
    assert.equal(resData.state.activeLeadId, spawned.id);
    const resumed = resData.lead;
    assert.equal(resumed.id, spawned.id);
    assert.equal(resumed.name, 'Release Checklist Chat');
    assert.equal(resumed.provider, 'codex');
    assert.equal(resumed.model, 'gpt-6.2-sol');
    assert.equal(resumed.workspaceId, wsId);
    assert.equal(resumed.workspace, wsDir);
    assert.equal(resumed.computerId, 'local');
    assert.equal(resumed.messages.length, msgCountBeforeClose + 1);
    const divider = resumed.messages.at(-1);
    assert.equal(divider.role, 'system');
    assert.equal(divider.kind, 'handoff');
    assert.match(divider.text, /Resumed "Release Checklist Chat"/);
    assert.match(divider.text, /Launch Ops/);
    assert.ok(resumed.pendingHandoffContext && resumed.pendingHandoffContext.includes('packaging hashes'));

    // Archive no longer lists the resumed active chat.
    const afterList = await (await fetch(`${url}/api/archived-leads`)).json();
    assert.equal(afterList.chats.some((c) => c.id === spawned.id), false);

    // Resuming an already-active chat focuses it without duplicating.
    const dupRes = await fetch(`${url}/api/archived-leads/${spawned.id}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(dupRes.status, 200);
    const dupData = await dupRes.json();
    assert.equal(dupData.alreadyActive, true);
    assert.equal(dupData.state.leads.filter((l) => l.id === spawned.id).length, 1);

    // Close again, then resume pinned into Side Chat.
    const del2 = await fetch(`${url}/api/leads/${spawned.id}`, { method: 'DELETE' });
    assert.equal(del2.status, 200);
    const activeBeforeSide = (await (await fetch(`${url}/api/state`)).json()).activeLeadId;
    const sideRes = await fetch(`${url}/api/archived-leads/${spawned.id}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinToSide: true }),
    });
    assert.equal(sideRes.status, 200);
    const sideData = await sideRes.json();
    assert.equal(sideData.state.activeLeadId, activeBeforeSide);
    assert.deepEqual(sideData.state.sideLeadIds, [spawned.id]);

    // Restart server and verify resumed lead + full history survive durably.
    await instance.close();
    instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
    ({ url } = await instance.listen());
    const afterRestart = await (await fetch(`${url}/api/leads/${spawned.id}/messages`)).json();
    assert.ok(afterRestart.messages.some((m) => m.role === 'user' && /packaging hashes/.test(m.text)));

    // Missing ID returns 404.
    const missing = await fetch(`${url}/api/archived-leads/lead-does-not-exist/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'archived_chat_not_found');
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('native cliSession survives close and resume when route is unchanged, and orphan lead-history reconciles cleanly', async () => {
  const stateDir = makeTempDir('teharness-resume-b-');
  const histDir = path.join(stateDir, 'lead-history');
  fs.mkdirSync(histDir, { recursive: true });

  // Seed a pre-existing orphaned lead-history file and matching events.jsonl entries (pre-upgrade closed chat).
  const orphanId = 'lead-old999';
  fs.writeFileSync(path.join(histDir, `${orphanId}.json`), JSON.stringify({
    historyFormat: 'split-v1',
    leadId: orphanId,
    messages: [
      {
        id: 'm_old1',
        role: 'assistant',
        at: '2026-12-02T10:00:00.000Z',
        provider: 'antigravity',
        providerLabel: 'Antigravity',
        model: 'Gemini 4 Neon',
        modelId: 'gemini-4-neon',
        modelLabel: 'Gemini 4 Neon',
        modelShort: 'Gemini 4 Neon',
        text: 'Spawned **Agent9** on `feat/agent9` using **Antigravity · Gemini 4 Neon** (`agy stream-json`).',
      },
      {
        id: 'm_old2',
        role: 'user',
        at: '2026-12-02T10:01:00.000Z',
        text: 'Audit the billing webhook retry queue before launch',
      },
      {
        id: 'm_old3',
        role: 'assistant',
        at: '2026-12-02T10:02:00.000Z',
        provider: 'claude',
        providerLabel: 'Claude Code',
        model: 'Claude Opus 5.5',
        modelId: 'claude-opus-5-5',
        modelLabel: 'Claude Opus 5.5',
        modelShort: 'Claude Opus 5.5',
        text: 'Checked the retry queue and confirmed exponential backoff.',
      },
    ],
  }, null, 2));
  fs.writeFileSync(path.join(stateDir, 'events.jsonl'), [
    JSON.stringify({ at: '2026-12-02T10:00:00.000Z', type: 'lead_spawned', leadId: orphanId, computerId: 'local', provider: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' }),
    JSON.stringify({ at: '2026-12-02T10:15:00.000Z', type: 'lead_deleted', leadId: orphanId, provider: 'claude', detail: 'Deleted lead "Billing Queue Audit"' }),
  ].join('\n') + '\n');

  let instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    let { url } = await instance.listen();

    // GET /api/archived-leads reconciles the pre-existing orphaned chat with renamed title and final model!
    const listData = await (await fetch(`${url}/api/archived-leads`)).json();
    const recovered = listData.chats.find((c) => c.id === orphanId);
    assert.ok(recovered, 'pre-existing orphan lead-history should be reconciled automatically');
    assert.equal(recovered.title, 'Billing Queue Audit');
    assert.equal(recovered.provider, 'claude');
    assert.equal(recovered.model, 'claude-opus-5-5');
    assert.equal(recovered.computerId, 'local');
    assert.equal(recovered.computerName, 'This computer');
    assert.equal(recovered.messageCount, 3);
    assert.equal(recovered.recoveredFromHistory, true);
    assert.match(recovered.preview, /billing webhook retry queue/i);

    // Resuming the recovered chat restores all 3 messages + divider and populates pendingHandoffContext.
    const recResume = await (await fetch(`${url}/api/archived-leads/${orphanId}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(recResume.ok, true);
    assert.equal(recResume.restoredNativeSession, false);
    assert.equal(recResume.lead.name, 'Billing Queue Audit');
    assert.equal(recResume.lead.provider, 'claude');
    assert.equal(recResume.lead.messages.length, 4);
    assert.ok(recResume.lead.pendingHandoffContext.includes('billing webhook retry queue'));

    // Now test native cliSession persistence across close -> resume!
    await instance.close();
    const stateFile = path.join(stateDir, 'harness-state.json');
    const diskState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const targetLead = diskState.leads.find((l) => l.id === orphanId);
    assert.ok(targetLead);
    targetLead.cliSession = {
      computerId: 'local',
      provider: 'claude',
      accountId: null,
      cwd: targetLead.workspace,
      threadId: 'sess-native-xyz-123',
    };
    targetLead.cliSessionId = 'sess-native-xyz-123';
    targetLead.threadId = 'sess-native-xyz-123';
    fs.writeFileSync(stateFile, JSON.stringify(diskState, null, 2));

    instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
    ({ url } = await instance.listen());

    const closeRes = await (await fetch(`${url}/api/leads/${orphanId}`, { method: 'DELETE' })).json();
    assert.equal(closeRes.archivedChat.hasNativeSession, true);

    const nativeResume = await (await fetch(`${url}/api/archived-leads/${orphanId}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(nativeResume.ok, true);
    assert.equal(nativeResume.restoredNativeSession, true);
    assert.equal(nativeResume.lead.cliSession?.threadId, 'sess-native-xyz-123');
    assert.equal(nativeResume.lead.cliSessionId, 'sess-native-xyz-123');
    assert.equal(nativeResume.lead.pendingHandoffContext, null);
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('resuming an archived chat whose workspace was deleted falls back cleanly to default workspace', async () => {
  const stateDir = makeTempDir('teharness-resume-c-');
  const wsDir = makeTempDir('teharness-resume-delws-');
  let instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    let { url } = await instance.listen();
    const ws = (await (await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ephemeral WS', path: wsDir, computerId: 'local', allowedWorkerComputers: ['local'] }),
    })).json()).workspace;
    const spawned = (await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Temp WS Chat', provider: 'antigravity', workspaceId: ws.id, workspace: wsDir, computerId: 'local' }),
    })).json()).lead;
    await fetch(`${url}/api/leads/${spawned.id}`, { method: 'DELETE' });

    // Remove the custom workspace from persisted state and restart before resuming.
    await instance.close();
    const stateFile = path.join(stateDir, 'harness-state.json');
    const diskState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    diskState.workspaces = diskState.workspaces.filter((w) => w.id !== ws.id);
    fs.writeFileSync(stateFile, JSON.stringify(diskState, null, 2));

    instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
    ({ url } = await instance.listen());

    const res = await fetch(`${url}/api/archived-leads/${spawned.id}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.resumed, true);
    assert.notEqual(data.lead.workspaceId, ws.id);
    assert.match(data.lead.messages.at(-1).text, /adjusted: workspace/);
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('TUI --modal resume renders archived title, model, workspace and computer cleanly in dark and light themes', async () => {
  const stateDir = makeTempDir('teharness-resume-tui-');
  const wsDir = makeTempDir('teharness-resume-tuiws-');
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();
    const ws = (await (await fetch(`${url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Prod Infra', path: wsDir, computerId: 'local', allowedWorkerComputers: ['local'] }),
    })).json()).workspace;
    const lead = (await (await fetch(`${url}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Database Migration Plan',
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'max',
        workspaceId: ws.id,
        workspace: wsDir,
        computerId: 'local',
      }),
    })).json()).lead;
    await fetch(`${url}/api/leads/${lead.id}`, { method: 'DELETE' });

    for (const theme of ['dark', 'light']) {
      const { stdout } = await execFileAsync(process.execPath, [
        TUI_SCRIPT, '--url', url, '--modal', 'resume', '--snapshot-ansi', '144x40', '--theme', theme,
      ], { cwd: ROOT_DIR, timeout: 15000 });
      const plain = stdout.replace(ANSI_RE, '');
      assert.match(plain, /RESUME OLD CHAT/, `${theme} theme must render modal header`);
      assert.match(plain, /Database Migration Plan/, `${theme} theme must render chat title`);
      assert.match(plain, /Opus 5\.5|CLD/, `${theme} theme must render model/provider`);
      assert.match(plain, /Prod Infra/, `${theme} theme must render workspace name`);
      assert.match(plain, /This computer/, `${theme} theme must render computer name`);
      const rows = plain.replace(/\n$/, '').split('\n');
      assert.equal(rows.length, 40, `${theme} snapshot should have exact 40 rows`);
      assert.ok(rows.every((r) => r.length <= 144), `${theme} snapshot rows must not overflow 144 cols`);
    }
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});
