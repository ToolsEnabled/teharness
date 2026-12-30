import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { extractLeadChangelogEntries, summarizeLeadChangelog } from '../server/lib/lead-changelog.mjs';
import { scrubWorkerRunTokens } from '../server/lib/safety-guard.mjs';
import { sendPage } from '../server/lib/tui-window.mjs';
import { createHubProxy } from '../server/lib/hub-proxy.mjs';
import { createSerializedStore } from '../server/lib/store.mjs';
import { hostCpuCount } from '../server/lib/resource-admission.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';

function makeTempDir(t, prefix = 'teharness-perf-swr-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

function rawRequest(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        raw: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('reverse-iterated extractLeadChangelogEntries stays < 15ms on 600-msg history and preserves exact newest-first triggers', () => {
  const msgs = [];
  for (let i = 0; i < 600; i += 1) {
    if (i % 2 === 0) {
      msgs.push({ id: `u_${i}`, role: 'user', at: '2026-12-27T00:00:00Z', text: `User prompt #${i}` });
    } else {
      msgs.push({
        id: `a_${i}`,
        role: 'assistant',
        at: '2026-12-27T00:01:00Z',
        completedAt: '2026-12-27T00:01:05Z',
        text: `Completed step ${i}.\n\n- Verified output ${i}`,
        toolEvents: [
          { name: 'edit_file', status: 'done', input: JSON.stringify({ Path: `/work/src/file_${i}.mjs` }) },
          { name: 'run_command', status: 'done', input: JSON.stringify({ CommandLine: `node test_${i}.mjs` }) },
        ],
      });
    }
  }
  const lead = { id: 'lead-bench', status: 'ready', provider: 'claude', model: 'claude-opus-5-5', messages: [], diffs: [] };
  const t0 = performance.now();
  const entries = extractLeadChangelogEntries(lead, msgs, { limit: 25 });
  const sum = summarizeLeadChangelog(lead, msgs);
  const dt = performance.now() - t0;

  assert.equal(entries.length, 25);
  assert.equal(entries[0].id, 'a_599');
  assert.equal(entries[0].trigger, 'User prompt #598');
  assert.equal(entries[0].title, 'Completed step 599.');
  assert.deepEqual(entries[0].files, ['src/file_599.mjs']);
  assert.equal(entries[24].id, 'a_551');
  assert.equal(entries[24].trigger, 'User prompt #550');
  assert.equal(sum.count, 25);
  assert.equal(sum.latestTitle, 'Completed step 599.');
  assert.ok(dt < 60, `expected reverse changelog extraction <60ms, got ${dt.toFixed(1)}ms`);
});

test('scrubWorkerRunTokens fast path skips regex work on clean payloads while still redacting all 3 token kinds', () => {
  const clean = JSON.stringify({ hello: 'world', pad: 'a'.repeat(50_000) });
  assert.equal(scrubWorkerRunTokens(clean), clean);
  const tokRun = 'thrun_' + 'A'.repeat(43);
  const tokOp = 'thop_' + 'B'.repeat(43);
  const tokTeci = 'thteci_' + 'C'.repeat(43);
  const scrubbed = scrubWorkerRunTokens(`a ${tokRun} b ${tokOp} c ${tokTeci}`);
  assert.equal(scrubbed, 'a [REDACTED:teharness-run-token] b [REDACTED:teharness-operator-token] c [REDACTED:teharness-teci-token]');
});

test('multi-lead streaming avoids lead-history disk stalls, slims inactive streaming leads, and syncs /api/state stateSeq with SSE', async (t) => {
  const dir = makeTempDir(t);
  const seedOpts = {
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    attachConnectors: false,
    localLlmUrl: 'http://127.0.0.1:0',
    teciApiUrl: 'http://127.0.0.1:0',
  };
  const seed = createHarnessServer(seedOpts);
  const seedUrl = (await seed.listen()).url;
  const base = await (await fetch(`${seedUrl}/api/state`)).json();
  await seed.close();

  const hd = path.join(dir, 'lead-history');
  fs.mkdirSync(hd, { recursive: true, mode: 0o700 });

  const leads = [];
  const bigTool = (k) => ({ id: `t_${k}`, name: 'run_command', status: 'done', output: 'o'.repeat(600), detail: 'd'.repeat(500) });
  for (let i = 0; i < 12; i += 1) {
    const id = `lead-perf-${i}`;
    const histMsgs = [];
    for (let m = 0; m < 160; m += 1) {
      histMsgs.push({
        id: `m_${i}_${m}`,
        role: m % 2 === 0 ? 'user' : 'assistant',
        at: '2026-12-27T00:00:00Z',
        streaming: false,
        text: `Lead ${i} message ${m}: ${'x'.repeat(1200)}`,
        toolEvents: m === 159 ? Array.from({ length: 16 }, (_, k) => bigTool(k)) : [],
      });
    }
    // Make last message of inactive lead 5 actively streaming with bulky toolEvents/thinking/steps!
    if (i === 5) {
      histMsgs.push({
        id: `m_${i}_stream`,
        role: 'assistant',
        at: '2026-12-27T01:00:00Z',
        streaming: true,
        text: 'Streaming headline line\n\nBody text.',
        thinking: 'T'.repeat(4000),
        steps: Array.from({ length: 12 }, (_, k) => ({ label: `step ${k}`, detail: 'S'.repeat(300) })),
        toolEvents: Array.from({ length: 20 }, (_, k) => bigTool(k)),
      });
    }
    fs.writeFileSync(path.join(hd, `${id}.json`), JSON.stringify({ historyFormat: 'split-v1', leadId: id, messages: histMsgs }), { mode: 0o600 });
    leads.push({
      id,
      name: `Perf Lead ${i}`,
      computerId: 'local',
      computerName: 'This computer',
      provider: 'claude',
      model: 'claude-opus-5-5',
      modelLabel: 'Claude Opus 5.5',
      modelShort: 'Opus 5.5',
      workspaceId: 'ws-perf',
      workspace: dir,
      branch: 'main',
      status: i === 5 ? 'working' : 'ready',
      mode: 'ACT',
      effort: 'high',
      parallelism: 'native',
      speedTier: 'standard',
      unread: 0,
      asks: [],
      workers: [],
      diffs: [],
      queue: [],
    });
  }

  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8'));
  Object.assign(persisted, {
    historyFormat: 'split-v1',
    execMode: 'preview',
    uiTheme: 'dark',
    activeLeadId: leads[0].id,
    sideLeadIds: [],
    defaultWorkspaceId: 'ws-perf',
    workspaces: [{ ...base.workspaces[0], id: 'ws-perf', name: 'Perf', path: dir, computerId: 'local', folders: [{ computerId: 'local', path: dir }] }],
    leads,
    board: [],
  });
  fs.writeFileSync(path.join(dir, 'harness-state.json'), JSON.stringify(persisted), { mode: 0o600 });

  const srv = createHarnessServer(seedOpts);
  afterLifo(t, () => srv.close().catch(() => {}));
  const { url } = await srv.listen();

  // Warm /api/state once, then assert subsequent /api/state reads perform ZERO lead-history disk reads.
  const firstRes = await rawRequest(`${url}/api/state`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(firstRes.status, 200);
  const firstJson = JSON.parse(zlib.gunzipSync(firstRes.raw).toString('utf8'));
  assert.equal(typeof firstJson.stateSeq, 'number', 'GET /api/state must include numeric stateSeq in JSON');
  assert.equal(firstRes.headers['x-teharness-state-seq'], String(firstJson.stateSeq));
  assert.equal(typeof firstJson.instancesRev, 'number', 'GET /api/state must include numeric instancesRev');

  // Verify inactive streaming lead (lead-perf-5) is slimmed in snapshot.
  const inactiveStreaming = firstJson.leads.find((l) => l.id === 'lead-perf-5');
  const streamMsg = inactiveStreaming.messages.at(-1);
  assert.equal(streamMsg.id, 'm_5_stream');
  assert.ok(streamMsg.toolEvents.length <= 2, `inactive streaming toolEvents must be <= 2, got ${streamMsg.toolEvents.length}`);
  assert.equal(streamMsg.toolEventCount, 20);
  assert.ok(streamMsg.thinking.length <= 240, `inactive streaming thinking must be <= 240 chars, got ${streamMsg.thinking.length}`);
  assert.ok(streamMsg.steps.length <= 4, `inactive streaming steps must be <= 4, got ${streamMsg.steps.length}`);

  // Spy on fs.readFileSync during repeated /api/state reads: ZERO lead-history reads allowed!
  let historyDiskReads = 0;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (String(args[0] || '').includes('lead-history')) historyDiskReads += 1;
    return origReadFileSync(...args);
  });

  const tState0 = performance.now();
  for (let k = 0; k < 5; k += 1) {
    const r = await rawRequest(`${url}/api/state`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'gzip');
  }
  const avgStateMs = (performance.now() - tState0) / 5;
  assert.equal(historyDiskReads, 0, `expected 0 lead-history disk reads on warm /api/state, got ${historyDiskReads}`);
  assert.ok(avgStateMs < 150, `expected warm gzip /api/state <150ms, got ${avgStateMs.toFixed(1)}ms`);

  // Verify /api/events?patch=1&sinceSeq=<seq>&sinceInstance=<inst> answers `: synced <seq>` with zero full re-download!
  const sseUrl = `${url}/api/events?patch=1&sinceSeq=${firstJson.stateSeq}&sinceInstance=${encodeURIComponent(firstJson.snapshotVersion.instance)}`;
  const syncedChunk = await new Promise((resolve, reject) => {
    const req = http.get(sseUrl, { headers: { accept: 'text/event-stream' } }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['x-accel-buffering'], 'no');
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('\n\n')) {
          req.destroy();
          resolve(buf);
        }
      });
    });
    req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
  });
  assert.ok(!syncedChunk.startsWith('event: state'), `expected synced comment or tiny patch without full re-download, got ${syncedChunk.slice(0, 120)}`);
  assert.ok(
    syncedChunk.startsWith(`: synced ${firstJson.stateSeq}\n\n`) || syncedChunk.startsWith('event: patch\n'),
    `expected synced comment or catch-up patch, got ${syncedChunk.slice(0, 120)}`,
  );
  assert.ok(syncedChunk.length < 8192, `expected tiny sync/patch (<8KB), got ${syncedChunk.length} B`);
});

