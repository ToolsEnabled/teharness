#!/usr/bin/env node
// test_state_stream.mjs — the hub's `patch` pushes rebuild exactly the state a full push carries.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { diffState } from '../server/lib/state-diff.mjs';
import { applyStateDiff, createSnapshotOrder, createStateStreamReader } from '../web/state-stream.js';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { waitFor } from '../scripts/lib/feature-lock-preview.mjs';

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

function mutate(v, r, depth = 0) {
  const pick = r();
  if (Array.isArray(v)) {
    const out = v.slice();
    if (pick < 0.25 && out.length) out.splice(Math.floor(r() * out.length), 1);
    else if (pick < 0.5) out.push(out.length && out[0] && typeof out[0] === 'object' && 'id' in out[0] ? { id: `n${Math.floor(r() * 1e6)}`, text: 'new' } : Math.floor(r() * 9));
    else if (pick < 0.6 && out.length > 1) out.reverse();
    else if (out.length) { const i = Math.floor(r() * out.length); out[i] = mutate(out[i], r, depth + 1); }
    return out;
  }
  if (v && typeof v === 'object') {
    const out = { ...v };
    const keys = Object.keys(out);
    if (pick < 0.15 && keys.length) delete out[keys[Math.floor(r() * keys.length)]];
    else if (pick < 0.3) out[`k${Math.floor(r() * 50)}`] = depth < 3 ? { id: 'x', list: [1, 2] } : 'v';
    else if (keys.length) { const k = keys[Math.floor(r() * keys.length)]; out[k] = mutate(out[k], r, depth + 1); }
    return out;
  }
  if (typeof v === 'string') return pick < 0.5 ? `${v} more` : v.slice(0, -1);
  if (typeof v === 'number') return v + 1;
  if (typeof v === 'boolean') return !v;
  return pick < 0.5 ? null : 'was null';
}

test('diff then apply rebuilds the new value (2,000 random changes)', () => {
  const r = rng(7);
  let a = {
    leads: [
      { id: 'l1', name: 'Main', messages: [{ id: 'm1', role: 'user', text: 'hi' }, { id: 'm2', role: 'assistant', text: 'he' }], workers: [] },
      { id: 'l2', name: 'Review', messages: [], tags: ['a', 'b'] },
    ],
    telogins: { accounts: [{ id: 'a1', enabled: true }, { id: 'a2', enabled: false }], order: ['a1', 'a2'] },
    board: [1, 2, 3], execMode: 'preview', count: 0, nothing: null,
  };
  for (let i = 0; i < 2000; i += 1) {
    const b = mutate(a, r);
    const d = diffState(a, b);
    if (canon(a) === canon(b)) assert.equal(d, undefined, 'equal values give no diff');
    const rebuilt = applyStateDiff(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(d ?? null)) ?? undefined);
    assert.equal(canon(rebuilt), canon(b), `round ${i}`);
    a = b;
  }
});

test('a patch for another base asks to resync; split frames are read whole', () => {
  const states = [];
  let resyncs = 0;
  const reader = createStateStreamReader({ onState: (s) => states.push(s), onResync: () => { resyncs += 1; } });
  const full = 'event: state\ndata: {"a":1,"list":[1],"stateSeq":4}\n\n';
  reader.push(full.slice(0, 9));
  reader.push(full.slice(9));
  reader.push(`event: patch\ndata: ${JSON.stringify({ base: 4, seq: 5, serverTime: 't', d: { $o: { a: { $v: 2 } } } })}\n\n`);
  assert.deepEqual(states.at(-1), { a: 2, list: [1], stateSeq: 5, serverTime: 't' });
  reader.push(`event: patch\ndata: ${JSON.stringify({ base: 9, seq: 10, d: { $o: { a: { $v: 3 } } } })}\n\n`);
  assert.equal(resyncs, 1);
  assert.equal(states.length, 2);
  reader.push(': ping\n\n');
  assert.equal(states.length, 2);
});

function openStream(url, onState) {
  const reader = createStateStreamReader({ onState, onResync: () => {} });
  const frames = { state: 0, patch: 0, bytes: 0 };
  const req = http.get(url, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => {
      frames.bytes += c.length;
      frames.state += (c.match(/^event: state$/gm) || []).length;
      frames.patch += (c.match(/^event: patch$/gm) || []).length;
      reader.push(c);
    });
  });
  return { frames, close: () => req.destroy() };
}

test('HTTP and streamed snapshots keep capture order through a real hub restart', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-snapshot-order-'));
  const accept = createSnapshotOrder();
  const first = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  const { url } = await first.listen();
  let earlyHttp, earlyFrame, lateHttp, connection;
  try {
    earlyHttp = await (await fetch(url + '/api/state')).json();
    earlyFrame = await new Promise((resolve) => { connection = openStream(url + '/api/events?patch=1', resolve); });
    lateHttp = await (await fetch(url + '/api/state')).json();
    assert.equal(earlyFrame.snapshotVersion.instance, lateHttp.snapshotVersion.instance);
    assert.ok(earlyHttp.snapshotVersion.sequence < earlyFrame.snapshotVersion.sequence);
    assert.ok(earlyFrame.snapshotVersion.sequence < lateHttp.snapshotVersion.sequence);
    assert.equal(accept(lateHttp.snapshotVersion), true);
    assert.equal(accept(earlyFrame.snapshotVersion), false, 'stream frame delayed behind HTTP');
    assert.equal(accept(earlyHttp.snapshotVersion), false, 'older HTTP response');
  } finally {
    connection?.close();
    await first.close();
  }
  const next = createHarnessServer({ port: Number(new URL(url).port), stateDir, execMode: 'preview' });
  try {
    await next.listen();
    const restarted = await (await fetch(url + '/api/state')).json();
    assert.notEqual(restarted.snapshotVersion.instance, lateHttp.snapshotVersion.instance);
    assert.equal(accept(restarted.snapshotVersion), true, 'new hub can restart its sequence');
    assert.equal(accept(lateHttp.snapshotVersion), false, 'delayed old hub response after restart');
    assert.equal(accept(restarted.snapshotVersion), false, 'duplicate snapshot');
  } finally {
    await next.close();
  }
});

