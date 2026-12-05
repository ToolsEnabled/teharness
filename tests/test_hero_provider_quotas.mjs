// Regression tests: CONNECTED MINDS & LEADS on Hero must reflect real TELogins
// account quotas instead of staying null ("—") when harness-state.json holds null.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TUI = path.join(ROOT, 'tui/teharness-tui.mjs');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function reqJson(baseUrl, pathname, method = 'GET', body = null) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

function renderHeroPlain(url, size = '142x36', theme = 'dark') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TUI, '--url', url, '--snapshot-ansi', size, '--view', 'hero', '--theme', theme], {
      cwd: ROOT,
      env: { ...process.env, TZ: 'UTC', NO_COLOR: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('TUI snapshot timed out')); }, 20000);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !out) reject(new Error(`TUI snapshot failed (${code}): ${err.trim()}`));
      else resolve(out.replace(/\x1b\[[0-9;]*m/g, ''));
    });
  });
}

test('providerQuotaRemainingPct aggregates real catalog readings, ignores disabled/placeholder/unavailable, and stays null when unknown', (t) => {
  const stateDir = mkTmp('teharness-prov-quota-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = createLocalTeloginsStore({ stateDir, detectLocal: false });
  const set = (body) => assert.equal(store.applyMutation(body).ok, true);

  for (const id of ['acc-antigravity-local', 'acc-codex-local', 'acc-grok-local', 'acc-claude-local']) {
    set({ action: 'update', id, enabled: false, catalog: { status: 'unavailable', placeholder: true } });
  }
  const base = { action: 'upsert', authKind: 'local-cli' };

  // Antigravity: 4 enabled accounts with 7d windows -> mean (9.4 + 42.5 + 86.6 + 92.2)/4 = 57.675 -> 58
  set({ ...base, provider: 'antigravity', id: 'tl-agy-1', catalog: { status: 'ready', remainingPct: 9.4, windows: { sevenDay: { remainingPct: 9.4 } } } });
  set({ ...base, provider: 'antigravity', id: 'tl-agy-2', catalog: { status: 'ready', remainingPct: 42.5, windows: { sevenDay: { remainingPct: 42.5 } } } });
  set({ ...base, provider: 'antigravity', id: 'tl-agy-3', catalog: { status: 'ready', remainingPct: 86.6, windows: { sevenDay: { remainingPct: 86.6 } } } });
  set({ ...base, provider: 'antigravity', id: 'tl-agy-4', catalog: { status: 'ready', remainingPct: 92.2, windows: { sevenDay: { remainingPct: 92.2 } } } });

  // Codex: 5 enabled accounts all status=limited -> 0% usable right now (stale 7d windows never mask active limits)
  set({ ...base, provider: 'codex', id: 'tl-cdx-1', catalog: { status: 'limited', remainingPct: 0, windows: { sevenDay: { remainingPct: 0 } } } });
  set({ ...base, provider: 'codex', id: 'tl-cdx-2', catalog: { status: 'limited', remainingPct: 0, windows: { sevenDay: { remainingPct: 0 } } } });
  set({ ...base, provider: 'codex', id: 'tl-cdx-3', catalog: { status: 'limited', remainingPct: 0, windows: { sevenDay: { remainingPct: 0 } } } });
  set({ ...base, provider: 'codex', id: 'tl-cdx-4', catalog: { status: 'limited', remainingPct: 0, windows: { fiveHour: { remainingPct: 0 }, sevenDay: { remainingPct: 20 } } } });
  set({ ...base, provider: 'codex', id: 'tl-cdx-5', catalog: { status: 'limited', remainingPct: 0, windows: { fiveHour: { remainingPct: 0 }, sevenDay: { remainingPct: 82 } } } });

  // Claude: 3 enabled (ready bottleneck min(18, 81)=18, limited 0, limited 0 -> 6%) + 1 disabled (15, excluded) + 1 unavailable (90, excluded)
  set({ ...base, provider: 'claude', id: 'tl-cld-1', catalog: { status: 'ready', remainingPct: 18, windows: { fiveHour: { remainingPct: 18 }, sevenDay: { remainingPct: 81 } } } });
  set({ ...base, provider: 'claude', id: 'tl-cld-2', catalog: { status: 'limited', remainingPct: 0, windows: { fiveHour: { remainingPct: 100 }, sevenDay: { remainingPct: 0 } } } });
  set({ ...base, provider: 'claude', id: 'tl-cld-3', catalog: { status: 'limited', remainingPct: 0, windows: { sevenDay: { remainingPct: 0 } } } });
  set({ ...base, provider: 'claude', id: 'tl-cld-off', enabled: false, catalog: { status: 'ready', remainingPct: 15, windows: { sevenDay: { remainingPct: 15 } } } });
  set({ ...base, provider: 'claude', id: 'tl-cld-unavail', catalog: { status: 'unavailable', remainingPct: 90 } });

  // Grok: 1 enabled at 0%, 1 disabled at 68% -> 0 while disabled, 34 once enabled
  set({ ...base, provider: 'grok', id: 'tl-grk-biz', catalog: { status: 'limited', remainingPct: 0, windows: { sevenDay: { remainingPct: 0 } } } });
  set({ ...base, provider: 'grok', id: 'tl-grk-pers', enabled: false, catalog: { status: 'ready', remainingPct: 68, windows: { sevenDay: { remainingPct: 68 } } } });

  assert.equal(store.providerQuotaRemainingPct('antigravity', { liveOnly: true }), 58);
  assert.equal(store.providerQuotaRemainingPct('codex', { liveOnly: true }), 0);
  assert.equal(store.providerQuotaRemainingPct('claude', { liveOnly: true }), 6);
  assert.equal(store.providerQuotaRemainingPct('grok', { liveOnly: true }), 0);
  assert.equal(store.providerQuotaRemainingPct('ollama', { liveOnly: true }), null);

  // Runtime limit on a ready catalog account drops its contribution to 0 immediately
  store.markAccountLimited('tl-cld-1', { untilIso: '2099-01-01T00:00:00Z', reason: '5h limit hit', nowMs: Date.parse('2026-12-03T07:00:00Z') });
  assert.equal(store.providerQuotaRemainingPct('claude', { liveOnly: true }), 0);

  // A fresh catalog reading with observedAt > limitedMarkedAt clears the stale runtime limit
  set({
    ...base,
    provider: 'claude',
    id: 'tl-cld-1',
    catalog: {
      status: 'ready',
      remainingPct: 45,
      observedAt: '2026-12-03T07:30:00Z',
      windows: { fiveHour: { remainingPct: 45 }, sevenDay: { remainingPct: 81 } },
    },
  });
  assert.equal(store.providerQuotaRemainingPct('claude', { liveOnly: true }), 15);

  // Enabling the second Grok account updates pool average immediately
  set({ action: 'update', id: 'tl-grk-pers', enabled: true });
  assert.equal(store.providerQuotaRemainingPct('grok', { liveOnly: true }), 34);

  // Disabling all Grok accounts returns null (no fake bar)
  set({ action: 'update', id: 'tl-grk-biz', enabled: false });
  set({ action: 'update', id: 'tl-grk-pers', enabled: false });
  assert.equal(store.providerQuotaRemainingPct('grok', { liveOnly: true }), null);

  // Limited catalog account without numeric reading reports 0% (explicitly exhausted)
  set({ ...base, provider: 'grok', id: 'tl-grk-unknown-lim', catalog: { status: 'limited', resetAt: '2099-01-01T00:00:00Z' } });
  assert.equal(store.providerQuotaRemainingPct('grok', { liveOnly: true }), 0);

  // Ready catalog account with no numeric reading stays null (never fabricated)
  set({ action: 'update', id: 'tl-grk-unknown-lim', enabled: false });
  set({ ...base, provider: 'grok', id: 'tl-grk-unknown-ready', catalog: { status: 'ready' } });
  assert.equal(store.providerQuotaRemainingPct('grok', { liveOnly: true }), null);

  // Catalog without windows falls back to remainingPct
  set({ ...base, provider: 'grok', id: 'tl-grk-overall', catalog: { status: 'ready', remainingPct: 63 } });
  assert.equal(store.providerQuotaRemainingPct('grok', { liveOnly: true }), 63);
});

test('non-catalog local CLIs in live-cli mode report null when not detected and 0 when rate-limited', (t) => {
  const stateDir = mkTmp('teharness-local-quota-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const store = createLocalTeloginsStore({
    stateDir,
    computerExists: (id) => id === 'local' || id === 'remote-missing',
    remoteCliInstalled: () => false,
  });

  // Disable local default and attach a remote CLI account whose binary is not installed.
  assert.equal(store.applyMutation({ action: 'update', id: 'acc-claude-local', enabled: false }).ok, true);
  assert.equal(store.applyMutation({
    action: 'upsert',
    id: 'acc-claude-remote',
    provider: 'claude',
    authKind: 'local-cli',
    computerId: 'remote-missing',
    quotaRemainingPct: 54,
  }).ok, true);
  assert.equal(store.providerQuotaRemainingPct('claude', { liveOnly: true }), null);
  assert.equal(store.providerQuotaRemainingPct('claude', { liveOnly: false }), 54);

  // Rate-limiting drops effective quota to 0 immediately
  store.markAccountLimited('acc-claude-remote', { untilIso: '2099-01-01T00:00:00Z', reason: 'quota' });
  assert.equal(store.providerQuotaRemainingPct('claude', { liveOnly: true }), 0);
  assert.equal(store.providerQuotaRemainingPct('claude', { liveOnly: false }), 0);
});