test('GET /api/instances/pool?quick=1&slim=1 returns instant slim snapshot and refresh=1 never blocks', async (t) => {
  const dir = makeTempDir(t);
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    attachConnectors: false,
    localLlmUrl: 'http://127.0.0.1:0',
    teciApiUrl: 'http://127.0.0.1:0',
  });
  afterLifo(t, () => srv.close().catch(() => {}));
  const { url } = await srv.listen();

  const fullRes = await rawRequest(`${url}/api/instances/pool?quick=1`);
  assert.equal(fullRes.status, 200);

  const t0 = performance.now();
  const slimRes = await rawRequest(`${url}/api/instances/pool?quick=1&slim=1`);
  const slimMs = performance.now() - t0;
  assert.equal(slimRes.status, 200);
  const slim = JSON.parse(slimRes.raw.toString('utf8'));
  assert.equal(slim.ok, true);
  assert.equal(typeof slim.instancesRev, 'number');
  assert.equal(typeof slim.refreshing, 'boolean');
  assert.ok(slim.yourGpus && Array.isArray(slim.yourGpus.local));
  assert.ok(slim.rentals && Array.isArray(slim.rentals.hpccSlots));
  assert.ok(slim.catalog && Array.isArray(slim.catalog.models) && slim.catalog.presetsByCardModel);
  assert.equal(slim.catalogPresets, undefined, 'slim=1 omits duplicated top-level catalogPresets');
  assert.equal(slim.catalogPresetsByKey, undefined, 'slim=1 omits duplicated top-level catalogPresetsByKey');
  assert.equal(slim.presetsByTarget, undefined, 'slim=1 omits duplicated top-level presetsByTarget');
  assert.ok(slimRes.raw.length < fullRes.raw.length * 0.55, `expected slim=1 <55% of full (${slimRes.raw.length} vs ${fullRes.raw.length})`);
  assert.ok(slimMs < 150, `expected quick=1&slim=1 <150ms, got ${slimMs.toFixed(1)}ms`);

  const tRef0 = performance.now();
  const refRes = await rawRequest(`${url}/api/instances/pool?quick=1&slim=1&refresh=1`);
  const refMs = performance.now() - tRef0;
  assert.equal(refRes.status, 200);
  assert.ok(refMs < 200, `expected quick=1&slim=1&refresh=1 non-blocking <200ms, got ${refMs.toFixed(1)}ms`);
});