test('a window on patches ends with the same state as a window on full pushes', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-stream-'));
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  const { url } = await instance.listen();
  let plain = null;
  let patched = null;
  const strip = (s) => { const { serverTime, stateSeq, ...rest } = s; return rest; };
  const a = openStream(`${url}/api/events`, (s) => { plain = s; });
  const b = openStream(`${url}/api/events?patch=1`, (s) => { patched = s; });
  try {
    await waitFor(() => plain && patched, 'both initial SSE frames', 30000);
    const st = await (await fetch(`${url}/api/state`)).json();
    const turns = [];
    for (const [i, lead] of st.leads.entries()) {
      await fetch(`${url}/api/leads/${lead.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `Renamed ${i}` }) });
      const response = await fetch(`${url}/api/leads/${lead.id}/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `Check ${i}`, mode: 'READ' }) });
      assert.equal(response.status, 200);
      const { leadId, assistantMsg } = await response.json();
      turns.push({ leadId, messageId: assistantMsg.id });
    }
    // The hub may be computing a reply during a quiet interval on the socket.
    // Compare the same frame after every accepted turn actually completes.
    await waitFor(() => plain.stateSeq === patched.stateSeq && turns.every(({ leadId, messageId }) =>
      plain.leads.find(lead => lead.id === leadId)?.messages.some(message => message.id === messageId && message.streaming === false)
    ), 'both SSE clients to receive all completed turns at the same sequence', 30000);
    assert.ok(b.frames.patch > 0, 'the patch window received patches');
    assert.equal(a.frames.patch, 0, 'a window that did not ask for patches never gets one');
    assert.ok(b.frames.bytes < a.frames.bytes, `patches are smaller (${b.frames.bytes} < ${a.frames.bytes})`);
    assert.equal(canon(strip(patched)), canon(strip(plain)));
    const live = await (await fetch(`${url}/api/state`)).json();
    assert.equal(live.leads[0].name, 'Renamed 0');
    assert.equal(canon(strip(patched).leads), canon(live.leads));
  } finally {
    a.close();
    b.close();
    await instance.close?.();
  }
});

test('state reads finish during a Git scan, shared workspaces refresh once, and Git operations get fresh diffs', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-git-stream-'));
  const stateDir = path.join(temp, 'state');
  const workspace = path.join(temp, 'workspace');
  fs.mkdirSync(workspace);
  // Seed two leads on the same existing directory with the normal store format.
  const seed = createHarnessServer({ stateDir, port: 0, execMode: 'preview' });
  await seed.listen();
  await seed.close();
  const saved = JSON.parse(fs.readFileSync(seed.stateFile, 'utf8'));
  saved.leads = saved.leads.slice(0, 2);
  for (const lead of saved.leads) {
    Object.assign(lead, { workspace, workspaceId: null, computerId: 'local', diffs: [] });
  }
  saved.workspaces = [];
  fs.writeFileSync(seed.stateFile, JSON.stringify(saved));

  let calls = 0;
  let release;
  let signalStarted;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const instance = createHarnessServer({
    stateDir, port: 0, execMode: 'preview',
    getGitDiffs: async (dir) => {
      const revision = ++calls;
      signalStarted(dir);
      if (revision === 1) await gate;
      return { isGitRepo: true, branch: 'main', diffs: [{ file: `note-${revision}.md` }], excludedCredentials: [] };
    },
  });
  const { url } = await instance.listen();
  let stream;
  t.after(async () => {
    release();
    stream?.close();
    await instance.close();
  });
  const until = async (pending, description) => {
    let timer;
    try {
      return await Promise.race([pending, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(description)), 3500);
      })]);
    } finally {
      clearTimeout(timer);
    }
  };
  let receivedFresh;
  const fresh = new Promise((resolve) => { receivedFresh = resolve; });
  stream = openStream(`${url}/api/events?patch=1`, (snap) => {
    if (snap.leads.every((l) => l.diffs[0]?.file === 'note-1.md')) receivedFresh(snap);
  });
  const getState = async () => (await fetch(`${url}/api/state`)).json();
  const burst = Promise.all(Array.from({ length: 3 }, getState));
  const scannedDirectory = await until(started, 'the background Git scan never started');
  assert.equal(scannedDirectory, fs.realpathSync.native(workspace));
  const snapshots = await until(burst, 'state reads waited for the held Git scan');
  assert.ok(snapshots.every((snap) => snap.leads.every((l) => l.diffs.length === 0)));
  assert.equal(calls, 1, 'concurrent readers and leads share a single physical scan');
  release();
  await until(fresh, 'stream did not publish completed Git data without another request');
  const latest = await getState();
  assert.ok(latest.leads.every((l) => l.diffs[0].file === 'note-1.md'));
  assert.equal(calls, 1);
  const response = await fetch(`${url}/api/leads/${latest.leads[0].id}/pr`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).stagedFiles, ['note-2.md'], 'PR staging bypasses the warm cache');
});
