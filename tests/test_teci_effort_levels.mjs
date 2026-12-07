// TECI effort levels: strictly [low, medium, high] across catalog, API, driver, TUI, and Web,
// with clean clamping for legacy/unsupported values (xhigh/max -> high, minimal -> low, unknown -> medium),
// while keeping TE Orch completely separate and unaffected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { createTeciApiClient } from '../server/lib/api-client.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';
import {
  TECI_DEFAULT_EFFORT,
  TECI_EFFORTS,
  TECI_EFFORT_NODE_BUDGET,
  effectiveEffort,
  isTeciModel,
  normalizeTeciEffort,
  teciNodesForEffort,
} from '../server/lib/model-catalog.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { TE_ORCH_EFFORTS } from '../server/lib/te-orch/index.mjs';
import { validateEffortForModel } from '../server/lib/worker-runner.mjs';
import { createHarnessServer, resolveProviderModel } from '../server/teharness-server.mjs';
import { loadFunctions, loadTui } from './ui-vm.mjs';

test('unit: TECI effort catalog, clamping, validation, and driver launch spec stay strictly low|medium|high', () => {
  assert.deepEqual(TECI_EFFORTS, ['low', 'medium', 'high']);
  assert.equal(TECI_DEFAULT_EFFORT, 'medium');

  const teciModel = resolveProviderModel('teci', 'teci-preview');
  assert.equal(isTeciModel(teciModel), true);
  assert.deepEqual(teciModel.efforts, ['low', 'medium', 'high']);
  assert.equal(teciModel.defaultEffort, 'medium');

  // Even if a custom providersMap tries to attach unsupported TECI efforts, resolveProviderModel clamps strictly
  const overridden = resolveProviderModel('teci', 'teci-preview', {
    teci: {
      id: 'teci',
      name: 'TECI',
      short: 'TECI',
      models: [{ id: 'teci-preview', label: 'TECI', short: 'TECI', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'xhigh' }],
    },
  });
  assert.deepEqual(overridden.efforts, ['low', 'medium', 'high']);
  assert.equal(overridden.defaultEffort, 'high');

  // Clamping table
  assert.equal(normalizeTeciEffort('low'), 'low');
  assert.equal(normalizeTeciEffort('minimal'), 'low');
  assert.equal(normalizeTeciEffort('min'), 'low');
  assert.equal(normalizeTeciEffort('medium'), 'medium');
  assert.equal(normalizeTeciEffort('med'), 'medium');
  assert.equal(normalizeTeciEffort('auto'), 'medium');
  assert.equal(normalizeTeciEffort('high'), 'high');
  assert.equal(normalizeTeciEffort('xhigh'), 'high');
  assert.equal(normalizeTeciEffort('extra-high'), 'high');
  assert.equal(normalizeTeciEffort('extra_high'), 'high');
  assert.equal(normalizeTeciEffort('max'), 'high');
  assert.equal(normalizeTeciEffort('ultra'), 'high');
  assert.equal(normalizeTeciEffort('unlimited'), 'high');
  assert.equal(normalizeTeciEffort('not-a-real-level'), 'medium');
  assert.equal(normalizeTeciEffort(null), 'medium');
  assert.equal(normalizeTeciEffort(undefined), 'medium');

  // effectiveEffort & validateEffortForModel for TECI
  assert.equal(effectiveEffort(teciModel, 'xhigh'), 'high');
  assert.equal(effectiveEffort(teciModel, 'max'), 'high');
  assert.equal(effectiveEffort(teciModel, 'minimal'), 'low');
  assert.equal(effectiveEffort(teciModel, 'bogus'), 'medium');
  assert.deepEqual(validateEffortForModel(teciModel, 'xhigh'), { ok: true, effort: 'high' });
  assert.deepEqual(validateEffortForModel(teciModel, 'max'), { ok: true, effort: 'high' });
  assert.deepEqual(validateEffortForModel(teciModel, 'minimal'), { ok: true, effort: 'low' });
  assert.deepEqual(validateEffortForModel(teciModel, 'unknown'), { ok: true, effort: 'medium' });
  assert.equal(validateEffortForModel(teciModel, 42).ok, false);

  // Non-TECI models still strictly validate their own efforts
  const claudeModel = { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' };
  assert.equal(validateEffortForModel(claudeModel, 'xhigh').ok, true);
  assert.equal(validateEffortForModel(claudeModel, 'ultra').ok, false);

  // Driver launch spec clamps TECI effort cleanly
  assert.equal(buildDriverLaunchSpec('teci', { effort: 'xhigh' }).effort, 'high');
  assert.equal(buildDriverLaunchSpec('teci', { effort: 'minimal' }).effort, 'low');
  assert.equal(buildDriverLaunchSpec('teci', { effort: 'bogus' }).effort, 'medium');

  // TE Orch remains completely separate from TECI efforts
  assert.ok(TE_ORCH_EFFORTS.includes('auto'));
  assert.ok(TE_ORCH_EFFORTS.includes('xhigh'));
  assert.ok(TE_ORCH_EFFORTS.includes('max'));
  assert.ok(TE_ORCH_EFFORTS.includes('ultra'));
});

test('apiClient.complete clamps legacy/unsupported effort values cleanly before sending over the wire', async (t) => {
  const received = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      received.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, output: `ok:${body.effort}`, model: 'teci-preview', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  afterLifo(t, () => new Promise((resolve) => srv.close(resolve)));

  const baseUrl = `http://127.0.0.1:${srv.address().port}/api/v1/teci`;
  const client = createTeciApiClient({ getApiUrl: () => baseUrl, getApiKey: () => '' });

  assert.deepEqual(TECI_EFFORT_NODE_BUDGET, { low: 8, medium: 32, high: 256 });
  assert.equal(teciNodesForEffort('low'), 8);
  assert.equal(teciNodesForEffort('medium'), 32);
  assert.equal(teciNodesForEffort('high'), 256);
  assert.equal(teciNodesForEffort('xhigh'), 256);
  assert.equal(teciNodesForEffort('minimal'), 8);

  for (const [sent, expected] of [
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'high'],
    ['max', 'high'],
    ['ultra', 'high'],
    ['minimal', 'low'],
    ['unknown', 'medium'],
    [undefined, 'medium'],
  ]) {
    const out = await client.complete({ prompt: 'ping', effort: sent });
    assert.equal(out.ok, true);
    assert.equal(received.at(-1).effort, expected, `expected ${String(sent)} -> ${expected}`);
    assert.equal(received.at(-1).reasoning_nodes, teciNodesForEffort(expected), `reasoning_nodes for ${expected}`);
  }

  const placed = await client.placeWorker({ contract: { objective: 'check syntax' }, mode: 'teci-api', effort: 'high' });
  assert.equal(placed.ok, true);
  assert.equal(received.at(-1).effort, 'high');
  assert.equal(received.at(-1).reasoning_nodes, 256);
});