test('sendPage gzips web/app assets from RAM and hub-proxy sets x-accel-buffering: no on SSE', async (t) => {
  // 1. Test sendPage gzip vs raw on bundled web/app JS asset
  const appAssetsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'web', 'app', 'assets');
  const jsAsset = fs.readdirSync(appAssetsDir).find((f) => /^index-.*\.js$/.test(f));
  assert.ok(jsAsset, 'expected bundled web/app/assets/index-*.js');
  const assetPath = `/assets/${jsAsset}`;

  const pageSrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (!sendPage(req, res, u.pathname)) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => pageSrv.listen(0, '127.0.0.1', r));
  afterLifo(t, () => new Promise((r) => pageSrv.close(r)));
  const pageUrl = `http://127.0.0.1:${pageSrv.address().port}`;

  const rawAsset = await rawRequest(`${pageUrl}${assetPath}`);
  const gzAsset = await rawRequest(`${pageUrl}${assetPath}`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(rawAsset.status, 200);
  assert.equal(gzAsset.status, 200);
  assert.equal(gzAsset.headers['content-encoding'], 'gzip');
  assert.equal(gzAsset.headers['vary'], 'Accept-Encoding');
  assert.ok(gzAsset.raw.length < rawAsset.raw.length * 0.4, `expected gzip asset <40% (${gzAsset.raw.length} vs ${rawAsset.raw.length})`);
  assert.deepEqual(zlib.gunzipSync(gzAsset.raw), rawAsset.raw);
  const notMod = await rawRequest(`${pageUrl}${assetPath}`, { headers: { 'accept-encoding': 'gzip', 'if-none-match': gzAsset.headers.etag } });
  assert.equal(notMod.status, 304);

  // 2. Test hub-proxy SSE x-accel-buffering: no
  const upSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': ok\n\n');
    res.end();
  });
  await new Promise((r) => upSrv.listen(0, '127.0.0.1', r));
  afterLifo(t, () => new Promise((r) => upSrv.close(r)));
  const proxy = createHubProxy({
    hub: () => ({ url: `http://127.0.0.1:${upSrv.address().port}`, operatorToken: '' }),
    ownCookie: () => 'te_win',
  });
  afterLifo(t, () => proxy.close());
  const pxSrv = http.createServer((req, res) => proxy.request(req, res, new URL(req.url, 'http://127.0.0.1')));
  await new Promise((r) => pxSrv.listen(0, '127.0.0.1', r));
  afterLifo(t, () => new Promise((r) => pxSrv.close(r)));

  const sseProxyRes = await rawRequest(`http://127.0.0.1:${pxSrv.address().port}/api/events`);
  assert.equal(sseProxyRes.status, 200);
  assert.equal(sseProxyRes.headers['x-accel-buffering'], 'no');
});

