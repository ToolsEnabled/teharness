import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  attributeExternalSlurmJobToLead,
  buildHpccSlots,
  evictHpccJob,
  parseHpccExternalGpuJobs,
} from '../server/lib/managed-instances.mjs';

test('parseHpccExternalGpuJobs preserves reason/node, nice, work_dir, and command', () => {
  const jobs = parseHpccExternalGpuJobs({
    user_jobs: [
      {
        job_id: '42001',
        partition: 'dept_gpu',
        name: 'exp-run-a',
        state: 'RUNNING',
        elapsed: '12:00',
        time_limit: '10:00:00',
        gres: 'gres/gpu:ada6000:1',
        reason: 'gpu09',
        nice: 150,
        work_dir: '/data/proj/exp-suite-v2',
        command: '/data/proj/exp-suite-v2/run_exp.sbatch',
      },
      {
        job_id: '42002',
        partition: 'dept',
        name: 'cpu-build',
        state: 'RUNNING',
        gres: 'N/A',
      },
    ],
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].job_id, '42001');
  assert.equal(jobs[0].node_or_reason, 'gpu09');
  assert.equal(jobs[0].nice, 150);
  assert.equal(jobs[0].work_dir, '/data/proj/exp-suite-v2');
  assert.equal(jobs[0].command, '/data/proj/exp-suite-v2/run_exp.sbatch');
});

test('attributeExternalSlurmJobToLead attributes to launcher lead and ignores passive squeue observer', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-attr-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'lead-history'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'lead-history', 'lead-observer.json'),
      JSON.stringify({
        messages: [
          { role: 'assistant', text: 'squeue output:\n  42001 dept_gpu exp-run-a RUNNING 12:00 gpu09 gres/gpu:ada6000:1\n' },
        ],
      })
    );
    fs.writeFileSync(
      path.join(tmpDir, 'lead-history', 'lead-launcher.json'),
      JSON.stringify({
        messages: [
          { role: 'assistant', text: 'Submitted sbatch /data/proj/exp-suite-v2/run_exp.sbatch -> Submitted batch job 42001' },
        ],
      })
    );
    const leads = [
      { id: 'lead-observer', name: 'Observer Lead', status: 'working', workspaceId: 'ws-a', messages: [] },
      { id: 'lead-launcher', name: 'Experiment Runner', status: 'working', workspaceId: 'ws-b', messages: [] },
    ];
    const ext = {
      job_id: '42001',
      name: 'exp-run-a',
      work_dir: '/data/proj/exp-suite-v2',
      command: '/data/proj/exp-suite-v2/run_exp.sbatch',
    };
    const found = attributeExternalSlurmJobToLead(ext, leads, { stateDir: tmpDir });
    assert.ok(found, 'expected launcher lead to be attributed');
    assert.equal(found.id, 'lead-launcher');
    assert.equal(found.name, 'Experiment Runner');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function writeSampleHpccConfig(dir) {
  const cfgPath = path.join(dir, 'hpcc.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    max_gpus: 2,
    gpu_label: 'Test Ada GPU',
    gpu_vram_gb: 48,
    mem_gb: 140,
    default_model: 'model-a',
    models: { 'model-a': { model_id: 'model-a', slots: 48, ctx: 110000 } },
  }));
  if (process.platform !== 'win32') fs.chmodSync(cfgPath, 0o600);
  return cfgPath;
}

