import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { extractLeadChangelogEntries, summarizeLeadChangelog } from '../server/lib/lead-changelog.mjs';
import { buildHpccSlots } from '../server/lib/managed-instances.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { formatDurationSec, parseMaxContinuations, parseTurnTimeoutSec } from '../server/lib/turn-defaults.mjs';
import { loadTui } from './ui-vm.mjs';

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test('lead-changelog extracts newest-first turn activity, edited files, commands, and scrubs secrets', () => {
  const lead = {
    id: 'lead-alpha',
    name: 'Alpha Lead',
    provider: 'claude',
    modelShort: 'Sonnet',
    status: 'working',
    diffs: [{ file: 'server/app.mjs', added: 4, removed: 1, hunk: '@@ -1,1 +1,4 @@\n+ok' }],
    messages: [
      { id: 'u1', role: 'user', at: '2026-12-26T20:00:00Z', text: 'Ship the parser fix and verify tests' },
      {
        id: 'a1',
        role: 'assistant',
        at: '2026-12-26T20:00:05Z',
        completedAt: '2026-12-26T20:01:00Z',
        elapsedSec: 55,
        text: 'Sure!\n### Fixed parser edge case\n- Updated `server/lib/parser.mjs` to handle empty blocks\n- Verified token ' + ['sk', 'ant', 'api03', 'SYNTHETICTEST012345678901'].join('-') + ' is scrubbed\n- All 12 unit tests pass',
        toolCallCount: 3,
        toolEvents: [
          { name: 'call_mcp_tool', status: 'done', input: JSON.stringify({ ServerName: 'tesolo', ToolName: 'edit_file', Arguments: { path: 'server/lib/parser.mjs' } }) },
          { name: 'run_command', status: 'done', input: JSON.stringify({ CommandLine: 'node --test tests/parser.mjs' }), output: 'exit_code: 0' },
          { name: 'call_mcp_tool', status: 'done', input: JSON.stringify({ ServerName: 'knowledge', ToolName: 'project_update', Arguments: {} }) },
        ],
      },
      { id: 'u2', role: 'user', at: '2026-12-26T20:05:00Z', text: 'Now audit benchmarks' },
      {
        id: 'a2',
        role: 'assistant',
        at: '2026-12-26T20:05:02Z',
        streaming: true,
        text: '',
        statusLine: 'Running benchmark verification',
        toolEvents: [
          { name: 'edit_file', status: 'running', input: JSON.stringify({ Path: '/repo/bench/run.py' }) },
        ],
      },
    ],
  };

  const entries = extractLeadChangelogEntries(lead);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].id, 'a2');
  assert.equal(entries[0].status, 'working');
  assert.match(entries[0].title, /Editing bench\/run\.py/);
  assert.deepEqual(entries[0].files, ['bench/run.py']);

  assert.equal(entries[1].id, 'a1');
  assert.equal(entries[1].status, 'done');
  assert.equal(entries[1].title, 'Fixed parser edge case');
  assert.equal(entries[1].trigger, 'Ship the parser fix and verify tests');
  assert.deepEqual(entries[1].files, ['lib/parser.mjs']);
  assert.equal(entries[1].commands.length, 1);
  assert.match(entries[1].toolSummary, /Edited 1 file/);
  assert.match(entries[1].toolSummary, /1 cmd/);
  assert.match(entries[1].toolSummary, /knowledge ×1/);
  assert.ok(!JSON.stringify(entries).includes('SYNTHETICTEST012345678901'), 'secrets must be scrubbed');

  const summary = summarizeLeadChangelog(lead);
  assert.equal(summary.count, 2);
  assert.equal(summary.latestStatus, 'working');
  assert.equal(summary.recentFilesCount, 2);
  assert.equal(summary.diffCount, 1);
});

