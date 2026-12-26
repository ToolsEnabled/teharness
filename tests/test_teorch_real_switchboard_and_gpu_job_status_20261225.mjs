import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { createTeOrchSwitchboardHost } from '../server/lib/te-orch/switchboard-host.mjs';
import { formatGpuJobStatus } from '../server/lib/model-instances.mjs';
import { applyReadingToManaged, buildHpccSlots, parseHpccExternalGpuJobs } from '../server/lib/managed-instances.mjs';

const SWITCHBOARD_COPY = process.env.TEHARNESS_SWITCHBOARD_PRODUCT_DIR
  || '/home/j/Work/teharness-real-switchboard-20261225/switchboard-copy';

test('1. switchboard-host fails open cleanly when no private Switchboard copy is present', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teorch-sb-failopen-'));
  try {
    const host = createTeOrchSwitchboardHost({
      stateDir: tmp,
      productDir: path.join(tmp, 'does-not-exist'),
      env: {},
    });
    assert.equal(host.enabled, false);
    const res = await host.runTurn({ lead: { id: 'lead-1' }, prompt: 'hi', workspace: tmp });
    assert.equal(res.skipped, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. switchboard-host invokes real unmodified Switchboard pool.mjs/gx.mjs/turn-adapter.mjs and auto-spawns multiple leads on local GPU', { skip: !fs.existsSync(path.join(SWITCHBOARD_COPY, 'src/turn-adapter.mjs')) }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teorch-sb-live-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    const host = createTeOrchSwitchboardHost({
      stateDir: tmp,
      productDir: SWITCHBOARD_COPY,
      askWake: false,
      startupResume: false,
    });
    assert.equal(host.enabled, true);
    const calls = [];
    const acks = [];
    const poolSnapshots = [];
    const out = await host.runTurn({
      lead: { id: 'lead-hpcc-test', workspace: ws },
      prompt: '1. Check HPCC GPU 2 status?\n2. Verify Lean theorem 183?\n3. Summarize Instance Manager slots?',
      mode: 'read',
      workspace: ws,
      readAvailableModels: async () => ([
        { provider: 'local', model: 'muse-glimmer-1.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      ]),
      executePoolLead: async ({ poolLead, prompt, sessionKey }) => {
        calls.push({ lead: poolLead.name, cli: poolLead.cli, model: poolLead.model, effort: poolLead.effort, sessionKey });
        await new Promise((r) => setTimeout(r, 90));
        return {
          ok: true,
          status: 'ok',
          reply: `Verified from ${poolLead.name} (${poolLead.cli}/${poolLead.model}): ${String(prompt).slice(0, 48)}`,
          sessionId: sessionKey,
        };
      },
      onAck: (t) => acks.push(t),
      onPoolUpdate: (s) => poolSnapshots.push(s),
    });

    assert.equal(out.ok, true, `Switchboard turn must succeed: ${JSON.stringify(out)}`);
    assert.ok(acks.length >= 1 && /Got it\./i.test(acks[0]), 'Real chat.mjs ACK_TEXT must fire immediately');
    const distinctLeads = [...new Set(calls.map((c) => c.lead))];
    assert.ok(calls.length >= 3, `Expected >=3 lead calls, got ${calls.length}`);
    assert.ok(distinctLeads.length >= 2, `Expected real g(x) multi-lead auto-spawn (>=2 leads), got ${JSON.stringify(distinctLeads)}`);
    assert.ok(calls.every((c) => c.cli === 'local' && c.model === 'muse-glimmer-1.5'), 'Strictly local/muse-glimmer-1.5, zero frontier');
    assert.ok(out.poolSnapshot && out.poolSnapshot.activeCount >= 2, `Expected real pool.json snapshot with >=2 active leads: ${JSON.stringify(out.poolSnapshot)}`);
    assert.ok(fs.existsSync(path.join(tmp, 'te-orch-pools', 'lead-hpcc-test', 'switchboard-state', 'lead-hpcc-test', 'pool.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'te-orch-pools', 'lead-hpcc-test', 'switchboard-state', 'lead-hpcc-test', 'intake.jsonl')));
    assert.ok(fs.existsSync(path.join(tmp, 'te-orch-pools', 'lead-hpcc-test', 'switchboard-state', 'lead-hpcc-test', 'magic-box.json')));
    const kbCfg = path.join(tmp, 'te-orch-pools', 'lead-hpcc-test', 'knowledge', 'config.json');
    assert.ok(fs.existsSync(kbCfg), 'pool knowledge/config.json must be seeded so Switchboard ACT turns never fail with ENOENT');
    const kbParsed = JSON.parse(fs.readFileSync(kbCfg, 'utf8'));
    assert.ok(typeof kbParsed.repo === 'string' && kbParsed.repo.length > 0, 'pool knowledge/config.json must contain valid repo path');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. GPU jobStatus & buildHpccSlots report real pool lead count on HPCC 1 and external SLURM job on HPCC 2', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teorch-hpcc-js-'));
  try {
    const cfgPath = path.join(tmp, 'hpcc.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      ssh_alias: 'hpcc-direct',
      gpu_label: 'RTX 6000 Ada (HPCC)',
      max_gpus: 2,
      default_model: 'muse-glimmer-1.5',
      models: { 'muse-glimmer-1.5': { model_id: 'muse-glimmer-1.5', slots: 48, ctx: 110000 } },
    }), { mode: 0o600 });
    const ext = parseHpccExternalGpuJobs({
      user_jobs: [
        { job_id: '33629822', name: 'fmp-teharness-fv6', state: 'RUNNING', elapsed: '1:05:00', gres: 'gres/gpu:ada6000:1' },
        { job_id: '33629805', name: 'mtoq-p9-rescore', state: 'RUNNING', elapsed: '1:16:43', node_or_reason: 'gpu09', gres: 'gres/gpu:ada6000:1' },
        { job_id: '33631000', name: 'cpu-only-lean', state: 'RUNNING', elapsed: '0:02:00', gres: 'N/A' },
      ],
    }, new Set(['tegpu-000000000000000033629822']));
    assert.equal(ext.length, 1);
    assert.equal(ext[0].job_id, '33629805');

    const managed = applyReadingToManaged({
      id: 'tegpu-000000000000000033629822',
      vendor: 'hpcc',
      ready: true,
      status: 'running',
      teOrch: true,
      nSlots: 48,
      instanceSlots: 1,
      holderCount: 1,
      boundCount: 1,
      boundLeads: [{ id: 'lead-b601f3', name: 'HPCC-Ada6000-Cerny-TEOrch', status: 'working', teOrchPool: { activeCount: 3, busyCount: 2 } }],
    }, { answers: true, busy: 4, slots: 4, waiting: 0, cached: 12 });
    assert.equal(managed.nSlots, 48, 'applyReadingToManaged must preserve 48 configured slots');
    assert.match(managed.jobStatus, /3 leads/);
    assert.match(managed.jobStatus, /4\/48 active/);

    const slots = buildHpccSlots([managed], [], {
      env: { TEGPU_HPCC_CONFIG: cfgPath },
      slurmJobs: [
        { job_id: '33629822', name: 'fmp-teharness-fv6', state: 'RUNNING', elapsed: '1:05:00', gres: 'gres/gpu:ada6000:1' },
        { job_id: '33629805', name: 'mtoq-p9-rescore', state: 'RUNNING', elapsed: '1:16:43', node_or_reason: 'gpu09', gres: 'gres/gpu:ada6000:1' },
      ],
    });
    assert.equal(slots.length, 2);
    assert.equal(slots[0].full, true);
    assert.equal(slots[1].external, true);
    assert.equal(slots[1].slurmJobId, '33629805');
    assert.equal(slots[1].jobStatus, 'mtoq-p9-rescore · running (1h16m)');
    assert.equal(formatGpuJobStatus({ active: true, healthy: true, busySlots: 0 }).jobStatus, 'Idle');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. Fleet model-api-transport retries transient HTTP 500 on loopback GPU and succeeds cleanly', async () => {
  const require = createRequire(import.meta.url);
  const { createModelApiTransport } = require('../server/vendor/fleet/runtime/src/lib/agent-engine/model-api-transport.js');
  let hits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits += 1;
      if (hits === 1) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'transient_gpu_500' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'recovered_ok' }, finish_reason: 'stop' }],
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const transport = createModelApiTransport({
    endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
    model: 'muse-glimmer-1.5',
    timeoutMs: 10_000,
    promptAuth: false,
  });
  try {
    const packets = [];
    const out = await transport.chat(
      { messages: [{ role: 'user', content: 'ping' }] },
      { onPacket: (pkt) => packets.push(pkt) },
    );
    assert.equal(out.status, 200, `Expected HTTP 200 after loopback retry, got ${JSON.stringify(out)}`);
    assert.equal(packets.length, 1, `Expected 1 decoded packet, got ${JSON.stringify(packets)}`);
    assert.equal(packets[0]?.message?.content, 'recovered_ok', `Expected packet message.content 'recovered_ok', got ${JSON.stringify(packets[0])}`);
    assert.equal(hits, 2, 'Expected exactly 1 retry after initial HTTP 500');
  } finally {
    transport.close();
    server.close();
  }
});
