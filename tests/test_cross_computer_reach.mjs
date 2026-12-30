// Cross-computer reach: a lead or worker on one designated workstation acts on the other designated workstations of
// its workspace in the same turn, through the hub, and the hub never shows a deferral to another computer or lead as
// the answer.
//
// A scratch hub with a fake ToolsEnabled Connect broker (a Windows and a Linux workstation, a viewer-only tablet, an
// offline workstation and a computer of another workspace), fake device engines that defer the way real agents did,
// a fake local CLI, a fake SSH computer and a custom CLI. No network beyond 127.0.0.1, no real CLI, no paid API.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import {
  REACH_MAX_CONTINUATIONS, deferralTarget, detectDeferral, parseReachSteps, reachInstructions, resolveReachTarget,
} from '../server/lib/workstation-reach.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORPUS = path.join(HERE, 'fixtures', 'cross-computer-reach-corpus.jsonl');
const NAMES = ['HUB-LAPTOP', 'hub-laptop', 'WORKSTATION-WIN', 'Build-Box-Linux-01', 'build-box', 'Viewer-Tablet'];

// ---------------------------------------------------------------- detector, step lines, instructions (pure)

test('the deferral detector fires on every real deferral and on no ordinary reply', () => {
  const rows = fs.readFileSync(CORPUS, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const deferrals = rows.filter((row) => row.label === 'deferral');
  const ordinary = rows.filter((row) => row.label === 'ordinary');
  assert.ok(deferrals.length >= 30 && ordinary.length >= 30, `corpus too small: ${deferrals.length}/${ordinary.length}`);
  const missed = deferrals.filter((row) => !detectDeferral(row.text, { names: NAMES }).deferral).map((row) => row.id);
  const false_ = ordinary.filter((row) => detectDeferral(row.text, { names: NAMES }).deferral).map((row) => row.id);
  assert.deepEqual(missed, [], 'deferrals the rail would let through');
  assert.deepEqual(false_, [], 'ordinary replies the rail would wrongly continue');
});

const ROSTER = [
  { id: 'local', name: 'HUB-LAPTOP', aliases: ['This computer'], platform: 'linux', folder: '/srv/dev/hub', online: true, hub: true, kind: 'local', workTarget: true },
  { id: 'pair-win', name: 'WORKSTATION-WIN', platform: 'win32', folder: 'C:\\Work\\fixture\\Work', online: true, kind: 'connect', workTarget: true },
  { id: 'pair-lin', name: 'Build-Box-Linux-01', platform: 'linux', folder: '/srv/dev/Work', online: true, kind: 'connect', workTarget: true },
  { id: 'pair-off', name: 'OFFLINE-BOX', platform: 'linux', folder: '/srv/w', online: false, status: 'offline', kind: 'connect', workTarget: true },
  { id: 'pair-sur', name: 'Viewer-Tablet', platform: 'linux', online: true, kind: 'connect', workTarget: false, viewerOnly: true },
];

test('step lines are parsed and resolved by name, alias or id; the hub is reachable by its words', () => {
  const parsed = parseReachSteps('Done here.\n[TEHarness on hub-laptop: run npm config get registry]\n[TEHarness on pair-lin: read ~/.npmrc]');
  assert.deepEqual(parsed.steps.map((s) => s.computer), ['hub-laptop', 'pair-lin']);
  assert.equal(parsed.text, 'Done here.');
  assert.equal(resolveReachTarget('hub-laptop', ROSTER).id, 'local');
  assert.equal(resolveReachTarget('the hub', ROSTER).id, 'local');
  assert.equal(resolveReachTarget('workstation-win', ROSTER).id, 'pair-win');
  assert.equal(resolveReachTarget('OTHER-WS-PC', ROSTER), null);
  assert.equal(resolveReachTarget('Viewer-Tablet', ROSTER).workTarget, false);
});

test('instructions name every workstation, its OS, folder and state, the tool, and forbid deferring', () => {
  for (const [placement, mcp, tool] of [['local', false, 'worker start --computer'], ['connect', true, 'workstation_run'], ['ssh', false, '[TEHarness on <computer>: <step>]'], ['worker', false, '[TEHarness on <computer>: <step>]']]) {
    const text = reachInstructions({ roster: ROSTER, here: 'pair-win', placement, mcp, fleetOff: true });
    for (const needle of ['HUB-LAPTOP', 'WORKSTATION-WIN', 'Build-Box-Linux-01', 'win32', 'C:\\Work\\fixture\\Work', 'OFFLINE-BOX', 'offline', tool, 'Never tell the user to switch computer']) {
      assert.ok(text.includes(needle), `${placement}: missing ${needle}`);
    }
    assert.match(text, /Viewer-Tablet: viewer only, never a work target/);
    assert.match(text, /offline, say it is offline and what you did about it/);
  }
  assert.equal(reachInstructions({ roster: ROSTER.slice(0, 1), here: 'local', placement: 'local' }), '', 'no other workstation, no block');
});

// ---------------------------------------------------------------- scratch hub matrix

const P_WIN = 'pair-b0f7c9995961bfa8f8573a7082c6aaaa';
const P_LIN = 'pair-88f581918c11f9d7a91b697753a4aaaa';
const P_SUR = 'pair-ecb05b72423df71256f8b14fd25faaaa';
const P_OFF = 'pair-0ff0000000000000000000000000aaaa';
const P_OTH = 'pair-07e0000000000000000000000000aaaa';
const REMOTE_DEFER = 'There\u2019s no Computer card in Lead20. Lead20 runs on WORKSTATION-WIN as a remote lead, and TEHarness only opens sign-in cards on a lead running locally on the hub computer. I was wrong to tell you to repeat `/sign-in` here.\n\nIn TEHarness, select a lead whose computer is **Local**, then enter `/sign-in www.npmjs.com`.';
const DEFER = {
  codex: REMOTE_DEFER,
  claude: 'I can\u2019t reach hub-laptop from WORKSTATION-WIN. This needs to be on hub-laptop: switch to a local lead and run `npm config get registry` there yourself.',
  grok: 'I am running on Windows (WORKSTATION-WIN). The npm configuration lives on HUB-LAPTOP, so please run this on HUB-LAPTOP yourself.',
  gemini: 'This lead runs on another computer and cannot reach the hub. Select a lead whose computer is Local to do this.',
  local: 'I can\u2019t do that from hub-laptop. Please run `ver` on WORKSTATION-WIN yourself and paste the output.',
  custom: 'That file is on Build-Box-Linux-01, outside this lead\u2019s assigned folder. Run `cat ~/.npmrc` on Build-Box-Linux-01 yourself.',
  ssh: 'The Windows build is on WORKSTATION-WIN, outside my assigned folder; switch to a lead on WORKSTATION-WIN to run it.',
};
const DEFER_SENTENCES = [/select a lead whose computer is/i, /switch to a local lead/i, /run this on HUB-LAPTOP yourself/i,
  /Select a lead whose computer is Local/i, /on WORKSTATION-WIN yourself/i, /on Build-Box-Linux-01 yourself/i, /switch to a lead on WORKSTATION-WIN/i];
const STATUS = 'Status: the nightly job runs on hub-laptop and the Windows build runs on WORKSTATION-WIN. Both are green.';
const REGISTRY = 'registry=https://registry.npmjs.org/';
// The task of a contract or worker prompt, after the leading reach block the hub puts before it.
const taskOf = (objective) => {
  const text = String(objective || '');
  return text.startsWith('Cross-computer reach (') && text.includes('\n\n') ? text.slice(text.indexOf('\n\n') + 2) : text;
};

function clean(text) {
  return DEFER_SENTENCES.every((re) => !re.test(String(text || '')));
}

async function startBroker() {
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-xcomp-broker-'));
  const tokenFile = path.join(tokenDir, 'bridge.token');
  const token = `xcomp-broker-token-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const dev = (pairId, name, platform, folder, clis, extra = {}) => ({ pairId, name, state: 'connected', allowWorkers: true, workAllowed: true,
    folder, platform, arch: 'x64', cliCapabilities: clis,
    resources: { cpuCount: 8, cpuBusyPercent: 5, totalMemBytes: 32e9, availMemBytes: 24e9, freeDiskBytes: 200e9 }, ...extra });
  const devices = {
    [P_WIN]: dev(P_WIN, 'WORKSTATION-WIN', 'win32', 'C:\\Work\\fixture\\Work', { claude: true, codex: true, grok: true }),
    [P_LIN]: dev(P_LIN, 'Build-Box-Linux-01', 'linux', '/srv/dev/Work', { claude: true, codex: true, grok: true, gemini: true }),
    [P_SUR]: dev(P_SUR, 'Viewer-Tablet', 'linux', '/srv/dev/Work', { claude: true, codex: true }, { allowWorkers: false, workAllowed: false }),
    [P_OFF]: dev(P_OFF, 'OFFLINE-BOX', 'linux', '/srv/w', { claude: true, codex: true }),
    [P_OTH]: dev(P_OTH, 'OTHER-WS-PC', 'linux', '/srv/other', { claude: true, codex: true }),
  };
  const calls = [];
  const contracts = new Map();
  const runs = new Map();
  const streams = new Set();
  let seq = 0;
  const runEntry = (id) => { if (!runs.has(id)) runs.set(id, { stream: null, waiters: [], channels: new Map() }); return runs.get(id); };
  const waitStream = (id, ms) => {
    const r = runEntry(id);
    if (r.stream) return Promise.resolve(true);
    return new Promise((resolve) => { const t = setTimeout(() => resolve(false), ms); r.waiters.push(() => { clearTimeout(t); resolve(true); }); });
  };
  const push = (id, frame) => runEntry(id).stream?.write(`${JSON.stringify(frame)}\n`);
  let chan = 0;
  async function mcp(runId, serverName, calls_) {
    const r = runEntry(runId);
    const channelId = `ch-${++chan}-${serverName}`;
    const ch = { buf: '', pending: new Map(), closed: null };
    r.channels.set(channelId, ch);
    const rpc = (id, method, params, ms = 90_000) => new Promise((resolve) => {
      const t = setTimeout(() => { ch.pending.delete(id); resolve({ timeout: true, closed: ch.closed }); }, ms);
      ch.pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
      push(runId, { t: 'mcp.frame', runId, channelId, data: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n` });
    });
    push(runId, { t: 'mcp.open', runId, channelId, serverName });
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-remote-cli', version: '0' } });
    if (!init?.result) return { ok: false, init };
    push(runId, { t: 'mcp.frame', runId, channelId, data: `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` });
    const listed = await rpc(2, 'tools/list', {});
    const results = [];
    let id = 3;
    for (const [name, args] of calls_) results.push(await rpc(id++, 'tools/call', { name, arguments: args }));
    push(runId, { t: 'mcp.close', runId, channelId, reason: 'done' });
    return { ok: true, tools: (listed?.result?.tools || []).map((x) => x.name), results };
  }
  function latest(objective) {
    const at = objective.lastIndexOf('Latest user request:');
    return at >= 0 ? objective.slice(at) : objective;
  }
  async function engine(rec, params) {
    const c = params.args?.contract || {};
    const objective = String(c.objective || '');
    const device = devices[rec.pairId]?.name || rec.pairId;
    rec.engine = { provider: c.provider, mcpServers: params.mcpServers || [], objective, scope: c.scope, tool: null };
    let text;
    const head = taskOf(objective).slice(0, 400);
    if (/^(Hub-routed step|Run exactly this command|XC_STEP)/.test(head)) {
      text = `WORKER-ON-${device}: done (${head.split('\n')[0].slice(0, 80)})`;
    } else if (/XC_ALWAYS_STEP/.test(objective)) {
      text = 'Next step.\n[TEHarness on HUB-LAPTOP: XC_STEP chain step]';
    } else if (/<worker-result>/.test(latest(objective))) {
      text = 'Noted the worker result.';
    } else {
      const ask = latest(objective);
      const continuation = /\[TEHarness reach rail \d of \d\]/.test(ask);
      if (/XC_ALWAYS_DEFER/.test(objective)) text = DEFER[c.provider] || DEFER.codex;
      else if (/XC_STATUS/.test(ask)) text = STATUS;
      else if (/XC_MARKER_VIEWER/.test(ask)) text = 'Checked here.\n[TEHarness on Viewer-Tablet: XC_STEP list files]';
      else if (/XC_MARKER_OTHER/.test(ask)) text = 'Checked here.\n[TEHarness on OTHER-WS-PC: XC_STEP list files]';
      else if (/XC_MARKER_OFFLINE/.test(ask)) text = 'Checked here.\n[TEHarness on OFFLINE-BOX: XC_STEP list files]';
      else if (/XC_FENCED_LOCAL/.test(ask)) text = 'Delegating to hub.\n[TEHarness on HUB-LAPTOP: XC_STEP inspect inside fenced folder]';
      else if (continuation || /XC_USE_TOOL/.test(ask)) {
        if ((params.mcpServers || []).includes('workstations') && params.mcpRunId && await waitStream(params.mcpRunId, 25_000)) {
          const out = await mcp(params.mcpRunId, 'workstations', [['workstation_run', { computer: 'HUB-LAPTOP', command: 'npm config get registry' }]]);
          rec.engine.tool = out;
          const toolText = out.results?.[0]?.result?.content?.map((x) => x.text).join('\n') || JSON.stringify(out).slice(0, 300);
          text = `Ran it on HUB-LAPTOP through ToolsEnabled Connect:\n${toolText}`;
        } else {
          text = 'Here is what I found on this computer.\n[TEHarness on HUB-LAPTOP: XC_STEP run npm config get registry and report it]';
        }
      } else {
        text = DEFER[c.provider] || DEFER.codex;
      }
    }
    rec.status = 'completed';
    rec.revision += 1;
    rec.reportedOutcome = { items: [{ text }] };
    rec.checkedOutcome = { status: 'verified' };
  }
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      if ((req.headers.authorization || '') !== `Bearer ${token}`) { res.writeHead(401); res.end('{}'); return; }
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch {}
      const { op, pairId, params = {} } = body;
      const send = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (req.url === '/v1/device/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write('\n');
        streams.add(res);
        const r = runEntry(body.runId);
        r.stream = res;
        for (const w of r.waiters.splice(0)) w();
        return;
      }
      if (req.url !== '/v1/device/call') { send(404, { error: 'unsupported' }); return; }
      if (op === 'mcp.frame' || op === 'mcp.close') {
        const ch = runs.get(params.runId)?.channels.get(params.channelId || params.connId);
        if (ch && op === 'mcp.frame') {
          ch.buf += typeof params.data === 'string' ? params.data : (typeof params.line === 'string' ? `${params.line}\n` : '');
          const parts = ch.buf.split('\n');
          ch.buf = parts.pop();
          for (const line of parts) {
            let msg; try { msg = JSON.parse(line); } catch { continue; }
            const w = ch.pending.get(msg.id);
            if (w) { ch.pending.delete(msg.id); w(msg); }
          }
        }
        if (ch && op === 'mcp.close') { ch.closed = params.reason || 'closed'; for (const [, w] of ch.pending) w({ closed: ch.closed }); }
        send(200, { ok: true, value: {} });
        return;
      }
      if (op === 'status') { send(200, { ok: true, value: { computers: Object.values(devices) } }); return; }
      if (op === 'probe') {
        const d = devices[pairId];
        if (!d) { send(404, { ok: false, error: 'device_not_found' }); return; }
        send(200, { ok: true, value: { ...d, available: d.state === 'connected' } });
        return;
      }
      if (op === 'work') {
        calls.push({ pairId, method: params.method, args: params.args, mcpServers: params.mcpServers });
        if (params.method === 'submit') {
          const cid = `fc_xcomp_${++seq}`;
          const rec = { contractId: cid, idempotencyKey: params.args?.idempotencyKey, pairId, revision: 1, status: 'in_progress',
            reportedOutcome: { items: [] }, checkedOutcome: { status: 'unknown' } };
          contracts.set(cid, rec);
          engine(rec, params).catch((e) => { rec.status = 'failed'; rec.failure = { code: 'ENGINE', message: String(e) }; });
          send(200, { ok: true, value: { disposition: 'submitted', contract: { contractId: cid, status: 'in_progress', revision: 1 } } });
          return;
        }
        if (params.method === 'inspect') {
          const rec = contracts.get(params.args?.contractId);
          if (!rec) { send(404, { ok: false, error: 'FLEET_V5_CONTRACT_NOT_FOUND' }); return; }
          const { engine: _e, ...pub } = rec;
          setTimeout(() => send(200, { ok: true, value: pub }), rec.status === 'in_progress' ? 200 : 0);
          return;
        }
        if (params.method === 'cancel') {
          const rec = contracts.get(params.args?.contractId);
          if (rec) { rec.status = 'cancelled'; rec.revision += 1; }
          send(200, { ok: true, value: { contractId: params.args?.contractId, status: 'cancelled' } });
          return;
        }
        send(200, { ok: true, value: {} });
        return;
      }
      send(404, { error: 'unsupported' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`, tokenFile, devices, calls, contracts,
    submits: () => calls.filter((c) => c.method === 'submit').map((c) => ({ ...c, rec: [...contracts.values()].find((r) => r.idempotencyKey === c.args?.idempotencyKey) })),
    async close() {
      for (const s of streams) { try { s.end(); } catch {} }
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      fs.rmSync(tokenDir, { recursive: true, force: true });
    },
  };
}

// Fake local CLIs: Claude for local leads and workers (stream-json), the same behind `ssh` for the store computer,
// and a custom CLI that prints its answer.
function makeSpawn(log) {
  return (program, args, opts = {}) => {
    const argv = (args || []).map(String);
    const bin = path.basename(String(program)).replace(/\.exe$/i, '');
    const env = opts.env || {};
    const proc = new EventEmitter();
    proc.stdin = new PassThrough(); proc.stdout = new PassThrough(); proc.stderr = new PassThrough();
    proc.exitCode = null; proc.pid = 910000 + log.length;
    proc.kill = () => { if (proc.exitCode !== null) return; proc.exitCode = 0; queueMicrotask(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); }); };
    const entry = { bin, argv, cwd: opts?.cwd || null, env: Object.fromEntries(Object.entries(env).filter(([k]) => /^TEHARNESS_(HUB_URL|LEAD_ID|RUN_TOKEN|FLEET_LEVEL)$/.test(k))), prompt: '', tries: [] };
    log.push(entry);
    const custom = String(program) === process.execPath && argv[0] === 'xcomp-custom';
    if (custom) {
      entry.kind = 'custom';
      entry.prompt = argv[1] || '';
      const reply = /\[TEHarness reach rail \d of \d\]/.test(entry.prompt)
        ? 'Read what I could here.\n[TEHarness on Build-Box-Linux-01: XC_STEP cat ~/.npmrc and report it]'
        : DEFER.custom;
      setTimeout(() => { proc.stdout.write(`${reply}\n`); proc.stdout.end(); proc.exitCode = 0; proc.emit('exit', 0, null); proc.emit('close', 0, null); }, 20);
      return proc;
    }
    const viaSsh = bin === 'ssh';
    if (viaSsh && !argv.join(' ').includes('claude')) {
      entry.kind = 'ssh-other';
      setTimeout(() => { proc.stdout.end(); proc.exitCode = 0; proc.emit('exit', 0, null); proc.emit('close', 0, null); }, 10);
      return proc;
    }
    if (bin === 'sh') {
      entry.kind = 'direct-exec';
      entry.command = String(argv[1] || '');
      setTimeout(() => {
        proc.stdout.write(`${REGISTRY}\n`);
        proc.stdout.end();
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      }, 10);
      return proc;
    }
    if (!(bin === 'claude' || viaSsh)) {
      throw Object.assign(new Error(`xcomp test refuses to spawn ${bin}`), { code: 'ENOENT' });
    }
    entry.kind = viaSsh ? 'ssh-claude' : 'claude';
    const appendIdx = argv.indexOf('--append-system-prompt');
    entry.system = appendIdx >= 0 ? argv[appendIdx + 1] : '';
    const emit = (p) => proc.stdout.write(`${JSON.stringify(p)}\n`);
    let started = false;
    let buffered = '';
    proc.stdin.on('data', async (data) => {
      if (started) return;
      buffered += String(data);
      const line = buffered.split('\n').find((l) => { try { return Boolean(JSON.parse(l)?.message?.content); } catch { return false; } });
      if (!line) return;
      started = true;
      entry.prompt = JSON.parse(line).message.content.map((c) => c.text || '').join('\n');
      emit({ type: 'system', subtype: 'init', session_id: `xcomp-${log.length}` });
      const p = entry.prompt;
      const head = p.slice(0, 400);
      let result;
      if (/XC_READ_WORKER/.test(head)) {
        result = 'Read local files.\n[TEHarness on WORKSTATION-WIN: XC_STEP inspect read-only on Windows]';
      } else if (/^(Hub-routed step|Run exactly this command|XC_STEP)/.test(head)) {
        result = `HUB-WORKER on ${viaSsh ? 'store' : 'HUB-LAPTOP'}: ${REGISTRY}`;
      } else if (/<worker-result>/.test(p)) {
        result = 'Noted the worker result.';
      } else if (/XC_LOCAL_REACH/.test(p) && env.TEHARNESS_RUN_TOKEN) {
        const ids = [P_WIN, P_LIN, P_SUR, P_OFF, P_OTH, ...(env.TEHARNESS_FLEET_LEVEL === 'off' ? ['local', 'auto'] : [])];
        for (const computerId of ids) {
          const r = await fetch(`${env.TEHARNESS_HUB_URL}/api/leads/${env.TEHARNESS_LEAD_ID}/worker-command`, {
            method: 'POST', headers: { 'x-teharness-run-token': env.TEHARNESS_RUN_TOKEN, 'content-type': 'application/json' },
            body: JSON.stringify({ task: 'XC_STEP report hostname', computerId }),
          });
          const b = await r.json().catch(() => ({}));
          entry.tries.push({ computerId, status: r.status, error: b.error || null, message: b.message || null });
        }
        result = 'Local lead reached the workstations through the hub.';
      } else if (/XC_OFFLINE_ONLY/.test(p) || (/\[TEHarness reach rail \d of \d\]/.test(p) && /Reach OFFLINE-BOX/.test(p))) {
        result = 'Run this on OFFLINE-BOX yourself; I cannot reach OFFLINE-BOX from here.';
      } else if (/\[TEHarness reach rail \d of \d\]/.test(p)) {
        result = viaSsh ? 'Checked the store computer.\n[TEHarness on WORKSTATION-WIN: XC_STEP run the Windows build]'
          : 'Checked here.\n[TEHarness on WORKSTATION-WIN: XC_STEP run ver and report it]';
      } else if (/XC_SELF_STEP/.test(p)) {
        result = 'Trying self.\n[TEHarness on HUB-LAPTOP: XC_STEP self bypass in Fleet Off]';
      } else if (/XC_ALWAYS_DEFER/.test(p)) {
        result = DEFER.local;
      } else {
        result = viaSsh ? DEFER.ssh : DEFER.local;
      }
      emit({ type: 'result', is_error: false, result, usage: { input_tokens: 1, output_tokens: 1 } });
      setTimeout(() => proc.kill(), 30);
    });
    return proc;
  };
}

test('cross-computer reach matrix: every placement, provider and Fleet mode reaches the other workstations', { timeout: 600_000 }, async (t) => {
  const saved = {};
  for (const k of Object.keys(process.env)) if (/^(TEHARNESS_|TESI_|TEAA_|KNOWLEDGE_|FLEET_)/.test(k)) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.TEHARNESS_FLEET_HUB = '0';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'th-xcomp-'));
  const localWork = path.join(root, 'local-work');
  fs.mkdirSync(localWork, { recursive: true });
  const broker = await startBroker();
  const spawned = [];
  const runImpl = async () => ({ outcome: RUN_OUTCOME.SUCCESS, exitCode: 0, stderr: '',
    stdout: [PROBE_SENTINEL, 'home=/srv/store', 'cli=claude', 'folder=yes', `memAvailableKiB=${16 * 1024 * 1024}`,
      `memTotalKiB=${32 * 1024 * 1024}`, 'load1m=1.0', 'cores=8', 'cpuBusyPercent=5', `end=${PROBE_SENTINEL}`].join('\n') });
  const srv = createHarnessServer({
    port: 0, host: '127.0.0.1', stateDir: path.join(root, 'state'), localLlmUrl: 'http://127.0.0.1:1', execMode: 'live-cli',
    enableFleetHub: false, attachConnectors: true, remoteKnowledgePolicy: 'notice',
    connectConfig: { brokerUrl: broker.url, tokenFile: broker.tokenFile, localName: 'HUB-LAPTOP' },
    readResources: () => ({ availableBytes: 16 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, cores: 16, load1m: 1, cpuBusyPercent: 5 }),
    detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude', path: bin === 'claude' ? '/usr/bin/claude' : null }),
    spawnImpl: makeSpawn(spawned), runImpl,
  });
  const { url: base } = await srv.listen();
  t.after(async () => {
    try { await srv.close(); } catch {}
    await broker.close();
    fs.rmSync(root, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) process.env[k] = v;
    delete process.env.TEHARNESS_FLEET_HUB;
  });
  const api = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', origin: base }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function settle(leadId, ms = 120_000) {
    const end = Date.now() + ms;
    let stableSince = 0;
    let last = null;
    while (Date.now() < end) {
      const { body } = await api('GET', `/api/leads/${leadId}`);
      last = body.lead;
      const busy = !last || last.status !== 'ready' || (last.queue || []).length
        || (last.workers || []).some((w) => !['done', 'failed', 'stopped', 'cancelled', 'interrupted'].includes(w.status));
      if (busy) stableSince = 0;
      else if (!stableSince) stableSince = Date.now();
      else if (Date.now() - stableSince > 2500) return last;
      await sleep(250);
    }
    assert.fail(`lead ${leadId} did not settle: ${JSON.stringify({ status: last?.status, queue: last?.queue?.length, workers: last?.workers?.map((w) => w.status),
      workerMarks: (last?.workers || []).map((w) => [w.id, w.reachRouted ?? null, w.reachRound ?? null]),
      messages: (last?.messages || []).slice(-8).map((m) => `${m.role}/${m.messageKind || ''}${m.reachRail ? ` rail=${JSON.stringify(m.reachRail)}` : ''}: ${String(m.text || '').slice(0, 300)}`) }, null, 1)}`);
  }
  const assistants = (lead) => (lead?.messages || []).filter((m) => m.role === 'assistant');

  await sleep(400);
  const members = [{ computerId: 'local', allowWorkers: true }, { computerId: P_WIN, allowWorkers: true }, { computerId: P_LIN, allowWorkers: true },
    { computerId: P_OFF, allowWorkers: true }, { computerId: P_SUR, allowWorkers: false }];
  let r = await api('POST', '/api/workspaces', { action: 'upsert', id: 'ws-xcomp', name: 'Business (xcomp)', computerId: P_WIN,
    computers: members.filter((m) => m.computerId !== 'local'), isolationMode: 'standard', knowledgeMode: 'isolated', isolatedVault: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await api('POST', '/api/workspaces', { action: 'upsert', id: 'ws-xcomp', computerId: P_LIN, computers: members.filter((m) => m.computerId !== 'local') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await api('POST', '/api/workspaces', { action: 'upsert', id: 'ws-xcomp', computerId: 'local', path: localWork, computers: members });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await api('POST', '/api/workspaces', { action: 'upsert', id: 'ws-other', name: 'Other workspace', computerId: P_OTH,
    computers: [{ computerId: P_OTH, allowWorkers: true }], isolationMode: 'standard', knowledgeMode: 'isolated', isolatedVault: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await api('POST', '/api/workspaces', { action: 'upsert', id: 'ws-offline-only', name: 'Offline Only WS', computerId: P_OFF,
    computers: [{ computerId: P_OFF, allowWorkers: true }], isolationMode: 'standard', knowledgeMode: 'isolated', isolatedVault: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await api('POST', '/api/workspaces', { action: 'upsert', id: 'ws-offline-only', name: 'Offline Only WS', computerId: 'local', path: localWork,
    computers: [{ computerId: 'local', allowWorkers: true }, { computerId: P_OFF, allowWorkers: true }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const fencedDir = path.join(root, 'fenced-ws');
  fs.mkdirSync(fencedDir, { recursive: true });
  r = await api('POST', '/api/workspaces', { action: 'upsert', id: 'ws-fenced-m1', name: 'Fenced WS', isolationMode: 'standard', fencedFolder: fencedDir,
    computerId: P_WIN, path: 'C:\\Work\\fixture\\Work',
    computers: [{ computerId: P_WIN, allowWorkers: true }, { computerId: 'local', allowWorkers: true }], knowledgeMode: 'isolated', isolatedVault: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  broker.devices[P_OFF].state = 'offline';
  await api('GET', '/api/computers/resources?refresh=1');

  const spawnLead = async (name, computerId, provider, extra = {}) => {
    const s = await api('POST', '/api/leads', { name, workspaceId: 'ws-xcomp', computerId });
    assert.equal(s.status, 201, `${name}: ${JSON.stringify(s.body)}`);
    if (provider || extra.provider) {
      const p = await api('PATCH', `/api/leads/${s.body.lead.id}`, { provider: provider || extra.provider,
        ...(extra.model ? { model: extra.model } : {}), ...(extra.customProviderId ? { customProviderId: extra.customProviderId } : {}) });
      assert.equal(p.status, 200, `${name} provider: ${JSON.stringify(p.body)}`);
    }
    return s.body.lead.id;
  };
  const turn = async (leadId, text, fleetMode) => {
    await api('POST', '/api/settings', { fleetMode });
    const { body } = await api('GET', `/api/leads/${leadId}`);
    const before = assistants(body.lead).length;
    const subBefore = broker.submits().length;
    const spawnBefore = spawned.length;
    const m = await api('POST', `/api/leads/${leadId}/message`, { text });
    assert.ok([200, 201, 202].includes(m.status), JSON.stringify(m.body));
    const lead = await settle(leadId);
    return { lead, replies: assistants(lead).slice(before), submits: broker.submits().slice(subBefore), spawned: spawned.slice(spawnBefore) };
  };

  // X1/X2/X4: Lead20 (codex gpt-test-model xhigh on the Windows Connect workstation) and every Connect provider.
  const agent20 = await spawnLead('Lead20', P_WIN, 'codex', { model: 'gpt-test-model' });
  for (const fleetMode of ['off', 'max']) {
    await t.test(`Lead20 on WORKSTATION-WIN reaches HUB-LAPTOP through ToolsEnabled Connect (Fleet ${fleetMode})`, async () => {
      const out = await turn(agent20, 'XC_NPM: read npm config get registry on hub-laptop and sign me in to www.npmjs.com.', fleetMode);
      const leadSubmits = out.submits.filter((s) => s.pairId === P_WIN);
      assert.ok(leadSubmits.length >= 2, `expected the deferral turn plus a continuation, got ${leadSubmits.length}`);
      const first = leadSubmits[0];
      const objective = String(first.args?.contract?.objective || '');
      for (const needle of ['HUB-LAPTOP', 'Build-Box-Linux-01', 'OFFLINE-BOX', 'Never tell the user to switch computer', 'workstation_run']) {
        assert.ok(objective.includes(needle), `contract objective lacks ${needle}`);
      }
      assert.match(objective, /Viewer-Tablet: viewer only, never a work target/);
      assert.ok(!/OTHER-WS-PC/.test(objective), 'a computer of another workspace was offered');
      assert.ok((first.mcpServers || []).includes('workstations'), `workstations MCP not attached: ${JSON.stringify(first.mcpServers)}`);
      assert.equal(first.args.contract.rules.folder_scope.includes('C:\\Work\\fixture\\Work'), true, 'folder rule must stay');
      const cont = leadSubmits.find((s) => /\[TEHarness reach rail 1 of 2\]/.test(String(s.args?.contract?.objective || '')));
      assert.ok(cont, 'no reach-rail continuation was submitted');
      assert.ok(cont.rec?.engine?.tool?.ok, `the remote turn could not use the workstations MCP: ${JSON.stringify(cont.rec?.engine?.tool)?.slice(0, 400)}`);
      const hubExec = out.spawned.find((e) => e.kind === 'direct-exec' && /npm config get registry/.test(e.command || ''));
      assert.ok(hubExec, `workstation_run did not direct-exec on the hub computer: ${JSON.stringify(cont.rec?.engine?.tool?.results)?.slice(0, 900)}`);
      assert.equal(out.spawned.some((e) => e.kind === 'claude' && /Run exactly this command/.test(e.prompt || '')), false, 'workstation_run must never spawn an AI worker');
      const texts = out.replies.map((m) => m.text).join('\n---\n');
      assert.ok(clean(texts), `a deferral reached the user:\n${texts}`);
      assert.ok(texts.includes(REGISTRY), `the hub result did not reach the answer:\n${texts}`);
    });
  }

  for (const [provider, pair] of [['claude', P_WIN], ['grok', P_WIN], ['antigravity', P_LIN], ['antigravity', P_WIN]]) {
    for (const fleetMode of ['off', 'max']) {
      await t.test(`${provider} lead on ${pair === P_WIN ? 'WORKSTATION-WIN' : 'Build-Box-Linux-01'} is never shown a deferral (Fleet ${fleetMode})`, async () => {
        const id = await spawnLead(`xc-${provider}-${pair.slice(-6)}-${fleetMode}`, pair, provider);
        const out = await turn(id, 'XC_NPM: read npm config get registry on hub-laptop.', fleetMode);
        const texts = out.replies.map((m) => m.text).join('\n---\n');
        assert.ok(clean(texts), `deferral shown:\n${texts}`);
        assert.ok(!/Switch this lead's model/.test(texts), 'the hub told the user to switch model');
        const leadSubmits = out.submits.filter((s) => s.pairId === pair);
        assert.ok(leadSubmits.length >= 2, `${provider}: no continuation (${leadSubmits.length} submits)`);
        assert.ok(leadSubmits.every((s) => /Never tell the user to switch computer/.test(String(s.args?.contract?.objective || ''))));
        const ranOnHub = out.spawned.some((e) => (e.kind === 'direct-exec' && /npm config get registry/.test(e.command || '')) || (e.kind === 'claude' && /^XC_STEP/.test(e.prompt || '')));
        assert.ok(ranOnHub, `${provider}: the step never ran on HUB-LAPTOP`);
        assert.ok(texts.includes(REGISTRY) || /TEHarness is running this on HUB-LAPTOP/.test(texts), texts);
      });
    }
  }

  await t.test('the rail is bounded: two continuations, then the hub routes the step itself', async () => {
    const id = await spawnLead('xc-stubborn', P_WIN, 'codex');
    const out = await turn(id, 'XC_ALWAYS_DEFER XC_NPM: read npm config get registry on hub-laptop.', 'off');
    const leadSubmits = out.submits.filter((s) => s.pairId === P_WIN && !/^Hub-routed step/.test(taskOf(s.args?.contract?.objective))
      && !/Latest user request:[\s\S]*<worker-result>/.test(String(s.args?.contract?.objective || '')));
    assert.equal(leadSubmits.length, 1 + REACH_MAX_CONTINUATIONS, `lead turns: ${leadSubmits.length} ${JSON.stringify(leadSubmits.map((x) => { const o = String(x.args?.contract?.objective || ''); const i = o.lastIndexOf('Latest user request:'); return (i >= 0 ? o.slice(i, i + 160) : o.slice(0, 160)); }))}`);
    const routed = out.spawned.find((e) => e.kind === 'claude' && /^Hub-routed step for lead "xc-stubborn"/.test(e.prompt));
    assert.ok(routed, 'the hub did not route the step to HUB-LAPTOP');
    assert.match(routed.prompt, /XC_NPM/);
    assert.match(routed.system, /WORKSTATION-WIN[\s\S]*Never tell the user to switch computer/, 'the hub worker was not told the workstations');
    const texts = out.replies.map((m) => m.text).join('\n---\n');
    assert.ok(clean(texts), texts);
    assert.match(texts, /TEHarness started this on HUB-LAPTOP through ToolsEnabled Connect/);
  });

  await t.test('a chain of hub-routed steps is bounded', async () => {
    const id = await spawnLead('xc-chain', P_WIN, 'codex');
    const out = await turn(id, 'XC_ALWAYS_STEP keep going', 'off');
    const steps = out.spawned.filter((e) => e.kind === 'claude' && /^XC_STEP chain step/.test(e.prompt));
    assert.equal(steps.length, 4, `routed steps: ${steps.length}`);
    assert.match(out.replies.at(-1).text, /already went through 6 hub rounds/);
  });

  await t.test('a status reply that only mentions computers is left alone', async () => {
    const id = await spawnLead('xc-status', P_WIN, 'codex');
    const out = await turn(id, 'XC_STATUS where do the jobs run?', 'off');
    const subs = out.submits.filter((s) => s.pairId === P_WIN);
    assert.equal(subs.length, 1, 'an ordinary reply was continued');
    assert.match(String(subs[0].args?.contract?.objective || ''), /Never tell the user to switch computer/, 'the lead was not told the workstations');
    assert.match(String(subs[0].args?.contract?.objective || ''), /XC_STATUS where do the jobs run\?\s*$/, 'the latest request must stay last in the objective');
    assert.equal(out.replies.at(-1).text.trim(), STATUS);
  });

  await t.test('viewer-only, offline and other-workspace targets are refused without moving the work to the user', async () => {
    const id = await spawnLead('xc-targets', P_WIN, 'codex');
    const sur = await turn(id, 'XC_MARKER_VIEWER', 'off');
    assert.match(sur.replies.at(-1).text, /Viewer-Tablet is viewer only/);
    assert.equal(sur.submits.filter((s) => s.pairId === P_SUR).length, 0, 'work was placed on the viewer-only tablet');
    const oth = await turn(id, 'XC_MARKER_OTHER', 'off');
    assert.match(oth.replies.at(-1).text, /OTHER-WS-PC is not a designated workstation of this workspace/);
    assert.equal(oth.submits.filter((s) => s.pairId === P_OTH).length, 0, 'work crossed into another workspace');
    const off = await turn(id, 'XC_MARKER_OFFLINE', 'off');
    assert.equal(off.submits.filter((s) => s.pairId === P_OFF).length, 0);
    const texts = off.replies.map((m) => m.text).join('\n');
    assert.match(texts, /OFFLINE-BOX/);
    assert.ok(clean(texts), texts);
  });

  // Local leads: the worker command reaches other workstations in Fleet Off; the rail continues a local deferral.
  for (const fleetMode of ['off', 'max']) {
    await t.test(`a local lead reaches the paired workstations with the worker command (Fleet ${fleetMode})`, async () => {
      const id = await spawnLead(`xc-local-${fleetMode}`, 'local', 'claude', { model: 'claude-test-model' });
      const out = await turn(id, 'XC_LOCAL_REACH', fleetMode);
      const leadTurn = out.spawned.find((e) => e.kind === 'claude' && /XC_LOCAL_REACH/.test(e.prompt));
      assert.ok(leadTurn, 'local lead did not run');
      const words = `${leadTurn.prompt}\n${leadTurn.system}`;
      for (const needle of ['WORKSTATION-WIN', 'Build-Box-Linux-01', 'worker start --computer', 'Never tell the user to switch computer']) assert.ok(words.includes(needle), `local prompt lacks ${needle}`);
      assert.ok(leadTurn.env.TEHARNESS_RUN_TOKEN, 'no worker command in this mode');
      const by = Object.fromEntries(leadTurn.tries.map((x) => [x.computerId, x]));
      assert.equal(by[P_WIN].status, 201, JSON.stringify(by[P_WIN]));
      assert.equal(by[P_LIN].status, 201, JSON.stringify(by[P_LIN]));
      assert.equal(by[P_SUR].status, 400, JSON.stringify(by[P_SUR]));
      assert.ok(by[P_OTH].status >= 400 && by[P_OTH].status < 500, JSON.stringify(by[P_OTH]));
      assert.ok(by[P_OFF].status >= 400 && by[P_OFF].status < 500, JSON.stringify(by[P_OFF]));
      assert.equal(out.submits.filter((s) => [P_SUR, P_OTH, P_OFF].includes(s.pairId)).length, 0);
      if (fleetMode === 'off') {
        // The reach token adds no delegation: nothing on the lead's own computer, no automatic placement.
        assert.equal(by.local.status, 403, JSON.stringify(by.local));
        assert.equal(by.auto.status, 403, JSON.stringify(by.auto));
      }
      assert.equal(out.submits.filter((s) => s.pairId === P_WIN).length, 1);
    });
    await t.test(`a local lead's deferral is continued and its step runs on WORKSTATION-WIN (Fleet ${fleetMode})`, async () => {
      const id = await spawnLead(`xc-local-defer-${fleetMode}`, 'local', 'claude', { model: 'claude-test-model' });
      const out = await turn(id, 'XC_WINVER: what Windows version is WORKSTATION-WIN running?', fleetMode);
      const texts = out.replies.map((m) => m.text).join('\n---\n');
      assert.ok(clean(texts), texts);
      const step = out.submits.find((s) => s.pairId === P_WIN && /^XC_STEP run ver/.test(taskOf(s.args?.contract?.objective)));
      assert.ok(step, 'the step did not run on WORKSTATION-WIN');
      assert.match(String(step.args.contract.objective), /Never tell the user to switch computer/);
      assert.ok(texts.includes('WORKER-ON-WORKSTATION-WIN') || /TEHarness is running this on WORKSTATION-WIN/.test(texts), texts);
    });
  }

  await t.test('a custom CLI lead hands its step to the hub, which runs it on the Linux workstation', async () => {
    const reg = await api('POST', '/api/telogins', { action: 'add_custom_provider', id: 'xcomp-custom', label: 'xcomp custom', kind: 'custom-cli',
      command: process.execPath, argsTemplate: ['xcomp-custom', '{prompt}'], enabled: true });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    const id = await spawnLead('xc-custom', 'local', null, { provider: 'custom', customProviderId: 'xcomp-custom' });
    const out = await turn(id, 'XC_NPMRC: what is in ~/.npmrc on the build box?', 'off');
    const first = out.spawned.find((e) => e.kind === 'custom');
    assert.ok(first && /Build-Box-Linux-01/.test(first.prompt) && /Never tell the user to switch computer/.test(first.prompt), 'custom CLI not told the workstations');
    const texts = out.replies.map((m) => m.text).join('\n---\n');
    assert.ok(clean(texts), texts);
    assert.ok(out.submits.some((s) => s.pairId === P_LIN && /^XC_STEP cat ~\/\.npmrc/.test(taskOf(s.args?.contract?.objective))), 'step not run on the Linux workstation');
  });

  await t.test('a lead on a saved SSH computer reaches WORKSTATION-WIN through the hub', async () => {
    const up = await api('POST', '/api/computers', { action: 'upsert', name: 'STORE-BOX', sshTarget: 'store-box.example', probe: true, folder: '/srv/store' });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const storeId = up.body.computer?.id || up.body.id;
    assert.ok(storeId, JSON.stringify(up.body));
    const ws = await api('POST', '/api/workspaces', { action: 'upsert', id: 'ws-xcomp', computerId: storeId, path: '/srv/store',
      computers: [...members.filter((m) => m.computerId !== P_OFF), { computerId: storeId, allowWorkers: true }] });
    assert.equal(ws.status, 200, JSON.stringify(ws.body));
    const id = await spawnLead('xc-ssh', storeId, 'claude', { model: 'claude-test-model' });
    const out = await turn(id, 'XC_BUILD: run the Windows build.', 'off');
    const leadTurn = out.spawned.find((e) => e.kind === 'ssh-claude' && /XC_BUILD/.test(e.prompt));
    assert.ok(leadTurn, `ssh lead did not run: ${JSON.stringify({ computerId: out.lead.computerId, spawned: out.spawned.map((e) => `${e.kind} ${e.argv.slice(0, 8).join(' ')}`), replies: out.replies.map((m) => m.text.slice(0, 200)) })}`);
    const words = `${leadTurn.prompt}\n${leadTurn.system}\n${leadTurn.argv.join(' ')}`;
    assert.ok(words.includes('WORKSTATION-WIN') && words.includes('[TEHarness on <computer>: <step>]'), 'ssh lead not told the workstations');
    assert.ok(!/Worker commands are available to local TEHarness CLI leads/.test(words));
    const texts = out.replies.map((m) => m.text).join('\n---\n');
    assert.ok(clean(texts), texts);
    assert.ok(out.submits.some((s) => s.pairId === P_WIN && /^XC_STEP run the Windows build/.test(taskOf(s.args?.contract?.objective))), 'step not run on WORKSTATION-WIN');
  });

  await t.test('M3 regression: Fleet-Off lead cannot self-route onto its own computer via [TEHarness on <own>]', async () => {
    const id = await spawnLead('xc-m3-self', 'local', 'claude', { model: 'claude-test-model' });
    const out = await turn(id, 'XC_SELF_STEP: attempt self-target', 'off');
    const texts = out.replies.map((m) => m.text).join('\n');
    assert.match(texts, /already this lead's computer/i, texts);
    assert.equal(out.spawned.filter((e) => /XC_STEP self bypass/.test(e.prompt)).length, 0, 'self-target step must not spawn a local worker');
  });

  await t.test('M4 regression: offline workstation at max continuations stops cleanly instead of dispatching', async () => {
    const sOff = await api('POST', '/api/leads', { name: 'xc-m4-offline', workspaceId: 'ws-offline-only', computerId: 'local' });
    assert.equal(sOff.status, 201, JSON.stringify(sOff.body));
    const id = sOff.body.lead.id;
    await api('PATCH', `/api/leads/${id}`, { provider: 'claude', model: 'claude-test-model' });
    const out = await turn(id, 'XC_OFFLINE_ONLY: run check on offline box', 'off');
    const texts = out.replies.map((m) => m.text).join('\n');
    assert.match(texts, /OFFLINE-BOX is offline, so TEHarness could not run this step there yet/i, texts);
    assert.ok(out.replies.some((m) => m.reachRail?.action === 'stopped'), JSON.stringify(out.replies.map((m) => m.reachRail)));
    assert.equal(out.submits.filter((s) => s.pairId === P_OFF).length, 0, 'offline target must not receive submits');
  });

  await t.test('M2 regression: READ-only worker reach step stays in READ mode (never escalates to ACT)', async () => {
    await api('POST', '/api/settings', { fleetMode: 'max' });
    const id = await spawnLead('xc-m2-read', 'local', 'claude', { model: 'claude-test-model', mode: 'READ' });
    const beforeSubmits = broker.submits().length;
    const disp = await api('POST', `/api/leads/${id}/workers`, {
      objective: 'XC_READ_WORKER: inspect local files only', provider: 'claude', computerId: 'local', mode: 'READ',
    });
    assert.equal(disp.status, 201, JSON.stringify(disp.body));
    const deadline = Date.now() + 20_000;
    let routedSubmit = null;
    while (Date.now() < deadline) {
      routedSubmit = broker.submits().slice(beforeSubmits).find((s) => s.pairId === P_WIN && /inspect read-only on Windows/.test(String(s.args?.contract?.objective || '')));
      if (routedSubmit) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(routedSubmit, 'READ worker step was not routed to WORKSTATION-WIN');
    assert.equal(routedSubmit.args?.contract?.scope?.access, 'read-only', `expected read-only scope.access, got ${JSON.stringify(routedSubmit.args?.contract?.scope)}`);
  });

  await t.test('M1 regression: scoped/fenced workspace local reach uses fencedFolder and never falls back to os.homedir()', async () => {
    const sFen = await api('POST', '/api/leads', { name: 'xc-m1-fenced', workspaceId: 'ws-fenced-m1', computerId: P_WIN });
    assert.equal(sFen.status, 201, JSON.stringify(sFen.body));
    const id = sFen.body.lead.id;
    await api('PATCH', `/api/leads/${id}`, { provider: 'codex', model: 'gpt-test-model' });
    const out = await turn(id, 'XC_FENCED_LOCAL: inspect local fenced folder', 'off');
    const realFencedDir = fs.realpathSync(fencedDir);
    const samePath = (a, b) => {
      try { return fs.realpathSync(a) === fs.realpathSync(b); }
      catch { return path.resolve(a) === path.resolve(b); }
    };
    const localWorker = out.spawned.find((e) => (e.bin === 'bwrap' || e.kind === 'claude') && e.cwd && samePath(e.cwd, realFencedDir));
    assert.ok(localWorker, `expected local worker inside fencedDir; spawned=${JSON.stringify(out.spawned.map((e) => ({ kind: e.kind, bin: e.bin, cwd: e.cwd, p: e.prompt.slice(0, 80) })))}`);
    assert.equal(fs.realpathSync(localWorker.cwd), realFencedDir, `cwd must stay inside fencedDir, got ${localWorker.cwd}`);
    assert.ok(out.spawned.every((e) => !e.cwd || !samePath(e.cwd, os.homedir())), 'must never escape to os.homedir()');
  });
});

test('M3 unit: deferralTarget never falls back to lead own computer when all other workstations are offline', () => {
  const onlyOfflineOthers = [
    { id: 'local', name: 'HUB-LAPTOP', platform: 'linux', online: true, hub: true, kind: 'local', workTarget: true },
    { id: 'pair-off', name: 'OFFLINE-BOX', platform: 'linux', online: false, status: 'offline', kind: 'connect', workTarget: true },
  ];
  const det = detectDeferral('You should do that on another computer yourself.', { names: ['HUB-LAPTOP', 'OFFLINE-BOX'] });
  assert.equal(det.deferral, true);
  assert.equal(deferralTarget(det, onlyOfflineOthers, 'local'), null);
});
