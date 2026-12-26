import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const workspace = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function fakeProcess({ autoKillClose = true } = {}) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.killed = false;
  proc.lines = [];
  let rest = '';
  proc.stdin.on('data', (chunk) => {
    rest += String(chunk);
    let i;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i);
      rest = rest.slice(i + 1);
      if (line.trim()) {
        const msg = JSON.parse(line);
        proc.lines.push(msg);
        proc.emit('line', msg);
      }
    }
  });
  proc.say = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
  proc.finishClose = () => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.emit('close', 0);
    }
  };
  proc.kill = () => {
    proc.killed = true;
    if (autoKillClose && proc.exitCode === null) {
      proc.exitCode = 0;
      proc.emit('close', 0);
    }
    return true;
  };
  return proc;
}

async function poll(check, seconds = 6) {
  const expires = performance.now() + seconds * 1000;
  while (performance.now() < expires) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail('Timed out waiting for condition');
}

async function hubWith(t, spawn, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-steer-never-queues-'));
  const hub = createHarnessServer({
    port: 0,
    stateDir: dir,
    execMode: 'live-cli',
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl: spawn,
    ...extra,
  });
  t.after(async () => {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { url } = await hub.listen();
  return { url, dir };
}

async function call(base, route, body, expected = 200, method = undefined) {
  const response = await fetch(base + route, body === undefined ? undefined : {
    method: method || 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok(
    (Array.isArray(expected) ? expected : [expected]).includes(response.status),
    `${route}: got ${response.status} ${JSON.stringify(data).slice(0, 300)}`,
  );
  return data;
}

const getLead = async (url, id) => (await call(url, '/api/state')).leads.find((lead) => lead.id === id);

test('1. AGY busy turn + /scheduler in steer mode interrupts immediately and NEVER queues', async (t) => {
  const procs = [];
  const spawnArgs = [];
  const { url } = await hubWith(t, (_cmd, args) => {
    const p = fakeProcess();
    procs.push(p);
    spawnArgs.push(args);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'AGY Sched', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;

  await call(url, `/api/leads/${id}/message`, { text: 'Initial slow task', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);
  procs[0].say({ event: 'init', conversation_id: 'agy-sched-1', init: { model: 'gemini-4-neon' } });
  await poll(async () => (await getLead(url, id))?.cliSessionId === 'agy-sched-1');

  // Sending /scheduler via /api/leads/:id/scheduler in steer mode (and default) must interrupt immediately, NEVER queue.
  const sched = await call(url, `/api/leads/${id}/scheduler`, {
    command: '/scheduler check back occasionally instead of spinning',
    mode: 'ACT',
    busyAction: 'steer',
  }, 200);
  assert.equal(sched.queued, undefined);
  assert.equal(sched.delivery, 'steered');
  assert.equal(sched.forced, true);
  assert.equal(sched.scheduler?.status, 'active');
  assert.equal(procs[0].killed, true, 'running AGY turn must be interrupted immediately');

  await poll(() => procs[1]?.lines.length);
  assert.match(JSON.stringify(procs[1].lines[0]), /check back occasionally instead of spinning/);
  assert.ok(spawnArgs[1].includes('--conversation') && spawnArgs[1].includes('agy-sched-1'));
  assert.equal((await getLead(url, id)).queue.count, 0, 'steer /scheduler must never show in queue');

  // Sending /scheduler via /api/leads/:id/message in steer mode also interrupts immediately.
  const sched2 = await call(url, `/api/leads/${id}/message`, {
    text: '/scheduler second immediate steer objective',
    mode: 'ACT',
    busyAction: 'steer',
  }, 200);
  assert.equal(sched2.delivery, 'steered');
  assert.equal(sched2.forced, true);
  assert.equal(procs[1].killed, true);
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /second immediate steer objective/);
  procs[2].say({ event: 'init', conversation_id: 'agy-sched-1', init: { model: 'gemini-4-neon' } });
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'Done\n<!-- SCHEDULER_DONE -->' } });
  await poll(async () => (await getLead(url, id))?.status === 'ready');
});

test('2. AGY busy turn + /goal and /hillclimb in steer mode interrupt immediately; explicit queue still queues', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'AGY Slash', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;

  await call(url, `/api/leads/${id}/message`, { text: 'Long running turn', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);

  // /goal in steer mode interrupts immediately.
  const goalRes = await call(url, `/api/leads/${id}/goal`, { command: '/goal Finish refactor now', mode: 'ACT', busyAction: 'steer' }, 200);
  assert.equal(goalRes.delivery, 'steered');
  assert.equal(goalRes.forced, true);
  assert.equal(procs[0].killed, true);
  await poll(() => procs[1]?.lines.length);

  // /hillclimb in steer mode interrupts immediately.
  const hcRes = await call(url, `/api/leads/${id}/hillclimb`, { command: '/hillclimb Improve throughput', mode: 'ACT', busyAction: 'steer' }, 200);
  assert.equal(hcRes.delivery, 'steered');
  assert.equal(hcRes.forced, true);
  assert.equal(procs[1].killed, true);
  await poll(() => procs[2]?.lines.length);

  // Explicit Alt+Q queue mode still queues as 202.
  const queuedSched = await call(url, `/api/leads/${id}/scheduler`, { command: '/scheduler run after', mode: 'ACT', busyAction: 'queue' }, 202);
  assert.equal(queuedSched.queued, true);
  assert.equal(procs[2].killed, false);
  procs[2].say({ event: 'result', result: { status: 'SUCCESS', response: 'OK' } });
});

test('3. Stale expectedReplyId and mid-turn model/provider switch with steer NEVER queue', async (t) => {
  const procs = [];
  const { url } = await hubWith(t, () => {
    const p = fakeProcess();
    procs.push(p);
    return p;
  });
  const id = (await call(url, '/api/leads', { name: 'AGY Mismatch', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'First AGY turn', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);

  // Stale expectedReplyId must still force-steer immediately (never 202 queued).
  const staleSteer = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    expectedReplyId: 'stale-nonexistent-reply-id',
    text: 'Urgent correction despite stale reply id',
    requestId: 'stale-steer-1',
  }, 200);
  assert.equal(staleSteer.delivery, 'steered');
  assert.equal(staleSteer.forced, true);
  assert.equal(procs[0].killed, true);
  await poll(() => procs[1]?.lines.length);
  assert.match(JSON.stringify(procs[1].lines[0]), /Urgent correction despite stale reply id/);

  // Mid-turn model switch + steer must immediately interrupt and launch on new model.
  await call(url, `/api/leads/${id}`, { model: 'gemini-4-carbon', effort: 'high' }, 200, 'PATCH');
  const switchedSteer = await call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Run this NOW on carbon',
    requestId: 'switch-steer-1',
  }, 200);
  assert.equal(switchedSteer.delivery, 'steered');
  assert.equal(switchedSteer.forced, true);
  assert.equal(procs[1].killed, true);
  await poll(() => procs[2]?.lines.length);
  assert.match(JSON.stringify(procs[2].lines[0]), /Run this NOW on carbon/);
  assert.equal((await getLead(url, id)).queue.count, 0);
});

test('4. Forced steer is never visible in lead.queue while old process closes and bypasses CPU/slot throttle', async (t) => {
  const procs = [];
  let cpuHot = false;
  const { url } = await hubWith(t, () => {
    const p = fakeProcess({ autoKillClose: procs.length > 0 });
    procs.push(p);
    return p;
  }, {
    readResources: () => ({
      ...healthyResources(),
      cpuBusyPercent: cpuHot ? 99 : 5,
      load1: cpuHot ? 99 : 0.2,
    }),
  });

  const id = (await call(url, '/api/leads', { name: 'Hot Host AGY', provider: 'antigravity', mode: 'ACT', workspace }, 201)).lead.id;
  await call(url, `/api/leads/${id}/message`, { text: 'Slow turn on hot host', mode: 'ACT' });
  await poll(() => procs[0]?.lines.length);

  // Spike CPU so normal admission would defer into queue; steer must STILL run immediately and never show in queue!
  cpuHot = true;
  const steerReq = call(url, `/api/leads/${id}/message`, {
    busyAction: 'steer',
    text: 'Immediate steer under high CPU',
    requestId: 'hot-steer-1',
  }, 200);

  // While procs[0] is still tearing down, the public queue summary must NOT display the forced steer as queued!
  await poll(() => procs[0].killed);
  const duringTeardown = await getLead(url, id);
  assert.equal(duringTeardown.queue.count, 0, 'forced steer must never appear as queued in UI state');

  procs[0].finishClose();
  const receipt = await steerReq;
  assert.equal(receipt.delivery, 'steered');
  assert.equal(receipt.forced, true);

  await poll(() => procs[1]?.lines.length);
  assert.match(JSON.stringify(procs[1].lines[0]), /Immediate steer under high CPU/);
  assert.equal((await getLead(url, id)).queue.count, 0);
});

test('5. the TUI passes busyAction on /scheduler, /goal, /hillclimb, /loop, and native slash commands', () => {
  const tuiJs = fs.readFileSync(path.join(workspace, 'tui', 'teharness-tui.mjs'), 'utf8');

  assert.match(tuiJs, /const busyAction = ui\.enterBusyMode === 'queue' \? 'queue' : 'steer';\s*const res = await apiCall\(endpoint, 'POST', \{ command: raw\.trim\(\), mode: lead\.mode, effort: lead\.effort, busyAction \}\)/);
});

test('6. Retired Manage My Leads / Auto-Coordinator is completely stripped from server, TUI and activationLayer', async (t) => {
  const srvJs = fs.readFileSync(path.join(workspace, 'server', 'teharness-server.mjs'), 'utf8');
  const apiJs = fs.readFileSync(path.join(workspace, 'server', 'lib', 'api-client.mjs'), 'utf8');
  const tuiJs = fs.readFileSync(path.join(workspace, 'tui', 'teharness-tui.mjs'), 'utf8');

  for (const [name, src] of [['server', srvJs], ['api-client', apiJs], ['tui', tuiJs]]) {
    assert.doesNotMatch(src, /Manage My Leads|Manage-My-Leads|Auto-Coordinator|auto-coordinator|toggleAutoManage|pickMessageLead|MANAGE_LEADS_NOTE/i,
      `${name} must not contain retired Manage My Leads / Auto-Coordinator code`);
  }

  const { url } = await hubWith(t, () => fakeProcess());
  const st = await call(url, '/api/state');
  assert.equal(st.autoManageLeads, undefined);
  assert.equal(st.autoManageNote, undefined);
  assert.equal((st.activationLayer?.units || []).some((u) => u.id === 'act-auto-coord' || u.kind === 'coordinator'), false);

  // Attempting to POST autoManageLeads=true is ignored and never exposes or enables it.
  await call(url, '/api/settings', { autoManageLeads: true }, 200);
  const health = await call(url, '/health');
  assert.equal(health.autoManageLeads, undefined);
  const settings = await call(url, '/api/settings');
  assert.equal(settings.autoManageLeads, undefined);
});
