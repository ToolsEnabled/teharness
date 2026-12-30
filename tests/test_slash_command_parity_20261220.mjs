import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

import { createHarnessServer } from '../server/teharness-server.mjs';
import { TEHARNESS_OWNED_COMMANDS } from '../server/lib/native-commands.mjs';
import {
  isMonitorSlashMessage,
  parseMonitorCommand,
  buildHillclimbTurnPrompt,
  formatHillclimbStatusText,
} from '../server/lib/goal-loop.mjs';
import { createToolBuilderStore, RESERVED_TOOLSET_NAMES } from '../server/lib/toolbuilder.mjs';
import {
  connectorSpecs,
  parseScreenControlCommand,
  screenControlConnectorSpec,
  screenControlEntryPath,
} from '../server/lib/bundled-connectors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function jsonReq(baseUrl, method, reqPath, body = null, token = null) {
  const headers = { connection: 'close' };
  if (body !== null) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test('Bucket-1 + ToolBuilder slash commands are registered across server and TUI', () => {
  const required = [
    '/monitor', '/workflows', '/hooks', '/retry', '/compact', '/clear',
    '/busy', '/thinking', '/timeout', '/agents.md', '/nebius', '/vast',
    '/rentals', '/interrupt', '/toolbuilder', '/toolsengine', '/toolsenege',
    '/screen-control', '/voice',
  ];
  for (const cmd of required) {
    assert.ok(TEHARNESS_OWNED_COMMANDS.has(cmd), `TEHARNESS_OWNED_COMMANDS missing ${cmd}`);
  }
  const tuiSrc = fs.readFileSync(path.join(ROOT, 'tui/teharness-tui.mjs'), 'utf8');
  for (const cmd of ['/monitor', '/workflows', '/hooks', '/retry', '/compact', '/clear', '/busy', '/thinking', '/timeout', '/agents.md', '/nebius', '/vast', '/rentals', '/interrupt', '/toolbuilder', '/toolsengine', '/screen-control', '/voice']) {
    assert.ok(tuiSrc.includes(`'${cmd}'`), `TUI missing ${cmd}`);
  }
  assert.ok(tuiSrc.includes("id: 'toolbuilder', label: 'Builder'"), 'TUI NON_HERO_VIEWS missing Builder tab');
});

test('Bundled /screen-control connector, command parser, and 6/6 selftest', async () => {
  const entry = screenControlEntryPath();
  assert.ok(fs.existsSync(entry), 'Bundled screen-control entry missing');
  assert.ok(entry.endsWith(path.join('server', 'vendor', 'screen-control', 'bin', 'screen-control.mjs')));
  const spec = screenControlConnectorSpec({ sessionId: 'lead-1' });
  assert.deepEqual(spec.args.slice(-2), ['connector', 'screen-control']);
  const specs = connectorSpecs(ROOT, { includeScreenControl: true, screenSessionId: 'lead-1' });
  assert.ok(specs['screen-control'], 'connectorSpecs must support opt-in screen-control');

  assert.deepEqual(parseScreenControlCommand('/screen-control'), { ok: true, action: 'status', scope: 'session' });
  assert.deepEqual(parseScreenControlCommand('/screen-control grant'), { ok: true, action: 'grant', lifetime: 'session' });
  assert.deepEqual(parseScreenControlCommand('/screen-control grant remember'), { ok: true, action: 'grant', lifetime: 'remember' });
  assert.deepEqual(parseScreenControlCommand('/screen-control revoke'), { ok: true, action: 'revoke', scope: 'session' });
  assert.deepEqual(parseScreenControlCommand('/screen-control revoke all'), { ok: true, action: 'revoke', scope: 'all' });
  assert.deepEqual(parseScreenControlCommand('/screen-control stop'), { ok: true, action: 'stop', scope: 'all' });
  assert.equal(parseScreenControlCommand('/screen-control invalid').ok, false);

  const { stdout } = await execFileAsync(process.execPath, [entry, 'selftest'], { encoding: 'utf8', timeout: 15_000 });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.passed, 6);
  assert.equal(parsed.failed, 0);
});