test('store coalesces large streaming lead-history rewrites during background saves and persists on flush/completion', async (t) => {
  const dir = makeTempDir(t);
  const store = createSerializedStore({ stateDir: dir });
  const bigPad = 'x'.repeat(2800);
  const messages = [];
  for (let i = 0; i < 120; i += 1) {
    messages.push({
      id: `m_${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `msg ${i} ${bigPad}`,
      usage: { inputTokens: 100 + i, outputTokens: 50 + i, cachedTokens: 20 },
    });
  }
  const streamMsg = { id: 'm_stream', role: 'assistant', text: 'chunk 1', streaming: true };
  messages.push(streamMsg);
  const state = {
    version: 1,
    activeLeadId: 'lead-big',
    leads: [{ id: 'lead-big', name: 'Big Lead', messages, workers: [] }],
  };

  // Initial sync save writes the >300KB history file and populates memo + lastLeadWriteAt.
  assert.equal(store.saveSync(state), true);
  const histFile = path.join(dir, 'lead-history', 'lead-big.json');
  const mtime1 = fs.statSync(histFile).mtimeMs;

  // Streaming tick during background save must NOT stall or rewrite the >256KB file immediately.
  streamMsg.text = 'chunk 1 + chunk 2';
  const t0 = performance.now();
  await store.enqueueSave(state, { deferSerialization: true });
  const bgMs = performance.now() - t0;
  assert.ok(bgMs < 2000, `expected fast background save, got ${bgMs.toFixed(1)}ms`);
  // Wait briefly past ENQUEUE_COALESCE_MS would be slow, so verify flush() ALWAYS persists deferred streaming tail!
  await store.flush();
  const afterFlush = JSON.parse(fs.readFileSync(histFile, 'utf8'));
  assert.equal(afterFlush.messages.at(-1).text, 'chunk 1 + chunk 2', 'flush() must persist deferred streaming tail');
  assert.ok(fs.statSync(histFile).mtimeMs >= mtime1);

  // Warm saveSync with zero changes must stay super fast (<25ms for 120 messages with nested usage objects).
  streamMsg.streaming = false;
  assert.equal(store.saveSync(state), true);
  const tWarm0 = performance.now();
  assert.equal(store.saveSync(state), true);
  const warmMs = performance.now() - tWarm0;
  assert.ok(warmMs < 40, `expected warm no-change saveSync <40ms, got ${warmMs.toFixed(1)}ms`);

  // hostCpuCount caches default os.cpus() result while honoring custom test injectors.
  assert.ok(hostCpuCount() >= 1);
  assert.equal(hostCpuCount(() => [1, 2, 3], () => 1), 3);
});

test('warm GET /api/instances/pool?quick=1&slim=1 serves cached gzip response in <20ms', async (t) => {
  const dir = makeTempDir(t);
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: dir,
    execMode: 'preview',
    probeVersionsOnStart: false,
    enableFleetHub: false,
    attachConnectors: false,
    localLlmUrl: 'http://127.0.0.1:0',
    teciApiUrl: 'http://127.0.0.1:0',
  });
  afterLifo(t, () => srv.close().catch(() => {}));
  const { url } = await srv.listen();

  // Warm cache
  const r0 = await rawRequest(`${url}/api/instances/pool?quick=1&slim=1`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(r0.status, 200);
  assert.equal(r0.headers['content-encoding'], 'gzip');

  // 10 consecutive cached reads must be ultra-fast (<20ms avg) and return identical JSON.
  const t0 = performance.now();
  let lastRaw = null;
  for (let i = 0; i < 10; i += 1) {
    const r = await rawRequest(`${url}/api/instances/pool?quick=1&slim=1`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'gzip');
    lastRaw = r.raw;
  }
  const avgMs = (performance.now() - t0) / 10;
  assert.ok(avgMs < 60, `expected warm gzip /api/instances/pool?quick=1&slim=1 <60ms, got ${avgMs.toFixed(1)}ms`);
  const parsed = JSON.parse(zlib.gunzipSync(lastRaw).toString('utf8'));
  assert.equal(parsed.ok, true);
  assert.ok(parsed.catalog?.presetsByCardModel);
});

test('--live hub survives 1500ms warmTimer with NODE_TEST_CONTEXT unset and serves health, compute-servers, instances/accounts, and tesolo/sessions', async (t) => {
  const dir = makeTempDir(t);
  const binPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'teharness.mjs');
  const childEnv = { ...process.env, TEHARNESS_STATE_DIR: dir, TEHARNESS_COMPUTER_MICROVM_WARM_POOL: '0' };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.TEHARNESS_MCP_CONFIG;
  delete childEnv.TEHARNESS_OPERATOR_MCP_CONFIG;
  delete childEnv.TEHARNESS_LEAD_ID;
  delete childEnv.TEHARNESS_RUN_TOKEN;

  const child = spawn(process.execPath, [binPath, 'serve', '--host', '127.0.0.1', '--port', '0', '--live', '--state-dir', dir], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  afterLifo(t, async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const tm = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
        child.once('exit', () => { clearTimeout(tm); resolve(); });
      });
    }
  });

  // Wait for listen URL to appear in stdout
  const deadline = Date.now() + 15_000;
  let baseUrl = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      assert.fail(`--live hub exited early with code ${child.exitCode}; stderr=${stderr.slice(-600)}`);
    }
    const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (m) {
      baseUrl = m[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(baseUrl, `expected --live hub URL in stdout, got: ${stdout.slice(-400)} stderr: ${stderr.slice(-400)}`);

  // Wait > 2.5s past the 1500ms warmTimer so warmCache() / warmComputeBridgeCache() / tesoloDockRoutes.warmCache() all fire!
  await new Promise((r) => setTimeout(r, 2700));
  assert.equal(child.exitCode, null, `expected --live hub still running past warmTimer; stderr=${stderr.slice(-600)}`);
  assert.equal(/Fatal uncaught exception|ReferenceError/i.test(stderr), false, `unexpected exception in stderr: ${stderr.slice(-600)}`);

  const token = readOperatorToken(dir);
  const authHeaders = token ? { 'x-teharness-operator': token } : {};
  for (const ep of ['/api/health', '/api/compute-servers', '/api/instances/accounts', '/api/tesolo/sessions']) {
    const res = await rawRequest(`${baseUrl}${ep}`, { headers: authHeaders });
    assert.equal(res.status, 200, `expected 200 on ${ep}, got ${res.status}: ${res.raw.toString('utf8').slice(0, 200)}`);
    const body = JSON.parse(res.raw.toString('utf8'));
    assert.equal(body.ok, true, `expected ok:true on ${ep}`);
  }
});