test('live-cli hub syncs real TELogins quotas into /api/state providers and renders them in Hero CONNECTED MINDS & LEADS', { timeout: 30000 }, async (t) => {
  const stateDir = mkTmp('teharness-hero-quotas-e2e-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  // Seed persisted harness-state.json with null provider quotas (exact production regression state)
  fs.writeFileSync(path.join(stateDir, 'harness-state.json'), JSON.stringify({
    version: '0.1.0',
    execMode: 'live-cli',
    providers: {
      antigravity: { id: 'antigravity', name: 'Antigravity', short: 'AGY', connected: true, quotaRemainingPct: null },
      codex: { id: 'codex', name: 'OpenAI Codex', short: 'CDX', connected: true, quotaRemainingPct: null },
      grok: { id: 'grok', name: 'xAI Grok', short: 'GRK', connected: true, quotaRemainingPct: null },
      claude: { id: 'claude', name: 'Claude Code', short: 'CLD', connected: true, quotaRemainingPct: null },
      ollama: { id: 'ollama', name: 'BYO Local / Ollama', short: 'OLL', connected: false, quotaRemainingPct: null },
      teci: { id: 'teci', name: 'TECI + Harness', short: 'TECI', connected: true, quotaRemainingPct: 99 },
    },
    leads: [],
  }));

  const hub = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    apiUrl: 'http://127.0.0.1:9/api/v1/teci',
    localLlmUrl: 'http://127.0.0.1:0',
    probeVersionsOnStart: false,
    fleetHub: { enabled: false },
  });
  try {
    const { url } = await hub.listen();
    for (const id of ['acc-antigravity-local', 'acc-codex-local', 'acc-grok-local', 'acc-claude-local']) {
      const r = await reqJson(url, '/api/telogins', 'POST', { action: 'update', id, enabled: false, catalog: { status: 'unavailable', placeholder: true } });
      assert.equal(r.status, 200);
    }
    // Enable TECI API so TECI shows live quota; when disabled in live-cli mode it stays null.
    const teciOffSt = (await reqJson(url, '/api/state')).json;
    assert.equal(teciOffSt.providers.teci.quotaRemainingPct, null);
    const teciOnRes = await reqJson(url, '/api/telogins', 'POST', { action: 'set_teci_api', enabled: true });
    assert.equal(teciOnRes.status, 200);

    const upserts = [
      { provider: 'antigravity', id: 'tl-agy-a', catalog: { status: 'ready', remainingPct: 40, windows: { sevenDay: { remainingPct: 40 } } } },
      { provider: 'antigravity', id: 'tl-agy-b', catalog: { status: 'ready', remainingPct: 80, windows: { sevenDay: { remainingPct: 80 } } } },
      { provider: 'codex', id: 'tl-cdx-a', catalog: { status: 'limited', remainingPct: 0, windows: { fiveHour: { remainingPct: 0 }, sevenDay: { remainingPct: 24 } } } },
      { provider: 'grok', id: 'tl-grk-a', catalog: { status: 'limited', remainingPct: 0, windows: { sevenDay: { remainingPct: 0 } } } },
      { provider: 'claude', id: 'tl-cld-a', catalog: { status: 'ready', remainingPct: 18, windows: { fiveHour: { remainingPct: 18 }, sevenDay: { remainingPct: 72 } } } },
    ];
    for (const u of upserts) {
      const r = await reqJson(url, '/api/telogins', 'POST', { action: 'upsert', authKind: 'local-cli', ...u });
      assert.equal(r.status, 200);
    }

    const st = (await reqJson(url, '/api/state')).json;
    assert.equal(st.providers.antigravity.quotaRemainingPct, 60);
    assert.equal(st.providers.codex.quotaRemainingPct, 0);
    assert.equal(st.providers.grok.quotaRemainingPct, 0);
    assert.equal(st.providers.claude.quotaRemainingPct, 18);
    assert.equal(st.providers.teci.quotaRemainingPct, 99);

    const heroPlain = await renderHeroPlain(url, '142x36', 'dark');
    assert.match(heroPlain, /CONNECTED MINDS & LEADS/);
    assert.match(heroPlain, /AGY\s+Antigravity\s+.*█.*60%/);
    assert.match(heroPlain, /CDX\s+OpenAI Codex\s+.*0%/);
    assert.match(heroPlain, /GRK\s+xAI Grok\s+.*0%/);
    assert.match(heroPlain, /CLD\s+Claude Code\s+.*█.*18%/);
    assert.match(heroPlain, /TECI\s+TECI \+ Harness\s+.*█.*99%/);
  } finally {
    await hub.close?.();
  }
});