test('hub E2E: TECI exposes strictly low|medium|high, clamps legacy requests & persisted state, and keeps TE Orch separate', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-teci-eff-'));
  afterLifo(t, () => rmDirResilient(stateDir));

  const wireCalls = [];
  const mockTeci = http.createServer((req, res) => {
    if (req.url.endsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ready' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      wireCalls.push(json);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, output: `TECI(${json.effort})`, model: 'teci-preview', usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 } }));
    });
  });
  await new Promise((resolve) => mockTeci.listen(0, '127.0.0.1', resolve));
  afterLifo(t, () => new Promise((resolve) => mockTeci.close(resolve)));
  const mockTeciUrl = `http://127.0.0.1:${mockTeci.address().port}/api/v1/teci`;

  const makeServer = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    disableRemoteProbes: true,
    readResources: healthyResources,
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', location: bin === 'claude' ? '/usr/bin/claude' : null }),
  });

  let harness = makeServer();
  afterLifo(t, () => harness?.close().catch(() => {}));
  let { url } = await harness.listen();
  const api = async (p, method = 'GET', body) => {
    const tok = readOperatorToken(stateDir);
    const res = await fetch(`${url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: url, ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  // Point TECI API at our local mock server and enable it
  assert.equal((await api('/api/telogins', 'POST', { action: 'set-teci-api', enabled: true, apiUrl: mockTeciUrl })).status, 200);

  // 1. State exposes strictly [low, medium, high] for TECI while TE Orch stays separate
  const st0 = (await api('/api/state')).json;
  assert.deepEqual(st0.providers.teci.models[0].efforts, ['low', 'medium', 'high']);
  assert.equal(st0.providers.teci.models[0].defaultEffort, 'medium');
  const teTeciChoice = st0.te.choices.find((c) => c.id === 'teci');
  const teOrchChoice = st0.te.choices.find((c) => c.id === 'orch');
  assert.deepEqual(teTeciChoice.efforts, ['low', 'medium', 'high']);
  assert.equal(teTeciChoice.defaultEffort, 'medium');
  assert.deepEqual(teOrchChoice.efforts, ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

  // 2. Creating TECI lead clamps legacy efforts cleanly
  const lXhigh = await api('/api/leads', 'POST', { name: 'TECI XHigh', provider: 'te', model: 'teci-preview', effort: 'xhigh', mode: 'READ' });
  assert.equal(lXhigh.status, 201);
  assert.equal(lXhigh.json.lead.provider, 'teci');
  assert.equal(lXhigh.json.lead.effort, 'high');
  assert.deepEqual(lXhigh.json.lead.modelEfforts, ['low', 'medium', 'high']);

  const lMin = await api('/api/leads', 'POST', { name: 'TECI Min', provider: 'teci', effort: 'minimal', mode: 'READ' });
  assert.equal(lMin.status, 201);
  assert.equal(lMin.json.lead.effort, 'low');

  const lUnk = await api('/api/leads', 'POST', { name: 'TECI Unknown', provider: 'teci', effort: 'unknown-tier', mode: 'READ' });
  assert.equal(lUnk.status, 201);
  assert.equal(lUnk.json.lead.effort, 'medium');

  assert.equal((await api('/api/leads', 'POST', { name: 'Bad Type', provider: 'teci', effort: 99 })).status, 400);

  // 3. Switching a Claude lead (xhigh) to TECI clamps cleanly to high, and PATCH clamps max/minimal
  const lClaude = await api('/api/leads', 'POST', { name: 'Claude Lead', provider: 'claude', effort: 'xhigh', mode: 'READ' });
  assert.equal(lClaude.status, 201);
  assert.equal(lClaude.json.lead.effort, 'xhigh');
  const switched = await api(`/api/leads/${lClaude.json.lead.id}`, 'PATCH', { provider: 'te', model: 'teci-preview' });
  assert.equal(switched.status, 200);
  assert.equal(switched.json.lead.provider, 'teci');
  assert.equal(switched.json.lead.effort, 'high');
  assert.deepEqual(switched.json.lead.modelEfforts, ['low', 'medium', 'high']);

  const patchedMin = await api(`/api/leads/${lClaude.json.lead.id}`, 'PATCH', { effort: 'minimal' });
  assert.equal(patchedMin.status, 200);
  assert.equal(patchedMin.json.lead.effort, 'low');

  // 4. TE Orch lead remains completely separate and retains xhigh
  const lOrch = await api('/api/leads', 'POST', { name: 'TE Orch Lead', provider: 'te', model: 'orch', effort: 'xhigh', mode: 'READ' });
  assert.equal(lOrch.status, 201);
  assert.equal(lOrch.json.lead.te.kind, 'orch');
  assert.equal(lOrch.json.lead.te.effort, 'xhigh');

  // 5. Persisted legacy TECI lead (with effort=xhigh on disk) clamps on restart and sends effort=high over wire!
  const teciId = lXhigh.json.lead.id;
  await harness.close();
  const statePath = path.join(stateDir, 'harness-state.json');
  const disk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const diskLead = disk.leads.find((l) => l.id === teciId);
  diskLead.effort = 'xhigh';
  diskLead.modelEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  fs.writeFileSync(statePath, JSON.stringify(disk, null, 2));

  harness = makeServer();
  ({ url } = await harness.listen());
  const stAfter = (await api('/api/state')).json;
  const restored = stAfter.leads.find((l) => l.id === teciId);
  assert.equal(restored.effort, 'high');
  assert.deepEqual(restored.modelEfforts, ['low', 'medium', 'high']);

  const msgRes = await api(`/api/leads/${teciId}/message`, 'POST', { text: 'Say hello' });
  assert.equal(msgRes.status, 200);
  const deadline = Date.now() + 8000;
  while (wireCalls.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(wireCalls.length, 1);
  assert.equal(wireCalls[0].effort, 'high');
});

test('TUI and Web expose strictly [low, medium, high] for TECI and clamp legacy values while keeping TE Orch separate', async () => {
  // 1. Real full TUI VM via loadTui({ fetch }): test /effort on TECI vs TE Orch + bottom dock rendering
  const tuiCalls = [];
  const tui = loadTui({
    fetch: async (rawUrl, opts = {}) => {
      const u = new URL(rawUrl);
      tuiCalls.push({ method: opts.method || 'GET', pathname: u.pathname, body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const teciLead = { id: 'l-teci', name: 'TECI Lead', provider: 'teci', model: 'teci-preview', modelLabel: 'TECI 1', modelShort: 'TECI 1', effort: 'xhigh', modelEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], status: 'ready', mode: 'READ', messages: [] };
  const orchLead = { id: 'l-orch', name: 'Orch Lead', provider: 'claude', model: 'claude-opus-5-5', modelLabel: 'Claude Opus 5.5', modelShort: 'Opus 5.5', effort: 'high', te: { v: 1, kind: 'orch', effort: 'ultra' }, status: 'ready', mode: 'ACT', messages: [] };
  tui.ui.server = {
    providers: {
      claude: { id: 'claude', name: 'Claude', short: 'CLD', models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', short: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' }] },
      teci: { id: 'teci', name: 'TECI', short: 'TECI', models: [{ id: 'teci-preview', label: 'TECI', short: 'TECI', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'xhigh' }] },
    },
    te: {
      label: 'TE',
      choices: [
        { id: 'orch', label: 'TE Orch', efforts: ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'auto' },
        { id: 'teci', label: 'TECI 1', provider: 'teci', model: 'teci-preview', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', localOnly: true, apiOn: true },
      ],
    },
    leads: [teciLead, orchLead],
  };
  tui.ui.server.activeLeadId = 'l-teci';
  tui.ui.view = 'leads';

  // /effort xhigh & /effort max on TECI lead are refused in TUI with only low|medium|high advertised
  await tui.handleSlashCommand('/effort xhigh');
  assert.equal(tuiCalls.length, 0);
  assert.match(String(tui.ui.toast?.msg || ''), /low \| medium \| high/);
  assert.doesNotMatch(String(tui.ui.toast?.msg || ''), /xhigh|max|minimal/);

  // /effort high on TECI lead succeeds cleanly
  await tui.handleSlashCommand('/effort high');
  assert.deepEqual(JSON.parse(JSON.stringify(tuiCalls)), [
    { method: 'PATCH', pathname: '/api/leads/l-teci', body: { effort: 'high' } },
  ]);

  // TE Orch lead keeps its own separate effort levels (accepts /effort ultra)
  tui.ui.server.activeLeadId = 'l-orch';
  await tui.handleSlashCommand('/effort ultra');
  assert.deepEqual(JSON.parse(JSON.stringify(tuiCalls[1])), {
    method: 'PATCH', pathname: '/api/leads/l-orch', body: { effort: 'ultra' },
  });

  // 2. Web VM: strictly [low, medium, high] for TECI, optimistic switch clamps xhigh -> high, TE Orch separate
  const webState = {
    activeLeadId: 'l-claude',
    providers: tui.ui.server.providers,
    te: tui.ui.server.te,
    leads: [
      { id: 'l-claude', provider: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', workspaceId: 'ws-1' },
      { ...teciLead },
      { ...orchLead },
    ],
  };
  const web = loadFunctions('web/app.js', [
    'normalizeTeciEffortWeb', 'isDirectTeciLeadWeb',
    'getCustomProviders', 'findCustomProvider',
    'getProviderDisplayMeta', 'getTeChoices', 'getProviderModels', 'resolveLeadModel',
    'getLeadEfforts', 'parseModelSelectValue', 'switchLeadModelOrProvider',
  ], {
    state: webState,
    TECI_EFFORTS: Object.freeze(['low', 'medium', 'high']),
    TECI_EFFORT_CLAMP_WEB: Object.freeze({
      low: 'low', minimal: 'low', min: 'low', quick: 'low', fast: 'low',
      medium: 'medium', med: 'medium', balanced: 'medium', normal: 'medium', standard: 'medium', default: 'medium', auto: 'medium',
      high: 'high', xhigh: 'high', 'extra-high': 'high', extra_high: 'high', extrahigh: 'high', max: 'high', maximum: 'high', ultra: 'high', unlimited: 'high', thorough: 'high',
    }),
    DEFAULT_PROVIDER_MODELS: {
      claude: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', short: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', speeds: ['fast'] }],
      teci: [{ id: 'teci-preview', label: 'TECI 1', short: 'TECI 1', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', speeds: [] }],
      antigravity: [],
    },
    MODEL_ALIASES: { 'teci-2b-moe-v2.6': 'teci-preview' },
    $: () => null,
    renderCache: { topbar: '', leads: '' },
    renderLeftRail: () => {},
    renderTopBar: () => {},
    renderSideDock: () => {},
    showToast: () => {},
    api: () => Promise.resolve({ ok: true }),
  });

  assert.deepEqual(JSON.parse(JSON.stringify(web.getLeadEfforts(webState.leads[1]))), ['low', 'medium', 'high']);
  assert.deepEqual(JSON.parse(JSON.stringify(web.getProviderModels('teci')[0].efforts)), ['low', 'medium', 'high']);
  assert.equal(web.getProviderModels('teci')[0].defaultEffort, 'high');
  const teModels = web.getProviderModels('te');
  assert.deepEqual(JSON.parse(JSON.stringify(teModels.find((m) => m.id === 'teci-preview').efforts)), ['low', 'medium', 'high']);
  assert.deepEqual(JSON.parse(JSON.stringify(teModels.find((m) => m.id === 'orch').efforts)), ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(JSON.parse(JSON.stringify(web.getLeadEfforts(webState.leads[2]))), ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

  // Optimistic Web switch from Claude (xhigh) -> TE > TECI 1 clamps immediately on frame 1
  web.switchLeadModelOrProvider('l-claude', 'te::teci-preview');
  assert.equal(webState.leads[0].provider, 'teci');
  assert.equal(webState.leads[0].effort, 'high');
  assert.deepEqual(JSON.parse(JSON.stringify(webState.leads[0].modelEfforts)), ['low', 'medium', 'high']);
});
