#!/usr/bin/env node
/**
 * test_lead_fork.mjs — End-to-end verification tests for POST /api/leads/:id/fork:
 *   (a) Full fork clones history with fresh message IDs, appends handoff divider,
 *       records fork lineage, and leaves parent messages & session untouched.
 *   (b) Sending a turn in the forked lead does NOT mutate the parent lead.
 *   (c) pinToSide: true pins the fork into single sideLeadIds: [fork.id] without
 *       changing activeLeadId (respecting Owner's ONE Side Chat rule).
 *   (d) Cross-vendor fork (antigravity -> codex gpt-6.2-sol) resolves model/effort/speedTier
 *       cleanly, validates invalid efforts, and populates pendingHandoffContext.
 *   (e) upToMessageId slices cloned history inclusively at that exact turn + 404 on missing lead.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHarnessServer } from '../server/teharness-server.mjs';

function makeTempDir(prefix = 'teharness-fork-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitForLeadReady(baseUrl, leadId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await (await fetch(`${baseUrl}/api/state`)).json();
    const lead = snap.leads.find((l) => l.id === leadId);
    if (lead && lead.status === 'ready') return { snap, lead };
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Timed out waiting for lead ${leadId} to become ready`);
}

test('POST /api/leads/:id/fork clones history cleanly, appends divider, auto-numbers duplicate names, and leaves parent untouched', async () => {
  const stateDir = makeTempDir('teharness-fork-a-');
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();

    // Send a turn on lead-api so it has both user and assistant messages
    await fetch(`${url}/api/leads/lead-api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Inspect API contract validation path' }),
    });
    const { lead: parentBefore } = await waitForLeadReady(url, 'lead-api');
    const parentMsgCountBefore = parentBefore.messages.length;
    const parentMsgIdsBefore = parentBefore.messages.map((m) => m.id);

    const res = await fetch(`${url}/api/leads/lead-api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.forkedFrom, 'lead-api');

    const fork = data.lead;
    assert.notEqual(fork.id, 'lead-api');
    assert.equal(fork.name, `${parentBefore.name} (fork)`);
    assert.equal(fork.forkedFromLeadId, 'lead-api');
    assert.equal(fork.forkedFromLeadName, parentBefore.name);
    assert.ok(typeof fork.forkedAt === 'string' && fork.forkedAt.length > 0);
    assert.equal(fork.sessionId, null);
    assert.equal(fork.cliSessionId, null);
    assert.equal(fork.providerSessionId, null);
    assert.equal(fork.threadId, null);
    assert.equal(fork.status, 'ready');
    assert.deepEqual(fork.workers, []);
    assert.equal(fork.activeRun, null);
    assert.equal(fork.unread, 0);
    assert.equal(data.state.activeLeadId, fork.id);

    // Cloned messages + 1 fork divider message
    assert.equal(fork.messages.length, parentMsgCountBefore + 1);
    for (let i = 0; i < parentMsgCountBefore; i += 1) {
      assert.notEqual(fork.messages[i].id, parentMsgIdsBefore[i], 'cloned messages must get fresh IDs');
      assert.equal(fork.messages[i].role, parentBefore.messages[i].role);
      assert.equal(fork.messages[i].text, parentBefore.messages[i].text);
    }
    const divider = fork.messages[fork.messages.length - 1];
    assert.equal(divider.role, 'system');
    assert.equal(divider.kind, 'handoff');
    assert.match(divider.text, /Forked from/);
    assert.match(divider.text, /independent branch/);
    assert.ok(typeof fork.pendingHandoffContext === 'string' && fork.pendingHandoffContext.includes('Inspect API contract validation path'));

    // Second default fork auto-numbers to "(fork 2)"
    const res2 = await fetch(`${url}/api/leads/lead-api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res2.status, 201);
    const data2 = await res2.json();
    assert.equal(data2.lead.name, `${parentBefore.name} (fork 2)`);

    // Parent messages & IDs completely untouched
    const parentAfter = data2.state.leads.find((l) => l.id === 'lead-api');
    assert.equal(parentAfter.messages.length, parentMsgCountBefore);
    assert.deepEqual(parentAfter.messages.map((m) => m.id), parentMsgIdsBefore);
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Sending a turn in a forked lead consumes its handoff context without mutating the parent lead', async () => {
  const stateDir = makeTempDir('teharness-fork-b-');
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();
    const beforeState = await (await fetch(`${url}/api/state`)).json();
    const parentBefore = beforeState.leads.find((l) => l.id === 'lead-api');
    const parentCount = parentBefore.messages.length;

    const forkRes = await fetch(`${url}/api/leads/lead-api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Isolated Experiment' }),
    });
    assert.equal(forkRes.status, 201);
    const { lead: fork } = await forkRes.json();

    const msgRes = await fetch(`${url}/api/leads/${fork.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Try alternative caching strategy in fork only' }),
    });
    assert.equal(msgRes.status, 200);
    const msgJson = await msgRes.json();
    assert.equal(msgJson.handoffInjected, true);

    const { snap, lead: forkAfter } = await waitForLeadReady(url, fork.id);
    assert.equal(forkAfter.pendingHandoffContext, null);
    assert.equal(forkAfter.messages.length, parentCount + 1 + 2);
    assert.ok(forkAfter.messages.some((m) => m.text.includes('alternative caching strategy')));

    const parentAfter = snap.leads.find((l) => l.id === 'lead-api');
    assert.equal(parentAfter.messages.length, parentCount, 'parent message count must remain unchanged');
    assert.equal(parentAfter.messages.some((m) => m.text.includes('alternative caching strategy')), false);
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Fork with pinToSide: true opens fork in the single Side Chat slot without changing activeLeadId', async () => {
  const stateDir = makeTempDir('teharness-fork-c-');
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();
    const initial = await (await fetch(`${url}/api/state`)).json();
    assert.equal(initial.activeLeadId, 'lead-api');

    const res = await fetch(`${url}/api/leads/lead-api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Side Comparison Fork', pinToSide: true }),
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.state.activeLeadId, 'lead-api', 'activeLeadId must stay unchanged when pinToSide: true');
    assert.deepEqual(data.state.sideLeadIds, [data.lead.id], 'ONE Side Chat rule: sideLeadIds holds only the forked lead');
    assert.equal(data.state.sideChatsExplicit, true);
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Cross-vendor fork (antigravity -> codex gpt-6.2-sol) resolves model/effort/speedTier and populates handoff context', async () => {
  const stateDir = makeTempDir('teharness-fork-d-');
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();

    // Invalid effort for codex gpt-6.2-sol ('minimal') must fail closed with 400 invalid_effort
    const badRes = await fetch(`${url}/api/leads/lead-api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'minimal' }),
    });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).error, 'invalid_effort');

    // Valid cross-vendor fork
    const okRes = await fetch(`${url}/api/leads/lead-api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Codex Deep Pass',
        provider: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'max',
        parallelism: 'extra',
        speedTier: 'fast',
      }),
    });
    assert.equal(okRes.status, 201);
    const data = await okRes.json();
    const fork = data.lead;
    assert.equal(fork.provider, 'codex');
    assert.equal(fork.model, 'gpt-6.2-sol');
    assert.equal(fork.modelShort, 'GPT-6.2 Sol');
    assert.equal(fork.effort, 'max');
    assert.equal(fork.parallelism, 'extra', 'forks honor explicit per-lead Fleet mode overrides');
    assert.equal(fork.fleetModePinned, true);
    assert.equal(fork.speedTier, 'fast');
    assert.ok(typeof fork.pendingHandoffContext === 'string' && fork.pendingHandoffContext.length > 0);
    const divider = fork.messages[fork.messages.length - 1];
    assert.equal(divider.kind, 'handoff');
    assert.match(divider.text, /Codex/);
    assert.match(divider.text, /GPT-6\.2 Sol/);

    // Fork without explicit parallelism inherits parent/hub default Fleet policy
    const inheritRes = await fetch(`${url}/api/leads/lead-api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Codex Inherit Pass', provider: 'codex' }),
    });
    assert.equal(inheritRes.status, 201);
    const inheritData = await inheritRes.json();
    assert.equal(inheritData.lead.parallelism, 'normal', 'forks inherit parent/hub Fleet policy when parallelism is omitted');
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Fork supports upToMessageId inclusive slicing and returns 404 for unknown source lead', async () => {
  const stateDir = makeTempDir('teharness-fork-e-');
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await instance.listen();

    // 404 on missing lead
    const r404 = await fetch(`${url}/api/leads/nonexistent-lead/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(r404.status, 404);
    assert.equal((await r404.json()).error, 'lead_not_found');

    // Add two distinct turns on lead-api
    await fetch(`${url}/api/leads/lead-api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Turn ONE checkpoint marker' }),
    });
    const { lead: afterTurn1 } = await waitForLeadReady(url, 'lead-api');
    const turn1AssistantId = afterTurn1.messages[afterTurn1.messages.length - 1].id;
    const countAtTurn1 = afterTurn1.messages.length;

    await fetch(`${url}/api/leads/lead-api/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Turn TWO later divergence marker' }),
    });
    const { lead: afterTurn2 } = await waitForLeadReady(url, 'lead-api');
    assert.equal(afterTurn2.messages.length, countAtTurn1 + 2);

    // Fork inclusively up to turn1AssistantId
    const sliceRes = await fetch(`${url}/api/leads/lead-api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Sliced At Turn 1', upToMessageId: turn1AssistantId }),
    });
    assert.equal(sliceRes.status, 201);
    const sliceData = await sliceRes.json();
    const fork = sliceData.lead;

    // Cloned messages = countAtTurn1 + 1 divider; must include Turn ONE and exclude Turn TWO
    assert.equal(fork.messages.length, countAtTurn1 + 1);
    assert.ok(fork.messages.some((m) => m.text.includes('Turn ONE checkpoint marker')));
    assert.equal(fork.messages.some((m) => m.text.includes('Turn TWO later divergence marker')), false);
    assert.ok(fork.pendingHandoffContext.includes('Turn ONE checkpoint marker'));
    assert.equal(fork.pendingHandoffContext.includes('Turn TWO later divergence marker'), false);
  } finally {
    await instance.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
