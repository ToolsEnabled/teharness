import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDoctorEngine } from '../server/lib/doctor-engine.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';

// The custom endpoint probe must answer healthy, or runDoctorOn skips the route.
const healthyFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

function makeMockTelogins({ customProviders = [] } = {}) {
  return {
    getPublicCustomProviders: () => customProviders,
    getPublicSnapshot: () => ({
      customProviders,
      detectedClis: {
        claude: { installed: true, healthy: true, version: '2.1.0' },
        codex: { installed: true, healthy: true, version: '0.179.0' },
        antigravity: { installed: true, healthy: true, version: '1.6.1' },
        grok: { installed: true, healthy: true, version: '1.0.116' },
      },
      accounts: [
        { provider: 'antigravity', enabled: true, health: 'healthy' },
        { provider: 'codex', enabled: true, health: 'healthy' },
      ],
    }),
  };
}

test('Doctor selects custom/local provider in full repair mode without falling back to CLI', async () => {
  const state = { leads: [], execMode: 'live-cli' };
  const calls = [];
  const customProviders = [
    { id: 'local-qwen', label: 'Local Model', protocol: 'openai', baseUrl: 'http://127.0.0.1:19100/v1', model: 'local-35b', models: ['local-35b', 'local-alt'], enabled: true },
  ];
  const engine = createDoctorEngine({
    getState: () => state,
    teloginsStore: makeMockTelogins({ customProviders }),
    store: { getHealth: () => ({ ok: true }), appendEvent: () => {} },
    fetchImpl: healthyFetch,
    apiClient: { telemetry: { localLlmReachable: true } },
    runDoctorAgent: async (req) => {
      calls.push(req);
      return { ok: true, mode: 'custom-full', text: 'Diagnosed and fixed issue cleanly.' };
    },
  });

  const snap0 = engine.getSnapshot();
  assert.equal(snap0.doctorMode, 'full');
  assert.ok(snap0.availableTargets.some((t) => t.id === 'custom:local-qwen:local-35b'));
  assert.ok(snap0.availableTargets.some((t) => t.id === 'custom:local-qwen:local-alt'));

  const snap1 = engine.updatePolicy({ targetId: 'custom:local-qwen:local-35b', autoEscalate: true });
  assert.equal(snap1.preferredProvider, 'custom');
  assert.equal(snap1.preferredCustomProviderId, 'local-qwen');
  assert.equal(snap1.preferredModel, 'local-35b');
  assert.equal(snap1.activeRoute.provider, 'custom');
  assert.equal(snap1.activeRoute.model, 'local-35b');
  assert.equal(snap1.activeRoute.ready, true);

  const wakeRes = await engine.wake({ reason: 'Verify full custom doctor', escalate: true, role: 'lead-doctor' });
  assert.equal(wakeRes.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route.provider, 'custom');
  assert.equal(calls[0].route.customProviderId, 'local-qwen');
  assert.equal(calls[0].mode, 'full');
  assert.match(calls[0].prompt, /FULL REPAIR/i);

  // Switch to read-only and verify prompt updates
  engine.updatePolicy({ doctorMode: 'read-only' });
  await engine.wake({ reason: 'Verify read-only mode', escalate: true, role: 'lead-doctor' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].mode, 'read-only');
  assert.match(calls[1].prompt, /READ-ONLY/i);
});