test('buildHpccSlots exposes launchedByLead for both external SLURM jobs and managed HPCC slots', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-hpcc-slots-'));
  const cfgPath = writeSampleHpccConfig(tmpDir);
  try {
    const leads = [
      {
        id: 'lead-ext-1',
        name: 'Alpha Trainer',
        status: 'working',
        workspaceId: 'ws-1',
        messages: [{ role: 'assistant', text: 'Submitted batch job 55100 from alpha-train-v3' }],
      },
    ];
    const slots = buildHpccSlots(
      [{
        id: 'tegpu-aaaaaaaaaaaaaaaaaaaaaaaa',
        vendor: 'hpcc',
        provider: 'hpcc',
        ready: true,
        status: 'running',
        model: 'model-a',
        teOrch: true,
        boundCount: 1,
        boundLeads: [{ id: 'lead-mgr-1', name: 'Managed Lead', status: 'working' }],
      }],
      [],
      {
        env: { ...process.env, TEGPU_HPCC_CONFIG: cfgPath },
        slurmJobs: [{
          job_id: '55100',
          partition: 'dept_gpu',
          name: 'alpha-train',
          state: 'RUNNING',
          elapsed: '04:10',
          time_limit: '08:00:00',
          gres: 'gres/gpu:1',
          reason: 'gpu09',
          nice: 0,
          work_dir: '/work/alpha-train-v3',
          command: '/work/alpha-train-v3/train.sbatch',
        }],
        leads,
      }
    );
    assert.equal(slots.length, 2);
    assert.equal(slots[0].launchedByLead?.id, 'lead-mgr-1');
    assert.equal(slots[0].launchedByLead?.name, 'Managed Lead');
    assert.equal(slots[1].external, true);
    assert.equal(slots[1].slurmNode, 'gpu09');
    assert.equal(slots[1].slurmNice, 0);
    assert.equal(slots[1].launchedByLead?.id, 'lead-ext-1');
    assert.equal(slots[1].launchedByLead?.name, 'Alpha Trainer');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('evictHpccJob calls instance-manager hpcc evict and rejects invalid IDs', async () => {
  await assert.rejects(() => evictHpccJob({ slurmJobId: 'not-a-job' }), /valid SLURM job ID/i);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-evict-bin-'));
  try {
    const isWin = process.platform === 'win32';
    const fakeBin = path.join(tmpDir, isWin ? 'fake-im.cmd' : 'fake-im');
    fs.writeFileSync(
      fakeBin,
      isWin
        ? '@echo off\r\necho {"ok":true,"evicted":true,"slurm_job_id":"%3","confirmed_off":true}\r\n'
        : '#!/bin/sh\necho "{\\"ok\\":true,\\"evicted\\":true,\\"slurm_job_id\\":\\"$3\\",\\"confirmed_off\\":true}"\n',
      { mode: 0o755 }
    );
    const out = await evictHpccJob(
      { slurmJobId: '778899' },
      { env: { ...process.env, TEHARNESS_MANAGED_RUNNER: fakeBin } }
    );
    assert.equal(out.ok, true);
    assert.equal(out.evicted, true);
    assert.equal(out.slurmJobId, '778899');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TEHarness TUI connectSharedPick handles open_lead and CLI forwards --refresh', () => {
  const tuiSrc = fs.readFileSync(new URL('../tui/teharness-tui.mjs', import.meta.url), 'utf8');
  assert.match(tuiSrc, /result\.action === 'open_lead' && result\.leadId/);
  assert.match(tuiSrc, /await selectLead\(target\.id\)/);
  const routesSrc = fs.readFileSync(new URL('../server/lib/instance-routes.mjs', import.meta.url), 'utf8');
  assert.match(routesSrc, /pathname === '\/api\/instances\/hpcc\/evict'/);
  const imcSrc = fs.readFileSync(new URL('../bin/instance-manager-command.mjs', import.meta.url), 'utf8');
  assert.match(imcSrc, /flags\.refresh \? '\/api\/instances\/pool\?compact=1&refresh=1'/);
});

test('buildHpccSlots ranks RUNNING GPU jobs ahead of PENDING dependencies and caps to GPU quota', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-hpcc-order-'));
  const cfgPath = writeSampleHpccConfig(tmpDir);
  try {
    const slots = buildHpccSlots([], [], {
      env: { ...process.env, TEGPU_HPCC_CONFIG: cfgPath },
      slurmJobs: [
        { job_id: '9001', partition: 'dept_gpu', name: 'queued-1', state: 'PENDING', gres: 'gres/gpu:1', reason: 'Dependency' },
        { job_id: '9002', partition: 'dept_gpu', name: 'queued-2', state: 'PENDING', gres: 'gres/gpu:1', reason: 'AssocGrpGRES' },
        { job_id: '9003', partition: 'dept_gpu', name: 'live-gpu-a', state: 'RUNNING', gres: 'gres/gpu:1', reason: 'gpu09' },
        { job_id: '9004', partition: 'dept_gpu', name: 'live-gpu-b', state: 'RUNNING', gres: 'gres/gpu:1', reason: 'gpu09' },
      ],
    });
    assert.equal(slots.filter((x) => !x.queued).length, 2);
    assert.equal(slots.filter((x) => x.queued).length, 2);
    assert.equal(slots[0].slurmJobId, '9003');
    assert.equal(slots[0].slurmState, 'RUNNING');
    assert.equal(slots[1].slurmJobId, '9004');
    assert.equal(slots[1].slurmState, 'RUNNING');
    assert.equal(slots[2].queued, true);
    assert.equal(slots[2].slurmState, 'PENDING');
    assert.equal(slots[3].queued, true);
    assert.equal(slots[3].slurmState, 'PENDING');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
