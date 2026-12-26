// 2026-12-20: overnight, every Claude/Antigravity lead on the hub computer stopped after a hub restart and stayed
// stopped for hours with "Waiting for CPU usage on This computer to reach 60% or lower (currently 99%)", while
// HTTP (Qwen) leads, which never pass the CPU gate, kept working. A turn interrupted by a restart already held a
// launch slot, so its continuation skips the CPU/load gate; any lead turn held on CPU/load past the Doctor stall
// threshold is admitted anyway; memory and slot limits always apply; the Doctor reports such holds as BLOCKED_TURN.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createResourceGuard } from '../server/lib/resource-admission.mjs';
import { healthyResources } from './fixture-resources.mjs';

const GiB = 1024 ** 3;

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function until(probe, { timeoutMs = 15000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const v = await probe(); if (v) return v; } catch {}
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function apiJson(url, endpoint, body = undefined, expectedStatus = 200) {
  const res = await fetch(url + endpoint, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (expectedStatus !== null) assert.equal(res.status, expectedStatus, `${endpoint} -> ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
  return { status: res.status, data };
}

function fakeClaude(turns, { finish }) {
  return (command, args) => {
    assert.equal(command, 'claude');
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => {
      if (proc.exitCode !== null) return true;
      proc.exitCode = 0;
      queueMicrotask(() => proc.emit('close', 0, null));
      return true;
    };
    proc.stdin.on('data', (data) => {
      const text = JSON.parse(String(data)).message.content[0].text;
      const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
      turns.push({ text, resumed });
      const frames = [
        { type: 'system', subtype: 'init', session_id: resumed || `sess-${turns.length}` },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } },
        ...(finish ? [{ type: 'result', is_error: false, result: 'done' }] : []),
      ];
      for (const f of frames) proc.stdout.write(JSON.stringify(f) + '\n');
      if (finish) {
        proc.exitCode = 0;
        queueMicrotask(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
      }
    });
    return proc;
  };
}

function hubOptions(stateDir, readResources, spawnImpl) {
  return {
    stateDir, port: 0, execMode: 'live-cli', enableFleetHub: false, readResources,
    localLlmUrl: 'http://127.0.0.1:1', detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl, resourceCheckIntervalMs: 60, workerVerifyIntervalMs: 35, workerVerifyMaxAttempts: 2,
  };
}

function leadOf(data, id) { return data.leads.find((l) => l.id === id); }
function queueCount(l) { return typeof l?.queue?.count === 'number' ? l.queue.count : (l?.queue?.length ?? 0); }

test('resource guard: skipLoad skips only the CPU and load gates; memory and slot limits still hold', () => {
  let reading = { availableBytes: 20 * GiB, totalBytes: 32 * GiB, load1m: 40, cores: 16, cpuBusyPercent: 99 };
  const guard = createResourceGuard({
    measure: () => reading, getMaxClis: () => 1, getMaxCpuPercent: () => 60, getLoadPerCore: () => 1.5,
    displayName: () => 'This computer',
  });
  assert.equal(guard.check({ computerId: 'local' }).code, 'cpu');
  reading = { ...reading, cpuBusyPercent: 10 };
  assert.equal(guard.check({ computerId: 'local' }).code, 'load');
  reading = { ...reading, cpuBusyPercent: 99 };
  const slot = guard.admit({ computerId: 'local', kind: 'lead', skipLoad: true });
  assert.equal(slot.ok, true);
  assert.equal(guard.admit({ computerId: 'local', kind: 'lead', skipLoad: true }).code, 'capacity', 'slot limit still applies');
  slot.release();
  reading = { ...reading, availableBytes: 0.5 * GiB };
  assert.equal(guard.admit({ computerId: 'local', kind: 'lead', skipLoad: true }).code, 'memory', 'memory floor still applies');
});

test('a lead turn interrupted by a hub restart resumes at once while CPU stays above the launch limit', async (t) => {
  const stateDir = makeTempDir('th-adm-restart-state-');
  const workDir = makeTempDir('th-adm-restart-work-');
  let cpu = 10;
  const read = () => ({ ...healthyResources(), cpuBusyPercent: cpu });
  const turns1 = [];
  let hub1 = createHarnessServer(hubOptions(stateDir, read, fakeClaude(turns1, { finish: false })));
  t.after(async () => { try { await hub1?.close(); } catch {} });
  const { url: url1 } = await hub1.listen();
  await apiJson(url1, '/api/settings', { maxCpuPercent: 60 });
  const { data: created } = await apiJson(url1, '/api/leads', { name: 'OvernightLead', provider: 'claude', mode: 'READ', workspace: workDir }, 201);
  const leadId = created.lead.id;
  await apiJson(url1, `/api/leads/${leadId}/message`, { text: 'Long overnight job', mode: 'READ' });
  await until(() => turns1.length === 1, { label: 'turn started before restart' });
  await hub1.close();
  hub1 = null;

  cpu = 99; // background jobs keep the machine busy for the rest of the night
  const turns2 = [];
  let hub2 = createHarnessServer(hubOptions(stateDir, read, fakeClaude(turns2, { finish: true })));
  t.after(async () => { try { await hub2?.close(); } catch {} });
  const { url: url2 } = await hub2.listen();
  await until(() => turns2.some((turn) => turn.text.includes('Long overnight job')), { timeoutMs: 8000, label: 'restart continuation launched despite 99% CPU' });
  const done = await until(async () => {
    const { data } = await apiJson(url2, '/api/state');
    const l = leadOf(data, leadId);
    return l?.status === 'ready' && queueCount(l) === 0 ? l : null;
  }, { timeoutMs: 8000, label: 'lead finished its resumed turn' });
  assert.ok(!(done.messages || []).some((m) => /Waiting for CPU usage/.test(m.statusLine || '')));

  // A brand-new prompt is still paced by the CPU limit (the gate is not removed).
  await apiJson(url2, `/api/leads/${leadId}/message`, { text: 'Fresh prompt while busy', mode: 'READ' }, 202);
  const held = await until(async () => {
    const { data } = await apiJson(url2, '/api/state');
    const l = leadOf(data, leadId);
    const items = Array.isArray(l?.queue) ? l.queue : (l?.queue?.items || []);
    return items.find((it) => /Waiting for CPU usage/.test(it.statusLine || '')) || (JSON.stringify(l?.queue || '').includes('Waiting for CPU usage') ? true : null);
  }, { timeoutMs: 5000, label: 'new prompt held on CPU' });
  assert.ok(held);
  assert.ok(!turns2.some((turn) => turn.text.includes('Fresh prompt while busy')), 'new prompt must not launch before the starvation threshold');
  await hub2.close();
  hub2 = null;
});

test('a lead turn held on CPU past the Doctor stall threshold is admitted and recorded; a memory hold is never overridden', async (t) => {
  const stateDir = makeTempDir('th-adm-starve-state-');
  const workDir = makeTempDir('th-adm-starve-work-');
  let cpu = 99;
  let mem = healthyResources();
  const read = () => ({ ...mem, cpuBusyPercent: cpu });
  const turns1 = [];
  let hub1 = createHarnessServer(hubOptions(stateDir, read, fakeClaude(turns1, { finish: true })));
  t.after(async () => { try { await hub1?.close(); } catch {} });
  const { url: url1 } = await hub1.listen();
  await apiJson(url1, '/api/settings', { maxCpuPercent: 60 });
  const { data: created } = await apiJson(url1, '/api/leads', { name: 'StarvedLead', provider: 'claude', mode: 'READ', workspace: workDir }, 201);
  const leadId = created.lead.id;
  await apiJson(url1, `/api/leads/${leadId}/message`, { text: 'Scheduled wake: keep working', mode: 'READ' }, 202);
  const stateFile = hub1.stateFile || path.join(stateDir, 'state.json');
  await until(() => {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return saved.leads.find((l) => l.id === leadId)?.queue?.[0]?.resourceHeldSince;
  }, { timeoutMs: 5000, label: 'held turn records when its CPU hold began' });
  assert.equal(turns1.length, 0);
  await hub1.close();
  hub1 = null;

  // The hold began two hours ago (past the 900 s Doctor stall threshold).
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  saved.leads.find((l) => l.id === leadId).queue[0].resourceHeldSince = new Date(Date.now() - 2 * 3600_000).toISOString();
  fs.writeFileSync(stateFile, JSON.stringify(saved, null, 2));

  // Memory hold first: never overridden, however long it lasts.
  mem = { ...healthyResources(), availableBytes: 0.5 * GiB };
  const turns2 = [];
  let hub2 = createHarnessServer(hubOptions(stateDir, read, fakeClaude(turns2, { finish: true })));
  t.after(async () => { try { await hub2?.close(); } catch {} });
  const { url: url2 } = await hub2.listen();
  // CPU at 99% plus low memory: the CPU code comes first, the starvation retry then hits the memory floor.
  await sleep(600);
  assert.ok(!turns2.some((turn) => turn.text.includes('Scheduled wake: keep working')), 'memory floor must still hold a starved turn');
  // The Doctor sees the held turn (no active run) and reports it instead of calling the hub healthy.
  const diag = await apiJson(url2, '/api/doctor/diagnose', {}, null);
  assert.match(JSON.stringify(diag.data.scan || diag.data), new RegExp(`BLOCKED_TURN:${leadId}@\\d+s_resource_gate`));

  mem = healthyResources();
  await until(() => turns2.some((turn) => turn.text.includes('Scheduled wake: keep working')), { timeoutMs: 6000, label: 'starved turn admitted at 99% CPU' });
  await until(async () => {
    const { data } = await apiJson(url2, '/api/state');
    const l = leadOf(data, leadId);
    return l?.status === 'ready' && queueCount(l) === 0;
  }, { timeoutMs: 6000, label: 'starved turn finished' });
  const events = fs.readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(events.some((e) => e.type === 'lead_resource_starvation_admitted' && e.leadId === leadId && e.code === 'cpu'), 'starvation admission is recorded');
  await hub2.close();
  hub2 = null;
});