test('Custom doctor CRUD, fault->repair->recheck cycle, and persistence across restart', async () => {
  const state = { leads: [], execMode: 'live-cli' };
  let checkCount = 0;
  let fixed = false;
  const agentCalls = [];
  const customProviders = [
    { id: 'local-doc', label: 'Local Doc', protocol: 'openai', baseUrl: 'http://127.0.0.1:19100/v1', model: 'doc-35b', enabled: true },
  ];
  const makeEngine = () => createDoctorEngine({
    getState: () => state,
    teloginsStore: makeMockTelogins({ customProviders }),
    store: { getHealth: () => ({ ok: true }), appendEvent: () => {} },
    fetchImpl: healthyFetch,
    apiClient: { telemetry: { localLlmReachable: true } },
    runCustomCheck: async () => {
      checkCount += 1;
      return fixed ? { ok: true, exitCode: 0, output: 'all green' } : { ok: false, exitCode: 1, output: 'fault: service stopped' };
    },
    runDoctorAgent: async (req) => {
      agentCalls.push(req);
      fixed = true;
      return { ok: true, mode: 'custom-full', text: 'Restarted service and verified healthy.' };
    },
  });

  const e1 = makeEngine();
  e1.updatePolicy({ targetId: 'custom:local-doc:doc-35b', doctorMode: 'full' });

  const added = e1.addDoctor({
    name: 'Service Health',
    checkCommand: 'check-service.sh',
    intervalSec: 300,
    mode: 'full',
    targetId: 'inherit',
  });
  assert.equal(added.ok, true);
  const id = added.entry.id;
  assert.equal(added.doctor.doctors.length, 4);

  // Run detects fault -> invokes full doctor -> rechecks -> flips to healthy!
  const runRes = await e1.runDoctorById(id, { escalate: true });
  assert.equal(runRes.ok, true);
  assert.equal(checkCount, 2);
  assert.equal(agentCalls.length, 1);
  assert.equal(agentCalls[0].route.provider, 'custom');
  assert.equal(agentCalls[0].mode, 'full');
  assert.equal(runRes.entry.lastStatus, 'healthy');

  // Edit built-in role override + custom doctor
  const updBuiltIn = e1.updateDoctor('host-doctor', { enabled: false, mode: 'read-only' });
  assert.equal(updBuiltIn.ok, true);
  const hostRow = updBuiltIn.doctor.doctors.find((d) => d.id === 'host-doctor');
  assert.equal(hostRow.enabled, false);
  assert.equal(hostRow.mode, 'read-only');

  const cantDel = e1.removeDoctor('host-doctor');
  assert.equal(cantDel.ok, false);
  assert.equal(cantDel.error, 'builtin_doctor');

  // Restart persistence
  const e2 = makeEngine();
  const snap2 = e2.getSnapshot();
  assert.equal(snap2.preferredProvider, 'custom');
  assert.equal(snap2.doctors.length, 4);
  assert.equal(snap2.doctors.find((d) => d.id === id).lastStatus, 'healthy');

  // Remove custom doctor
  const rem = e2.removeDoctor(id);
  assert.equal(rem.ok, true);
  assert.equal(rem.doctor.doctors.length, 3);
});

test('HTTP API supports /api/doctor/doctors add, patch, run, and delete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-doc-api-'));
  let srv;
  try {
    srv = createHarnessServer({
      port: 0,
      host: '127.0.0.1',
      stateDir: dir,
      execMode: 'preview',
      quiet: true,
      doctorRunCustomCheck: async () => ({ ok: true, exitCode: 0, output: 'ok' }),
      doctorRunAgent: async () => ({ ok: true, mode: 'preview', text: 'repaired' }),
    });
    const bound = await srv.listen();
    const base = bound.url;
    const tok = bound.operatorToken || srv.operatorToken || '';
    const hdrs = { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) };

    const addR = await fetch(`${base}/api/doctor/doctors`, {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ name: 'Trading Watch', checkCommand: 'true', intervalSec: 120, mode: 'full' }),
    }).then((r) => r.json());
    assert.equal(addR.ok, true);
    const id = addR.entry.id;

    const patchR = await fetch(`${base}/api/doctor/doctors/${id}`, {
      method: 'PATCH', headers: hdrs,
      body: JSON.stringify({ enabled: false, mode: 'read-only' }),
    }).then((r) => r.json());
    assert.equal(patchR.ok, true);
    assert.equal(patchR.entry.enabled, false);
    assert.equal(patchR.entry.mode, 'read-only');

    const runR = await fetch(`${base}/api/doctor/doctors/${id}/run`, {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({ escalate: true }),
    }).then((r) => r.json());
    assert.equal(runR.ok, true);
    assert.equal(runR.entry.lastStatus, 'healthy');

    const delBuiltIn = await fetch(`${base}/api/doctor/doctors/lead-doctor`, { method: 'DELETE', headers: hdrs });
    assert.equal(delBuiltIn.status, 400);

    const delR = await fetch(`${base}/api/doctor/doctors/${id}`, { method: 'DELETE', headers: hdrs }).then((r) => r.json());
    assert.equal(delR.ok, true);
    assert.equal(delR.doctor.doctors.some((d) => d.id === id), false);
  } finally {
    if (srv) await srv.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TUI Autonomous Doctor card renders controls/shortcuts and leaves Connected Computers card unchanged', () => {
  const tuiSrc = fs.readFileSync(new URL('../tui/teharness-tui.mjs', import.meta.url), 'utf8');
  assert.match(tuiSrc, /\[w\] Run/);
  assert.match(tuiSrc, /\[m\] Model/);
  assert.match(tuiSrc, /\[n\] \+Add/);
  assert.match(tuiSrc, /ui\.modal === 'doctor-model'/);
  assert.match(tuiSrc, /ui\.modal === 'doctor-setup'/);
  assert.match(tuiSrc, /ui\.modal === 'doctor-remove'/);
  assert.match(tuiSrc, /\/\/ Card 2: Connected Computers & Cluster Capacity/);
});
