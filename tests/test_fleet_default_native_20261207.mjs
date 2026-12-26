import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_PARALLELISM,
  effectiveHubFleetPolicy,
  fleetPolicy,
  leadFleetPolicy,
  normalizeParallelism,
  parseFleetSelection,
} from '../server/lib/parallelism.mjs';
import { buildArchivedRecord } from '../server/lib/chat-archive.mjs';
import { buildTeOrchMetadataRequest } from '../server/lib/te-orch/client.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { loadFunctions, loadTui, readSource } from './ui-vm.mjs';

test('parallelism helpers, legacy speed migration, and <N>f promotion default to native', () => {
  assert.equal(DEFAULT_PARALLELISM, 'native');
  assert.equal(normalizeParallelism(undefined), 'native');
  assert.equal(normalizeParallelism(null), 'native');
  assert.equal(normalizeParallelism(''), 'native');
  assert.equal(normalizeParallelism('bogus', 'bogus'), 'native');

  // Legacy speed migration remains intact when parallelism is omitted.
  assert.equal(normalizeParallelism(undefined, 'normal'), 'normal');
  assert.equal(normalizeParallelism(undefined, 'fast'), 'extra');
  assert.equal(normalizeParallelism(undefined, 'ultrafast'), 'max');

  // <N>f promotes default 'native' (and 'off') to Standard ('normal') while keeping custom cap.
  assert.deepEqual(parseFleetSelection('12f'), { fleetMode: 'normal', fleetCustomLimit: 12 });
  assert.deepEqual(parseFleetSelection('12f', 'native'), { fleetMode: 'normal', fleetCustomLimit: 12 });
  assert.deepEqual(parseFleetSelection('12f', 'extra'), { fleetMode: 'extra', fleetCustomLimit: 12 });

  const freshHub = fleetPolicy({});
  assert.equal(freshHub.mode, 'native');
  assert.equal(freshHub.maxAgents, 1);

  const freshLead = leadFleetPolicy({}, {});
  assert.deepEqual(freshLead, { mode: 'native', customLimit: null, maxAgents: 1 });

  const effHub = effectiveHubFleetPolicy({ leads: [] });
  assert.equal(effHub.mode, 'native');
  assert.equal(effHub.maxAgents, 1);

  const archived = buildArchivedRecord({ id: 'lead-arch-1', name: 'Archive check', provider: 'claude', messages: [] });
  assert.equal(archived.parallelism, 'native');
});

test('fresh createHarnessServer, hub-budget-policy.json, unpinned leads, and unpinning default to native', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-fleet-def-native-'));
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
  });
  t.after(async () => {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const { url } = await srv.listen();
  const reqJson = async (pathname, method = 'GET', body) => {
    const res = await fetch(`${url}${pathname}`, {
      method,
      headers: { 'content-type': 'application/json', origin: url },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  // Fresh /api/state and /api/settings report fleetMode === 'native'.
  const st0 = await reqJson('/api/state');
  assert.equal(st0.status, 200);
  assert.equal(st0.json.fleetMode, 'native');

  const settings0 = await reqJson('/api/settings');
  assert.equal(settings0.status, 200);
  assert.equal(settings0.json.fleetMode, 'native');
  assert.equal(settings0.json.settings?.fleetMode, 'native');

  // hub-budget-policy.json starts with defaultMode === 'native', mode === 'native', maxAgents === 1.
  const budgetPolicyPath = path.join(stateDir, 'fleet.budget', 'hub-budget-policy.json');
  const budgetPolicy = JSON.parse(fs.readFileSync(budgetPolicyPath, 'utf8'));
  assert.equal(budgetPolicy.defaultMode, 'native');
  assert.equal(budgetPolicy.mode, 'native');
  assert.equal(budgetPolicy.maxAgents, 1);

  // Newly created unpinned lead inherits native Fleet mode with fleetModePinned === false.
  const created = await reqJson('/api/leads', 'POST', {
    name: 'Unpinned Native Lead',
    provider: 'claude',
    workspace: stateDir,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.lead.parallelism, 'native');
  assert.equal(created.json.lead.fleetMode, 'native');
  assert.equal(created.json.lead.fleetModePinned, false);

  // Pinning a lead to 'max' and then unpinning (PATCH { fleetModePinned: false }) restores 'native'.
  const pinned = await reqJson('/api/leads', 'POST', {
    name: 'Pinned Max Lead',
    provider: 'claude',
    workspace: stateDir,
    fleetMode: 'max',
  });
  assert.equal(pinned.status, 201, JSON.stringify(pinned.json));
  assert.equal(pinned.json.lead.parallelism, 'max');
  assert.equal(pinned.json.lead.fleetMode, 'max');
  assert.equal(pinned.json.lead.fleetModePinned, true);

  const unpinned = await reqJson(`/api/leads/${pinned.json.lead.id}`, 'PATCH', {
    fleetModePinned: false,
  });
  assert.equal(unpinned.status, 200, JSON.stringify(unpinned.json));
  assert.equal(unpinned.json.lead.parallelism, 'native');
  assert.equal(unpinned.json.lead.fleetMode, 'native');
  assert.equal(unpinned.json.lead.fleetModePinned, false);
});

test('the TUI defaults to native / Native', async () => {
  // 1. TUI defaults to Native when server and lead omit fleetMode/parallelism.
  const tuiCalls = [];
  const tui = loadTui({
    fetch: async (url, init = {}) => {
      const u = new URL(url);
      tuiCalls.push({
        method: init.method || 'GET',
        pathname: u.pathname,
        body: init.body ? JSON.parse(init.body) : null,
      });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  tui.ui.view = 'leads';
  tui.ui.composerTarget = 'main';
  tui.ui.server = {
    activeLeadId: 'lead-def',
    sideLeadIds: [],
    leads: [
      {
        id: 'lead-def',
        name: 'Default TUI Lead',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        mode: 'ACT',
        effort: 'high',
        status: 'ready',
        messages: [],
        workers: [],
      },
    ],
  };
  const plainFrame = tui.stripAnsi(tui.buildFrame(140, 36));
  assert.match(plainFrame, /\bNative\b/, 'TUI composer displays Native when fleetMode is omitted');

  await tui.handleSlashCommand('/fleet default');
  assert.deepEqual(tuiCalls.at(-1), {
    method: 'PATCH',
    pathname: '/api/leads/lead-def',
    body: { fleetModePinned: false },
  });
  assert.match(String(tui.ui.toast?.msg || ''), /Hub default \(Native\)/);
});

test('buildTeOrchMetadataRequest defaults fleetMode to native', () => {
  const defPayload = buildTeOrchMetadataRequest({});
  assert.equal(defPayload.fleetMode, 'native');

  const noArgPayload = buildTeOrchMetadataRequest();
  assert.equal(noArgPayload.fleetMode, 'native');

  const bogusPayload = buildTeOrchMetadataRequest({ fleetMode: 'invalid-mode' });
  assert.equal(bogusPayload.fleetMode, 'native');

  const explicitStd = buildTeOrchMetadataRequest({ fleetMode: 'normal' });
  assert.equal(explicitStd.fleetMode, 'normal');
});