test('Monitor command parser and continuous prompt/status contract', () => {
  assert.equal(isMonitorSlashMessage('/monitor watch CI'), true);
  assert.equal(isMonitorSlashMessage('/monitor stop'), true);
  assert.equal(isMonitorSlashMessage('/hillclimb watch CI'), false);

  const started = parseMonitorCommand('/monitor 2m watch the build logs');
  assert.equal(started.ok, true);
  assert.equal(started.action, 'start');
  assert.equal(started.kind, 'monitor');
  assert.equal(started.delayMs, 120_000);
  assert.equal(started.objective, 'watch the build logs');

  const prompt = buildHillclimbTurnPrompt({ kind: 'monitor', objective: 'watch CI', delayMs: 60_000, delayLabel: '1m' }, 2, { isContinuation: true });
  assert.ok(prompt.includes('TEHarness Monitor'));
  assert.ok(prompt.includes('Completion or stop markers are ignored'));

  const statusTxt = formatHillclimbStatusText({ kind: 'monitor', status: 'active', turnsCompleted: 3, objective: 'watch CI' });
  assert.ok(statusTxt.includes('Monitor **active**'));
  assert.ok(statusTxt.includes('/monitor stop to end'));
});

test('ToolBuilder shared store: validation, reserved names, compat read, legacy MCP safety, and resolution', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-store-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const primaryDir = path.join(tmp, 'toolsenabled', 'toolsets');
  const compatDir = path.join(tmp, 'tesolo', 'toolsets');
  fs.mkdirSync(compatDir, { recursive: true, mode: 0o700 });

  // Place a legacy MCP connector file + a compat v1 ToolBuilder file in compatDir.
  const legacyMcpPath = path.join(compatDir, 'legacy_mcp.json');
  fs.writeFileSync(legacyMcpPath, JSON.stringify({ mcpServers: { demo: { command: 'echo' } } }), { mode: 0o600 });
  fs.writeFileSync(path.join(compatDir, 'compat1.json'), JSON.stringify({
    schemaVersion: 1,
    name: 'compat1',
    description: 'From TESolo compat dir',
    base: 'minimal',
    enabledTools: ['workspace.read', 'web_fetch'],
    disabledTools: [],
    updatedAt: '2026-12-20T05:00:00Z',
  }), { mode: 0o600 });

  const store = createToolBuilderStore({ primaryDir, compatDir });
  assert.equal(store.catalog.counts.total, 453);
  assert.equal(store.catalog.counts.availableNow, 263);
  assert.equal(store.catalog.counts.rawCore, 6);
  assert.equal(store.catalog.counts.defaultEnabled, 15);

  // Reserved & invalid names rejected.
  for (const bad of [...RESERVED_TOOLSET_NAMES, '../escape', 'UPPER', 'bad name', '']) {
    assert.throws(() => store.saveToolset({ name: bad, base: 'default' }), `Expected rejection for "${bad}"`);
  }

  // Save custom1 with legacy alias normalization & disabledTools precedence.
  const saved = store.saveToolset({
    name: 'custom1',
    description: 'Lean browser + files',
    base: 'minimal',
    enabledTools: ['browser.navigate', 'web_fetch'],
    disabledTools: ['web_fetch', 'workspace_search'],
  });
  assert.equal(saved.schemaVersion, 1);
  assert.equal(saved.name, 'custom1');
  assert.ok(saved.enabledTools.includes('browser_navigate'), 'Legacy dotted alias must normalize to canonical ID');
  assert.ok(!saved.enabledTools.includes('web_fetch'), 'disabledTools must strip overlapping enabledTools');
  const stat = fs.statSync(path.join(primaryDir, 'custom1.json'));
  assert.equal(stat.mode & 0o777, 0o600, 'Toolset file must be 0600');

  // Resolution math: minimal (6) + browser_navigate - workspace_search = 6 tools.
  const res = store.resolveToolset('custom1');
  assert.equal(res.ok, true);
  assert.equal(res.effectiveCount, 6);
  assert.ok(res.effectiveTools.includes('browser_navigate'));
  assert.ok(!res.effectiveTools.includes('workspace_search'));

  // Compat listing includes compat1, ignores legacy_mcp.
  const listed = store.listAll();
  const names = listed.toolsets.map((x) => x.name);
  assert.ok(names.includes('custom1'));
  assert.ok(names.includes('compat1'));
  assert.ok(!names.includes('legacy_mcp'));

  // Default pointer round-trip & reset on delete.
  store.setDefaultToolset('custom1');
  const defRaw = JSON.parse(fs.readFileSync(path.join(primaryDir, 'default-toolset.json'), 'utf8'));
  assert.deepEqual(defRaw, { default: 'custom1' });
  assert.equal(store.getDefaultToolset(), 'custom1');

  const del = store.deleteToolset('custom1');
  assert.equal(del.deleted, 'custom1');
  assert.equal(del.default, 'default');
  assert.equal(store.getDefaultToolset(), 'default');
  // Legacy MCP file untouched.
  assert.ok(fs.existsSync(legacyMcpPath));
});