test('buildHpccSlots keeps RUNNING GPUs on HPCC 1..2 and appends PENDING SLURM queue as HPCC Q1..QN', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpcc-q-'));
  const cfgPath = path.join(tmpDir, 'hpcc.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    host: 'cluster.example.test',
    max_gpus: 2,
    gpu_label: 'RTX 6000 Ada',
    gpu_vram_gb: 48,
    mem_gb: 140,
    default_model: 'qwen-4-32b',
    models: { 'qwen-4-32b': { model_id: 'qwen-4-32b', slots: 48, ctx: 110000 } },
  }));
  if (process.platform !== 'win32') fs.chmodSync(cfgPath, 0o600);
  const env = { ...process.env, TEGPU_HPCC_CONFIG: cfgPath };
  const leads = [
    { id: 'lead-t', name: 'Trader Lead', status: 'ready', messages: [{ role: 'assistant', text: 'Submitted batch job 33715672 and 33717078' }] },
    { id: 'lead-c', name: 'Cache Lead', status: 'working', messages: [{ role: 'assistant', text: 'Submitted batch job 33715301' }] },
  ];
  const slurmJobs = [
    { job_id: '33717078', name: 'train-q1', state: 'PENDING', elapsed: '0:00', gres: 'gpu:ada6000:1', reason: '(AssocGrpGRES)', nice: 0 },
    { job_id: '33717079', name: 'train-q2', state: 'PENDING', elapsed: '0:00', gres: 'gpu:ada6000:1', reason: '(Dependency)', nice: 0 },
    { job_id: '33715672', name: 'train-run', state: 'RUNNING', elapsed: '50:00', gres: 'gpu:ada6000:1', reason: 'gpu09', nice: 0 },
    { job_id: '33715301', name: 'cache-run', state: 'RUNNING', elapsed: '1:05:00', gres: 'gpu:ada6000:1', reason: 'gpu09', nice: 150 },
  ];

  const slots = buildHpccSlots([], [], { env, slurmJobs, leads });
  assert.equal(slots.length, 4);
  assert.equal(slots[0].label, 'HPCC 1');
  assert.equal(slots[0].queued, false);
  assert.equal(slots[0].slurmJobId, '33715672');
  assert.equal(slots[0].launchedByLead?.id, 'lead-t');
  assert.equal(slots[1].label, 'HPCC 2');
  assert.equal(slots[1].queued, false);
  assert.equal(slots[1].slurmJobId, '33715301');
  assert.equal(slots[1].launchedByLead?.id, 'lead-c');
  assert.equal(slots[2].label, 'HPCC Q1');
  assert.equal(slots[2].queued, true);
  assert.equal(slots[2].status, 'pending');
  assert.equal(slots[2].launchable, false);
  assert.equal(slots[2].slurmJobId, '33717078');
  assert.equal(slots[2].launchedByLead?.id, 'lead-t');
  assert.match(slots[2].jobStatus, /pending \(AssocGrpGRES\)/i);
  assert.equal(slots[3].label, 'HPCC Q2');
  assert.equal(slots[3].queued, true);
  assert.equal(slots[3].slurmJobId, '33717079');
  assert.match(slots[3].jobStatus, /pending \(Dependency\)/i);

  const partialSlots = buildHpccSlots([], [], {
    env,
    slurmJobs: [slurmJobs[0], slurmJobs[2]],
    leads,
  });
  assert.equal(partialSlots.length, 3);
  assert.equal(partialSlots[0].slurmJobId, '33715672');
  assert.equal(partialSlots[1].label, 'HPCC 2');
  assert.equal(partialSlots[1].status, 'off');
  assert.equal(partialSlots[1].launchable, true);
  assert.equal(partialSlots[2].label, 'HPCC Q1');
  assert.equal(partialSlots[2].queued, true);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('server exposes changelogSummary on /api/state and full GET /api/leads/:id/changelog', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-changelog-srv-'));
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'preview',
    attachLeadConnectors: false,
    desktopLeaseHeartbeat: false,
    modelServerIntervalMs: 600_000,
    localLlmUrl: 'http://127.0.0.1:1',
  });
  const { url } = await srv.listen();
  try {
    const tokenFile = fs.readdirSync(stateDir).find((f) => f.includes('token'));
    const tok = tokenFile ? fs.readFileSync(path.join(stateDir, tokenFile), 'utf8').trim() : '';
    const authHeaders = tok ? { Authorization: `Bearer ${tok}` } : {};

    const stRes = await fetch(`${url}/api/state`, { headers: authHeaders });
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    const leadId = st.leads[0]?.id;
    assert.ok(leadId, 'default lead should exist');

    // Seed persisted lead-history to verify GET /api/leads/:id/changelog reads full history cleanly
    const histDir = path.join(stateDir, 'lead-history');
    fs.mkdirSync(histDir, { recursive: true });
    fs.writeFileSync(path.join(histDir, `${leadId}.json`), JSON.stringify({
      messages: [
        { id: 'u-srv-1', role: 'user', at: '2026-12-26T21:00:00Z', text: 'Implement changelog monitor' },
        {
          id: 'a-srv-1',
          role: 'assistant',
          at: '2026-12-26T21:00:05Z',
          completedAt: '2026-12-26T21:00:40Z',
          elapsedSec: 35,
          text: 'Added lead changelog endpoint and Changes TUI view.\n- Verified API returns newest-first entries',
          toolCallCount: 2,
          toolEvents: [
            { name: 'write_file', status: 'done', input: JSON.stringify({ Path: 'server/lib/lead-changelog.mjs' }) },
          ],
        },
      ],
    }));

    const clRes = await fetch(`${url}/api/leads/${encodeURIComponent(leadId)}/changelog?limit=20`, { headers: authHeaders });
    assert.equal(clRes.status, 200);
    const cl = await clRes.json();
    assert.equal(cl.ok, true);
    assert.equal(cl.leadId, leadId);
    assert.ok(cl.entries.length >= 1);
    const hit = cl.entries.find((e) => e.title === 'Added lead changelog endpoint and Changes TUI view.');
    assert.ok(hit, 'seeded history changelog entry must be returned');
    assert.deepEqual(hit.files, ['lib/lead-changelog.mjs']);

    const st2 = await (await fetch(`${url}/api/state`, { headers: authHeaders })).json();
    const l2 = st2.leads.find((l) => l.id === leadId);
    assert.ok(l2.changelogSummary && typeof l2.changelogSummary === 'object', 'publicLead must expose changelogSummary');

    const miss = await fetch(`${url}/api/leads/lead-does-not-exist/changelog`, { headers: authHeaders });
    assert.equal(miss.status, 404);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('TUI Changes tab always lists all leads first, navigates into Changelogs (default) and Diffs (secondary), and Esc returns', async () => {
  const mockChangelogs = {
    'lead-a': [
      { id: 'a1', kind: 'turn', at: '2026-12-26T21:10:30Z', elapsedSec: 30, status: 'done', model: 'Sonnet', trigger: 'Verify kernel proofs', title: 'Verified 25 theorems with zero axiom leaks.', highlights: ['Zero private leaks', 'All SHA256SUMS OK'], files: ['proofs/Theorem.lean'], commands: [{ text: 'leanchecker Theorem', failed: false }], toolCallCount: 4, toolSummary: 'Edited 1 file · 2 cmds' },
    ],
    'lead-b': [
      { id: 'a2', kind: 'turn', at: '2026-12-26T21:12:45Z', elapsedSec: 45, status: 'done', model: 'Codex', trigger: 'Add Changes tab', title: 'Shipped Changes view with Changelogs primary.', highlights: ['Renamed Diffs tab to Changes', 'All leads listed first'], files: ['tui/teharness-tui.mjs', 'server/lib/lead-changelog.mjs'], commands: [{ text: 'node --test', failed: false }], toolCallCount: 6, toolSummary: 'Edited 2 files · 1 cmd' },
    ],
  };

  const tui = loadTui({
    fetch: async (reqUrl) => {
      const u = String(reqUrl || '');
      const m = u.match(/\/api\/leads\/([^/]+)\/changelog/);
      if (m) {
        const lid = decodeURIComponent(m[1]);
        return Response.json({ ok: true, leadId: lid, total: (mockChangelogs[lid] || []).length, entries: mockChangelogs[lid] || [] });
      }
      return Response.json({ ok: true, items: [] });
    },
    createAwayView: () => ({ banner: null, dismiss() { return false; }, scroll() { return false; }, saveExit() {} }),
    globals: {
      setInterval: () => ({ unref() {} }), setTimeout: () => ({ unref() {} }), clearTimeout() {},
      formatDurationSec, parseMaxContinuations, parseTurnTimeoutSec,
    },
  });

  tui.ui.connected = true;
  tui.ui.server = {
    activeLeadId: 'lead-a',
    sideLeadIds: [],
    execMode: 'preview',
    workspaces: [{ id: 'ws-1', name: 'Workspace', path: '/tmp/ws' }],
    providers: { claude: { id: 'claude', name: 'Claude', short: 'CLD' }, codex: { id: 'codex', name: 'Codex', short: 'CDX' } },
    computers: [{ id: 'local', name: 'This computer', status: 'online' }],
    activationLayer: { preset: 'auto', enabled: true },
    leads: [
      {
        id: 'lead-a', name: 'Research Alpha', provider: 'claude', model: 'claude-sonnet', modelShort: 'Sonnet', status: 'working', mode: 'ACT', branch: 'main',
        workspaceId: 'ws-1', workspace: '/tmp/ws', workers: [], diffs: [], asks: [],
        messages: [{ id: 'u1', role: 'user', text: 'Verify kernel proofs' }, { id: 'a1', role: 'assistant', text: 'Verified 25 theorems with zero axiom leaks.' }],
        changelogSummary: { count: 3, latestAt: '2026-12-26T21:10:30Z', latestTitle: 'Verified 25 theorems with zero axiom leaks.', latestStatus: 'done', latestActions: '2 cmds', recentFilesCount: 1, diffCount: 0 },
      },
      {
        id: 'lead-b', name: 'Builder Beta', provider: 'codex', model: 'gpt-5', modelShort: 'Codex', status: 'ready', mode: 'ACT', branch: 'feat/changes',
        workspaceId: 'ws-1', workspace: '/tmp/ws', workers: [],
        diffs: [{ file: 'server/lib/demo.mjs', added: 3, removed: 1, hunk: '@@ -1,1 +1,3 @@\n-old\n+new\n+line2' }],
        asks: [],
        messages: [{ id: 'u2', role: 'user', text: 'Add Changes tab' }, { id: 'a2', role: 'assistant', text: 'Shipped Changes view with Changelogs primary.' }],
        changelogSummary: { count: 2, latestAt: '2026-12-26T21:12:45Z', latestTitle: 'Shipped Changes view with Changelogs primary.', latestStatus: 'done', latestActions: 'Edited 2 files', recentFilesCount: 2, diffCount: 1 },
      },
    ],
  };

  // Press Alt+3 to open Changes tab
  tui.handleKey('3', { name: '3', meta: true });
  await settle();
  const s1 = tui.buildFrame(120, 36).map(tui.stripAnsi).join('\n');
  assert.match(s1, /\bChanges\b/, 'Top tab bar must show Changes instead of Diffs');
  assert.ok(!/\bDiffs\b/.test(s1.split(/\r?\n/)[0]), 'Top tab bar must not say Diffs');
  assert.match(s1, /CHANGES — ALL LEADS \(2\)/, 'Opening Changes must always list all leads first');
  assert.match(s1, /Research Alpha/, 'Leads list must include Research Alpha');
  assert.match(s1, /Builder Beta/, 'Leads list must include Builder Beta');
  assert.match(s1, /Verified 25 theorems/, 'Leads list must show latest changelog headline');

  // Down to Builder Beta, then Enter to open Lead Changes view (Changelogs primary!)
  tui.handleKey('', { name: 'down' });
  tui.handleKey('', { name: 'return' });
  await settle();
  const s2 = tui.buildFrame(120, 36).map(tui.stripAnsi).join('\n');
  assert.match(s2, /CHANGES › Builder Beta/, 'Entering lead must open Lead Changes view');
  assert.match(s2, /\[1\] Changelogs/, 'Changelogs sub-tab must be present');
  assert.match(s2, /\[2\] Diffs \(1\)/, 'Diffs sub-tab must be present');
  assert.match(s2, /CHANGELOG TIMELINE/, 'Changelogs must be the default primary sub-tab');
  assert.match(s2, /Shipped Changes view with Changelogs primary/, 'Lead changelog headline must render');
  assert.match(s2, /tui\/teharness-tui\.mjs/, 'Touched files must show in Entry Details');

  // Tab switches cleanly to secondary Diffs sub-tab for the navigated lead
  tui.handleKey('', { name: 'tab' });
  await settle();
  const s3 = tui.buildFrame(120, 36).map(tui.stripAnsi).join('\n');
  assert.match(s3, /WORKTREE DIFFS|DIFFS \(1\)/, 'Tab must switch to Diffs sub-view');
  assert.match(s3, /demo\.mjs/, 'Diffs sub-view must show the navigated lead diff file');

  // Esc pops back to All Leads list
  tui.handleKey('', { name: 'escape' });
  await settle();
  const s4 = tui.buildFrame(120, 36).map(tui.stripAnsi).join('\n');
  assert.match(s4, /CHANGES — ALL LEADS \(2\)/, 'Esc must return to All Leads list');
});