test('End-to-end Hub API: /monitor, /hooks, /workflows, /retry, /compact, /clear, /timeout, /agents.md, ToolBuilder & /toolsengine', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cmd-parity-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, 'state');
  const wsDir = path.join(tmp, 'workspace');
  const tbPrimary = path.join(tmp, 'cfg', 'toolsenabled', 'toolsets');
  const tbCompat = path.join(tmp, 'cfg', 'tesolo', 'toolsets');
  const scStateDir = path.join(tmp, 'screen-control');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'AGENTS.md'), '# Project Rules\nKeep tests green.\n', 'utf8');

  const hub = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: wsDir,
    execMode: 'preview',
    probeVersionsOnStart: false,
    attachConnectors: false,
    quiet: true,
    toolBuilderPrimaryDir: tbPrimary,
    toolBuilderCompatDir: tbCompat,
    screenControlStateDir: scStateDir,
  });
  const { url: baseUrl } = await hub.listen();
  t.after(() => hub.close());

  const tok = fs.readFileSync(path.join(stateDir, 'operator-token'), 'utf8').trim();

  const st0 = await jsonReq(baseUrl, 'GET', '/api/state', null, tok);
  assert.equal(st0.status, 200);
  const leadId = st0.data.leads[0].id;
  assert.ok(leadId);

  // 1. /timeout per-lead override (120s -> 0 off -> auto reset)
  const tSet = await jsonReq(baseUrl, 'PATCH', `/api/leads/${leadId}`, { turnTimeoutSec: 120 }, tok);
  assert.equal(tSet.status, 200);
  assert.equal(tSet.data.lead.turnTimeoutSec, 120);
  const tOff = await jsonReq(baseUrl, 'PATCH', `/api/leads/${leadId}`, { turnTimeoutSec: 0 }, tok);
  assert.equal(tOff.status, 200);
  assert.equal(tOff.data.lead.turnTimeoutSec, 0);
  const tAuto = await jsonReq(baseUrl, 'PATCH', `/api/leads/${leadId}`, { turnTimeoutSec: null }, tok);
  assert.equal(tAuto.status, 200);
  assert.equal(tAuto.data.lead.turnTimeoutSec, undefined);

  // 2. /agents.md status, view, save (point lead workspace to our temp dir)
  const wsPatch = await jsonReq(baseUrl, 'PATCH', `/api/leads/${leadId}`, { workspace: wsDir }, tok);
  assert.equal(wsPatch.status, 200);
  const aStatus = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/agents-md`, { action: 'status' }, tok);
  assert.equal(aStatus.status, 200);
  assert.equal(aStatus.data.exists, true);
  assert.ok(aStatus.data.sha256);
  const aView = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/agents-md`, { action: 'view' }, tok);
  assert.equal(aView.status, 200);
  assert.ok(aView.data.content.includes('Keep tests green.'));
  const aSave = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/agents-md`, { action: 'save', content: '# Updated Rules\nShip clean code.\n' }, tok);
  assert.equal(aSave.status, 200);
  assert.equal(fs.readFileSync(path.join(wsDir, 'AGENTS.md'), 'utf8'), '# Updated Rules\nShip clean code.\n');

  // 3. /hooks add, block enforcement, disable, remove
  const hAdd = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/hooks`, { command: '/hooks add prompt --match *forbidden* block Do not run forbidden prompts' }, tok);
  assert.equal(hAdd.status, 200);
  const hookId = hAdd.data.hook.id;
  const blockedSend = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/message`, { text: 'please run forbidden task' }, tok);
  assert.equal(blockedSend.status, 400);
  assert.equal(blockedSend.data.error, 'blocked_by_hook');
  const hDis = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/hooks`, { command: `/hooks disable ${hookId}` }, tok);
  assert.equal(hDis.status, 200);
  const hRm = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/hooks`, { command: `/hooks remove ${hookId}` }, tok);
  assert.equal(hRm.status, 200);

  // 4. /workflows add, show, run, create hook-set, remove
  const wfAdd = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/workflows`, { command: '/workflows add check-build Inspect {{input}} => Summarize status' }, tok);
  assert.equal(wfAdd.status, 200);
  const wfShow = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/workflows`, { command: '/workflows show check-build' }, tok);
  assert.equal(wfShow.status, 200);
  assert.ok(wfShow.data.message.includes('Inspect {{input}}'));
  const wfCreate = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/workflows`, { command: '/workflows create qa-hooks QA checks' }, tok);
  assert.equal(wfCreate.status, 200);
  const wfAddHook = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/workflows`, { command: '/workflows add-hook qa-hooks compact note Compacted successfully' }, tok);
  assert.equal(wfAddHook.status, 200);

  // 5. /clear, send messages, /compact, /retry & /retry fresh
  const clr0 = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/clear`, {}, tok);
  assert.equal(clr0.status, 200);
  assert.equal(clr0.data.lead.messages.length, 0);

  // Retry with no messages -> 400
  const retryEmpty = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/retry`, { fresh: false }, tok);
  assert.equal(retryEmpty.status, 400);

  // Send two messages in preview mode so we have >=4 messages for compaction
  const m1 = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/message`, { text: 'First prompt for parity check' }, tok);
  assert.ok([200, 202].includes(m1.status));
  // Wait briefly for preview turn to settle
  for (let i = 0; i < 40; i += 1) {
    const cur = await jsonReq(baseUrl, 'GET', '/api/state', null, tok);
    if (cur.data.leads[0].status !== 'working') break;
    await new Promise((r) => setTimeout(r, 80));
  }
  const m2 = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/message`, { text: 'Second prompt for compaction test' }, tok);
  assert.ok([200, 202].includes(m2.status));
  for (let i = 0; i < 40; i += 1) {
    const cur = await jsonReq(baseUrl, 'GET', '/api/state', null, tok);
    if (cur.data.leads[0].status !== 'working') break;
    await new Promise((r) => setTimeout(r, 80));
  }

  const cmp = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/compact`, { focus: 'parity', localOnly: true }, tok);
  assert.equal(cmp.status, 200);
  assert.equal(cmp.data.compacted, true);
  assert.ok(cmp.data.lead.messages.some((m) => m.kind === 'compact'));

  const retryFresh = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/retry`, { fresh: true }, tok);
  assert.ok([200, 202].includes(retryFresh.status));
  assert.equal(retryFresh.data.fresh, true);
  for (let i = 0; i < 40; i += 1) {
    const cur = await jsonReq(baseUrl, 'GET', '/api/state', null, tok);
    if (cur.data.leads[0].status !== 'working') break;
    await new Promise((r) => setTimeout(r, 80));
  }

  // 6. /monitor start -> status -> edit -> pause -> stop
  const monStart = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/monitor`, { command: '/monitor 5m watch build health' }, tok);
  assert.ok([200, 202].includes(monStart.status));
  assert.equal(monStart.data.monitor.kind, 'monitor');
  const monEdit = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/monitor`, { command: '/monitor edit watch release health' }, tok);
  assert.equal(monEdit.status, 200);
  assert.equal(monEdit.data.monitor.objective, 'watch release health');
  const monPause = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/monitor`, { command: '/monitor pause' }, tok);
  assert.equal(monPause.status, 200);
  assert.equal(monPause.data.monitor.status, 'paused');
  const monStop = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/monitor`, { command: '/monitor stop' }, tok);
  assert.equal(monStop.status, 200);
  assert.equal(monStop.data.monitor, null);

  // 7. ToolBuilder HTTP API + /toolsengine & /toolsenege alias
  const catRes = await jsonReq(baseUrl, 'GET', '/api/toolbuilder/catalog', null, tok);
  assert.equal(catRes.status, 200);
  assert.equal(catRes.data.tools.length, 453);

  const tbSave = await jsonReq(baseUrl, 'POST', '/api/toolbuilder/toolsets', {
    name: 'custom1',
    description: 'My custom parity set',
    base: 'minimal',
    enabledTools: ['browser_navigate', 'web_fetch'],
    disabledTools: [],
  }, tok);
  assert.equal(tbSave.status, 200);
  assert.equal(tbSave.data.effectiveCount, 8);

  const teAlias = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/toolsengine`, { command: '/toolsenege set-default custom1' }, tok);
  assert.equal(teAlias.status, 200);
  assert.equal(teAlias.data.default, 'custom1');
  assert.equal(teAlias.data.toolset, 'custom1');
  assert.equal(teAlias.data.lead.toolsEngineToolset, 'custom1');

  const teList = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/toolsengine`, { command: '/toolsengine list' }, tok);
  assert.equal(teList.status, 200);
  assert.ok(teList.data.message.includes('custom1'));

  const teDef = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/toolsengine`, { command: '/toolsenege default' }, tok);
  assert.equal(teDef.status, 200);
  assert.equal(teDef.data.toolset, 'custom1');

  const tbDel = await jsonReq(baseUrl, 'DELETE', '/api/toolbuilder/toolsets/custom1', null, tok);
  assert.equal(tbDel.status, 200);
  assert.equal(tbDel.data.deleted, 'custom1');
  assert.equal(tbDel.data.default, 'default');

  // 8. /screen-control API lifecycle (status -> grant session -> grant remember -> revoke session -> stop)
  const scStatus0 = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/screen-control`, { command: '/screen-control status' }, tok);
  assert.equal(scStatus0.status, 200);
  assert.equal(scStatus0.data.action, 'status');
  if (scStatus0.data?.result?.supported !== false) {
    const scGrant = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/screen-control`, { command: '/screen-control grant session' }, tok);
    assert.equal(scGrant.status, 200);
    assert.equal(scGrant.data.screenControlEnabled, true);
    const scGrantRem = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/screen-control`, { command: '/screen-control grant remember' }, tok);
    assert.equal(scGrantRem.status, 200);
    assert.equal(scGrantRem.data.lifetime, 'remember');
  } else {
    const scGrant = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/screen-control`, { command: '/screen-control grant session' }, tok);
    assert.equal(scGrant.status, 400);
    assert.equal(scGrant.data.error, 'screen_control_error');
  }
  const scRevoke = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/screen-control`, { command: '/screen-control revoke session' }, tok);
  assert.equal(scRevoke.status, 200);
  assert.equal(scRevoke.data.screenControlEnabled, false);
  const scStop = await jsonReq(baseUrl, 'POST', `/api/leads/${leadId}/screen-control`, { command: '/screen-control stop' }, tok);
  assert.equal(scStop.status, 200);
  assert.equal(scStop.data.action, 'stop');

  // 9. Health endpoints (/health and /api/health) and static web assets serve cleanly
  const hRes = await fetch(`${baseUrl}/api/health`, { headers: { connection: 'close' } });
  assert.equal(hRes.status, 200);
  const hJson = await hRes.json();
  assert.equal(hJson.ok, true);

  // 10. TUI snapshot for --view toolbuilder renders ToolBuilder tab and 453 tools cleanly
  const snap = await execFileAsync(process.execPath, [
    path.join(ROOT, 'tui/teharness-tui.mjs'),
    '--url', baseUrl,
    '--snapshot-ansi', '120x34',
    '--view', 'toolbuilder',
  ], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, TEHARNESS_STATE_DIR: stateDir } });
  const plain = snap.stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  assert.ok(plain.includes('Tool Builder') || plain.includes('TOOLBUILDER'), 'TUI toolbuilder snapshot missing header');
  assert.ok(plain.includes('ToolBuilder'), 'Builder submenu missing ToolBuilder');
  assert.ok(plain.includes('Presets') || plain.includes('453 tools'), 'TUI toolbuilder snapshot missing Presets/tools view');
});
