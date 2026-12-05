// Per-lead Fleet mode: each lead owns its own persisted Fleet mode (Off, Native, Standard,
// Efficient-Fast, Max-Ship, Twin, or custom <N>f cap), defaulting cleanly to the hub default
// (state.fleetMode) for newly created or unpinned leads. Changing Lead A never alters Lead B.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';
import { healthyResources } from './fixture-resources.mjs';
import {
  effectiveHubFleetPolicy,
  fleetPolicy,
  leadFleetPolicy,
} from '../server/lib/parallelism.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { loadFunctions, loadTui } from './ui-vm.mjs';

test('unit: leadFleetPolicy & effectiveHubFleetPolicy resolve pinned, unpinned, custom cap, and mixed-lead hubs', () => {
  const baseState = {
    fleetMode: 'normal',
    fleetCustomLimit: null,
    fleetLimits: { normal: 4, extra: 8, max: null },
    leads: [],
  };

  const unpinned = { id: 'l-def', parallelism: 'normal', fleetModePinned: false };
  assert.deepEqual(leadFleetPolicy(unpinned, baseState), { mode: 'normal', customLimit: null, maxAgents: 4 });
  assert.deepEqual(leadFleetPolicy(unpinned, { ...baseState, fleetMode: 'max' }), { mode: 'max', customLimit: null, maxAgents: null });

  const offLead = { id: 'l-off', parallelism: 'off', fleetCustomLimit: null, fleetModePinned: true };
  const nativeLead = { id: 'l-nat', parallelism: 'native', fleetCustomLimit: null, fleetModePinned: true };
  const maxLead = { id: 'l-max', parallelism: 'max', fleetCustomLimit: null, fleetModePinned: true };
  const capLead = { id: 'l-cap', parallelism: 'normal', fleetCustomLimit: 2, fleetModePinned: true };
  const twinLead = { id: 'l-twin', parallelism: 'twin', fleetCustomLimit: null, fleetModePinned: true };

  assert.deepEqual(leadFleetPolicy(offLead, { ...baseState, fleetMode: 'max' }), { mode: 'off', customLimit: null, maxAgents: 0 });
  assert.deepEqual(leadFleetPolicy(nativeLead, { ...baseState, fleetMode: 'max' }), { mode: 'native', customLimit: null, maxAgents: 1 });
  assert.deepEqual(leadFleetPolicy(maxLead, { ...baseState, fleetMode: 'off' }), { mode: 'max', customLimit: null, maxAgents: null });
  assert.deepEqual(leadFleetPolicy(capLead, { ...baseState, fleetMode: 'off' }), { mode: 'normal', customLimit: 2, maxAgents: 2 });
  assert.deepEqual(leadFleetPolicy(twinLead, { ...baseState, fleetMode: 'off' }), { mode: 'twin', customLimit: null, maxAgents: 4 });

  assert.deepEqual(effectiveHubFleetPolicy({ ...baseState, leads: [unpinned] }), fleetPolicy(baseState));
  assert.deepEqual(
    effectiveHubFleetPolicy({ ...baseState, fleetMode: 'off', leads: [offLead, maxLead] }),
    { mode: 'max', customLimit: null, maxAgents: null },
  );
  assert.deepEqual(
    effectiveHubFleetPolicy({ ...baseState, fleetMode: 'max', leads: [offLead] }),
    { mode: 'off', customLimit: null, maxAgents: 0 },
  );
  assert.deepEqual(
    effectiveHubFleetPolicy({ ...baseState, fleetMode: 'max', leads: [offLead, nativeLead] }),
    { mode: 'native', customLimit: null, maxAgents: 1 },
  );
});

test('simultaneous leads run isolated Off, Native, Twin, Standard, and Max-Ship modes and survive restart', { timeout: 90_000 }, async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-per-lead-fleet-'));
  const prevOpMcp = process.env.TEHARNESS_OPERATOR_MCP_CONFIG;
  const opMcpPath = path.join(stateDir, 'operator-mcp.json');
  fs.writeFileSync(opMcpPath, JSON.stringify({ mcpServers: { fleet: { command: 'fake-fleet', args: [] } } }));
  process.env.TEHARNESS_OPERATOR_MCP_CONFIG = opMcpPath;
  afterLifo(t, () => {
    if (prevOpMcp === undefined) delete process.env.TEHARNESS_OPERATOR_MCP_CONFIG;
    else process.env.TEHARNESS_OPERATOR_MCP_CONFIG = prevOpMcp;
    rmDirResilient(stateDir);
  });

  const seenSpawns = [];
  const heldProcesses = [];

  const emitClaudeTurn = (proc, text, sessionId, { keepAlive = false } = {}) => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId, usage: { input_tokens: 2, output_tokens: 3 } }),
    ];
    if (keepAlive) {
      proc.stdout.write(lines.join('\n') + '\n');
      return;
    }
    proc.stdout.end(lines.join('\n') + '\n');
    proc.stderr.end();
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    proc.emit('close', 0, null);
  };

  const makeServer = () => createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    attachConnectors: true,
    disableRemoteProbes: true,
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl(command, args = [], opts = {}) {
      const proc = Object.assign(new EventEmitter(), {
        pid: 90000 + seenSpawns.length,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        kill() {
          if (this.exitCode === null) {
            this.exitCode = 0;
            this.stdout.end();
            this.stderr.end();
            this.emit('exit', 0, 'SIGTERM');
            this.emit('close', 0, 'SIGTERM');
          }
        },
      });
      const inspectSpawn = (promptText) => {
        const mcpIdx = args.indexOf('--mcp-config');
        const mcpPath = (mcpIdx >= 0 ? args[mcpIdx + 1] : null) || opts.env?.TEHARNESS_MCP_CONFIG || null;
        let mcpServers = {};
        if (mcpPath && fs.existsSync(mcpPath)) {
          try { mcpServers = JSON.parse(fs.readFileSync(mcpPath, 'utf8')).mcpServers || {}; } catch {}
        }
        const disIdx = args.indexOf('--disallowedTools');
        const disallowed = disIdx >= 0 ? String(args[disIdx + 1] || '') : '';
        const rec = {
          command,
          args: [...args],
          prompt: promptText,
          hasFleetMcp: Boolean(mcpServers.fleet),
          fleetLevel: opts.env?.TEHARNESS_FLEET_LEVEL || null,
          fleetMaxAgents: opts.env?.TEHARNESS_FLEET_MAX_AGENTS || null,
          disallowed,
          leadId: opts.env?.TEHARNESS_LEAD_ID || null,
        };
        seenSpawns.push(rec);
        return rec;
      };
      const replyTextFor = (promptText) => {
        if (promptText.includes('TWIN: AGREE') || promptText.includes('Check this answer')) {
          return 'TWIN: AGREE\nChecked and verified read-only.';
        }
        const tag = (promptText.match(/(?:OFF|MAX|TWIN)_TURN_CHECK/) || [])[0] || promptText.slice(0, 60);
        return `Completed: ${tag}`;
      };

      const isStreamInput = args.includes('--input-format') && args.includes('stream-json');
      if (isStreamInput) {
        let buf = '';
        proc.stdin.on('data', (chunk) => {
          buf += String(chunk);
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let promptText = line;
            try {
              const parsed = JSON.parse(line);
              const content = parsed?.message?.content;
              if (Array.isArray(content)) promptText = content.map((c) => c?.text || '').join('\n');
              else if (typeof content === 'string') promptText = content;
            } catch {}
            inspectSpawn(promptText);
            if (promptText.includes('HOLD_WORKER')) {
              heldProcesses.push({
                prompt: promptText,
                finish: (text = 'Held worker complete.') => emitClaudeTurn(proc, text, `w-${seenSpawns.length}`, { keepAlive: true }),
              });
              continue;
            }
            const sid = `sess-${seenSpawns.length}`;
            const out = replyTextFor(promptText);
            setImmediate(() => emitClaudeTurn(proc, out, sid, { keepAlive: true }));
          }
        });
      } else {
        const chunks = [];
        let handled = false;
        const handleOneShot = () => {
          if (handled) return;
          handled = true;
          const stdinText = Buffer.concat(chunks).toString('utf8');
          const promptArgIdx = args.indexOf('-p');
          const promptText = stdinText || (promptArgIdx >= 0 ? String(args[promptArgIdx + 1] || '') : '');
          inspectSpawn(promptText);
          if (promptText.includes('HOLD_WORKER')) {
            heldProcesses.push({
              prompt: promptText,
              finish: (text = 'Held worker complete.') => emitClaudeTurn(proc, text, `w-${seenSpawns.length}`),
            });
            return;
          }
          const sid = `sess-${seenSpawns.length}`;
          const out = replyTextFor(promptText);
          setImmediate(() => emitClaudeTurn(proc, out, sid));
        };
        proc.stdin.on('data', (d) => chunks.push(d));
        proc.stdin.on('end', handleOneShot);
      }
      return proc;
    },
  });

  let harness = makeServer();
  afterLifo(t, async () => {
    while (heldProcesses.length) {
      try { heldProcesses.shift().finish(); } catch {}
    }
    await harness?.close().catch(() => {});
  });
  let { url } = await harness.listen();
  const authHeaders = () => {
    const tok = readOperatorToken(stateDir);
    return tok ? { authorization: `Bearer ${tok}` } : {};
  };
  const api = async (p, method = 'GET', body, extraHeaders = {}) => {
    const res = await fetch(`${url}${p}`, {
      method,
      headers: { 'content-type': 'application/json', origin: url, ...authHeaders(), ...extraHeaders },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };
  const getLead = async (id) => (await api('/api/state')).json.leads.find((l) => l.id === id);
  const until = async (label, fn, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  assert.equal((await api('/api/state')).json.fleetMode, 'normal');

  // Spawn 5 leads with distinct modes on the SAME hub:
  const offRes = await api('/api/leads', 'POST', { name: 'Lead Off', provider: 'claude', workspace: stateDir, parallelism: 'off' });
  const natRes = await api('/api/leads', 'POST', { name: 'Lead Native', provider: 'claude', workspace: stateDir, parallelism: 'native' });
  const maxRes = await api('/api/leads', 'POST', { name: 'Lead Max', provider: 'claude', workspace: stateDir, parallelism: 'max' });
  const twinRes = await api('/api/leads', 'POST', { name: 'Lead Twin', provider: 'claude', workspace: stateDir, parallelism: 'twin' });
  const defRes = await api('/api/leads', 'POST', { name: 'Lead Default', provider: 'claude', workspace: stateDir });

  for (const r of [offRes, natRes, maxRes, twinRes, defRes]) {
    assert.equal(r.status, 201, JSON.stringify(r));
  }
  const offId = offRes.json.lead.id;
  const natId = natRes.json.lead.id;
  const maxId = maxRes.json.lead.id;
  const twinId = twinRes.json.lead.id;
  const defId = defRes.json.lead.id;

  const st1 = (await api('/api/state')).json;
  assert.equal(st1.fleetMode, 'normal', 'creating per-lead modes never mutates hub default');
  assert.equal(st1.leads.find((l) => l.id === offId).parallelism, 'off');
  assert.equal(st1.leads.find((l) => l.id === natId).parallelism, 'native');
  assert.equal(st1.leads.find((l) => l.id === maxId).parallelism, 'max');
  assert.equal(st1.leads.find((l) => l.id === twinId).parallelism, 'twin');
  assert.equal(st1.leads.find((l) => l.id === defId).parallelism, 'normal');

  // Invalid Fleet mode / cap combinations rejected cleanly on PATCH /api/leads/:id
  assert.equal((await api(`/api/leads/${offId}`, 'PATCH', { parallelism: 'not-a-mode' })).status, 400);
  assert.equal((await api(`/api/leads/${offId}`, 'PATCH', { parallelism: 'off', fleetCustomLimit: 3 })).status, 400);
  assert.equal((await api(`/api/leads/${maxId}`, 'PATCH', { fleetCustomLimit: -2 })).status, 400);

  // 1. Run simultaneous turns on Lead Off, Lead Max, and Lead Twin!
  seenSpawns.length = 0;
  await Promise.all([
    api(`/api/leads/${offId}/message`, 'POST', { text: 'OFF_TURN_CHECK' }),
    api(`/api/leads/${maxId}/message`, 'POST', { text: 'MAX_TURN_CHECK' }),
    api(`/api/leads/${twinId}/message`, 'POST', { text: 'TWIN_TURN_CHECK' }),
  ]);

  await until('Off, Max, and Twin turns to complete', async () => {
    const s = (await api('/api/state')).json;
    const lOff = s.leads.find((l) => l.id === offId);
    const lMax = s.leads.find((l) => l.id === maxId);
    const lTwin = s.leads.find((l) => l.id === twinId);
    const doneOff = lOff.status !== 'working' && lOff.messages.some((m) => m.role === 'assistant' && m.text.includes('OFF_TURN_CHECK'));
    const doneMax = lMax.status !== 'working' && lMax.messages.some((m) => m.role === 'assistant' && m.text.includes('MAX_TURN_CHECK'));
    const doneTwin = lTwin.status !== 'working' && lTwin.twinCycle?.status === 'done' && lTwin.messages.some((m) => m.kind === 'twin-note');
    return doneOff && doneMax && doneTwin;
  });

  const offRun = seenSpawns.find((r) => r.prompt.includes('OFF_TURN_CHECK'));
  const maxRun = seenSpawns.find((r) => r.prompt.includes('MAX_TURN_CHECK'));
  assert.ok(offRun, 'Lead Off ran');
  assert.ok(maxRun, 'Lead Max ran');

  // Lead Off: subagents disallowed, NO Fleet MCP, env level=off/0, NO twin lead
  assert.match(offRun.disallowed, /Agent|Task/, 'Lead Off disables Claude subagents');
  assert.equal(offRun.hasFleetMcp, false, 'Lead Off strips Fleet MCP from lead catalog');
  assert.equal(offRun.fleetLevel, 'off');
  assert.equal(offRun.fleetMaxAgents, '0');
  assert.equal((await getLead(offId)).twinLeadId, undefined, 'Lead Off spawns no twin');

  // Lead Max: subagents NOT blocked, Fleet MCP attached, env level=max/dynamic, Max-Ship guidance, NO twin lead
  assert.equal(offRun.disallowed !== maxRun.disallowed, true, 'Lead Max does not block subagents');
  assert.equal(maxRun.hasFleetMcp, true, 'Lead Max keeps Fleet MCP in lead catalog');
  assert.equal(maxRun.fleetLevel, 'max');
  assert.equal(maxRun.fleetMaxAgents, 'dynamic');
  assert.match(maxRun.prompt, /Max-Ship|submit every independently deliverable contract/i);
  assert.equal((await getLead(maxId)).twinLeadId, undefined, 'Lead Max spawns no twin');

  // Lead Twin: spawned hidden read-only twin (not listed in state.leads)
  const stAfterTurns = (await api('/api/state')).json;
  assert.ok(stAfterTurns.leads.every((l) => !l.twinOf), 'hidden twin never appears in public lead list');
  assert.ok(stAfterTurns.leads.find((l) => l.id === twinId).twinLeadId, 'Lead Twin recorded its twinLeadId');

  // 2. Concurrent Worker Dispatch Isolation:
  //    - Lead Off: 0 workers allowed (429 parallelism_limit)
  //    - Lead Max: 3 concurrent workers ALL admitted at the exact same time
  //    - Lead Native: admits 1 worker and REFUSES 2nd (429 parallelism_limit) even while Lead Max runs 3 workers!
  const offWork = await api(`/api/leads/${offId}/dispatch-worker`, 'POST', {
    objective: 'HOLD_WORKER off-blocked', provider: 'claude', folder: stateDir, mode: 'READ',
  });
  assert.equal(offWork.status, 429);
  assert.equal(offWork.json.error, 'parallelism_limit');

  const maxW1 = await api(`/api/leads/${maxId}/dispatch-worker`, 'POST', { objective: 'HOLD_WORKER max-1', provider: 'claude', folder: stateDir, mode: 'READ' });
  const maxW2 = await api(`/api/leads/${maxId}/dispatch-worker`, 'POST', { objective: 'HOLD_WORKER max-2', provider: 'claude', folder: stateDir, mode: 'READ' });
  const maxW3 = await api(`/api/leads/${maxId}/dispatch-worker`, 'POST', { objective: 'HOLD_WORKER max-3', provider: 'claude', folder: stateDir, mode: 'READ' });
  assert.equal(maxW1.json.ok, true, JSON.stringify(maxW1));
  assert.equal(maxW2.json.ok, true, JSON.stringify(maxW2));
  assert.equal(maxW3.json.ok, true, JSON.stringify(maxW3));

  const natW1 = await api(`/api/leads/${natId}/dispatch-worker`, 'POST', { objective: 'HOLD_WORKER nat-1', provider: 'claude', folder: stateDir, mode: 'READ' });
  assert.equal(natW1.json.ok, true, JSON.stringify(natW1));
  const natW2 = await api(`/api/leads/${natId}/dispatch-worker`, 'POST', { objective: 'HOLD_WORKER nat-2', provider: 'claude', folder: stateDir, mode: 'READ' });
  assert.equal(natW2.status, 429, 'Native lead refuses 2nd concurrent worker even while Max-Ship lead is uncapped');
  assert.equal(natW2.json.error, 'parallelism_limit');

  // Per-lead custom cap (2f) queues a 3rd worker on THAT lead while Lead Max remains uncapped!
  assert.equal((await api(`/api/leads/${defId}`, 'PATCH', { parallelism: 'normal', fleetCustomLimit: 2 })).status, 200);
  const capW1 = await api(`/api/leads/${defId}/dispatch-worker`, 'POST', { objective: 'HOLD_WORKER cap-1', provider: 'claude', folder: stateDir, mode: 'READ' });
  const capW2 = await api(`/api/leads/${defId}/dispatch-worker`, 'POST', { objective: 'HOLD_WORKER cap-2', provider: 'claude', folder: stateDir, mode: 'READ' });
  const capW3 = await api(`/api/leads/${defId}/dispatch-worker`, 'POST', { objective: 'HOLD_WORKER cap-3', provider: 'claude', folder: stateDir, mode: 'READ' });
  assert.equal(capW1.json.ok, true);
  assert.equal(capW2.json.ok, true);
  assert.equal(capW3.status, 202, '3rd worker on 2f-capped lead queues cleanly');
  assert.equal(capW3.json.worker.status, 'waiting-for-resources');

  // Drain held workers (including capW3 once it automatically resumes after a 2f slot frees up)
  await until('all held workers to complete', async () => {
    while (heldProcesses.length) heldProcesses.shift().finish();
    const s = (await api('/api/state')).json;
    return s.leads.every((l) => (l.workers || []).every((w) => w.status !== 'running' && w.status !== 'waiting-for-resources'));
  });
  assert.equal((await api(`/api/leads/${defId}`, 'PATCH', { fleetModePinned: false })).status, 200);

  // 3. Per-lead custom cap (6f) on Lead Max via PATCH does NOT alter hub default or any other lead
  const capPatch = await api(`/api/leads/${maxId}`, 'PATCH', { parallelism: 'max', fleetCustomLimit: 6 });
  assert.equal(capPatch.status, 200);
  assert.equal(capPatch.json.lead.parallelism, 'max');
  assert.equal(capPatch.json.lead.fleetCustomLimit, 6);
  assert.equal(capPatch.json.state.fleetMode, 'normal', 'hub default unchanged');
  assert.equal(capPatch.json.state.fleetCustomLimit, null, 'hub default custom cap unchanged');
  assert.equal(capPatch.json.state.leads.find((l) => l.id === offId).parallelism, 'off', 'Lead Off unchanged');

  // 4. Changing hub default updates ONLY unpinned Lead Default; pinned leads stay isolated
  const defChange = await api('/api/settings', 'POST', { fleetMode: 'extra' });
  assert.equal(defChange.status, 200);
  assert.equal(defChange.json.state.fleetMode, 'extra');
  assert.equal(defChange.json.state.leads.find((l) => l.id === defId).parallelism, 'extra', 'unpinned lead inherits updated hub default');
  assert.equal(defChange.json.state.leads.find((l) => l.id === offId).parallelism, 'off', 'pinned Lead Off untouched by hub default change');
  assert.equal(defChange.json.state.leads.find((l) => l.id === natId).parallelism, 'native', 'pinned Lead Native untouched');
  assert.equal(defChange.json.state.leads.find((l) => l.id === maxId).parallelism, 'max', 'pinned Lead Max untouched');
  assert.equal(defChange.json.state.leads.find((l) => l.id === maxId).fleetCustomLimit, 6, 'pinned Lead Max cap untouched');
  assert.equal(defChange.json.state.leads.find((l) => l.id === twinId).parallelism, 'twin', 'pinned Lead Twin untouched');

  // 5. Fork inherits parent lead's pinned mode + cap without altering hub default
  const forkRes = await api(`/api/leads/${maxId}/fork`, 'POST', { name: 'Forked Max' });
  assert.equal(forkRes.status, 201, JSON.stringify(forkRes));
  const forkId = forkRes.json.lead.id;
  assert.equal(forkRes.json.lead.parallelism, 'max');
  assert.equal(forkRes.json.lead.fleetCustomLimit, 6);
  assert.equal(forkRes.json.lead.fleetModePinned, true);

  // 6. Unpin Lead Off back to hub default ('extra'), then re-pin to 'off'
  const unpinRes = await api(`/api/leads/${offId}`, 'PATCH', { fleetModePinned: false });
  assert.equal(unpinRes.status, 200);
  assert.equal(unpinRes.json.lead.parallelism, 'extra');
  assert.equal(unpinRes.json.lead.fleetModePinned, false);
  assert.equal((await api(`/api/leads/${offId}`, 'PATCH', { parallelism: 'off' })).status, 200);

  // 7. Hub Restart Persistence: every lead keeps its own Fleet mode & custom cap!
  await harness.close();
  harness = makeServer();
  ({ url } = await harness.listen());
  const reloaded = (await api('/api/state')).json;
  assert.equal(reloaded.fleetMode, 'extra', 'hub default persisted across restart');
  assert.equal(reloaded.leads.find((l) => l.id === offId).parallelism, 'off');
  assert.equal(reloaded.leads.find((l) => l.id === natId).parallelism, 'native');
  assert.equal(reloaded.leads.find((l) => l.id === maxId).parallelism, 'max');
  assert.equal(reloaded.leads.find((l) => l.id === maxId).fleetCustomLimit, 6);
  assert.equal(reloaded.leads.find((l) => l.id === twinId).parallelism, 'twin');
  assert.equal(reloaded.leads.find((l) => l.id === defId).parallelism, 'extra');
  assert.equal(reloaded.leads.find((l) => l.id === forkId).parallelism, 'max');
  assert.equal(reloaded.leads.find((l) => l.id === forkId).fleetCustomLimit, 6);
});

test('TUI and Web Fleet selectors target the active lead independently and support /fleet default <mode>', async () => {
  // TUI verification
  const tuiCalls = [];
  const tui = loadTui({
    fetch: async (url, init = {}) => {
      const u = new URL(url);
      const body = init.body ? JSON.parse(init.body) : null;
      tuiCalls.push({ method: init.method || 'GET', pathname: u.pathname, body });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  tui.ui.view = 'leads';
  tui.ui.composerTarget = 'main';
  tui.ui.server = {
    fleetMode: 'normal',
    fleetCustomLimit: null,
    fleetLimits: { normal: null, extra: null, max: null },
    parallelismLevels: { off: 0, native: 1, normal: null, extra: null, max: null, twin: null },
    activeLeadId: 'lead-a',
    sideLeadIds: ['lead-b'],
    leads: [
      { id: 'lead-a', name: 'Lead A', provider: 'claude', model: 'claude-sonnet-4-6', mode: 'ACT', effort: 'high', parallelism: 'off', fleetMode: 'off', fleetCustomLimit: null, fleetModePinned: true, status: 'ready', messages: [], workers: [] },
      { id: 'lead-b', name: 'Lead B', provider: 'codex', model: 'gpt-5.4', mode: 'ACT', effort: 'high', parallelism: 'max', fleetMode: 'max', fleetCustomLimit: 8, fleetModePinned: true, status: 'ready', messages: [], workers: [] },
    ],
  };

  await tui.handleSlashCommand('/fleet max');
  tui.ui.composerTarget = 'lead-b';
  await tui.handleSlashCommand('/fleet twin');
  await tui.handleSlashCommand('/fleet default off');
  await tui.handleSlashCommand('/fleet default');

  assert.deepEqual(tuiCalls.filter((c) => ['PATCH', 'POST'].includes(c.method)), [
    { method: 'PATCH', pathname: '/api/leads/lead-a', body: { parallelism: 'max', fleetCustomLimit: null } },
    { method: 'PATCH', pathname: '/api/leads/lead-b', body: { parallelism: 'twin', fleetCustomLimit: null } },
    { method: 'POST', pathname: '/api/settings', body: { fleetMode: 'off', fleetCustomLimit: null } },
    { method: 'PATCH', pathname: '/api/leads/lead-b', body: { fleetModePinned: false } },
  ]);

  // Web UI verification
  const webCalls = [];
  const webState = {
    fleetMode: 'normal',
    fleetCustomLimit: null,
    parallelismLevels: { off: 0, native: 1, normal: null, extra: null, max: null, twin: null },
    activeLeadId: 'lead-a',
    leads: [
      { id: 'lead-a', name: 'Lead A', parallelism: 'off', fleetMode: 'off', fleetCustomLimit: null, fleetModePinned: true },
      { id: 'lead-b', name: 'Lead B', parallelism: 'max', fleetMode: 'max', fleetCustomLimit: 6, fleetModePinned: true },
    ],
  };
  const web = loadFunctions('web/app.js', [
    'resolveParallelismId', 'getParallelismCap', 'getLeadFleetMode', 'getLeadFleetCustomLimit',
    'getParallelismLabel', 'setFleetSelection', 'stepFleetSelection',
  ], {
    state: webState,
    DEFAULT_PARALLELISM_CAPS: { off: 0, native: 1, normal: null, extra: null, max: null, twin: null },
    PARALLELISM_LEVELS: [['off', 'Off'], ['native', 'Native'], ['normal', 'Standard'], ['extra', 'Efficient-Fast'], ['max', 'Max-Ship'], ['twin', 'Twin']],
    PARALLELISM_IDS: ['off', 'native', 'normal', 'extra', 'max', 'twin'],
    PARALLELISM_ALIASES: { off: 'off', native: 'native', normal: 'normal', standard: 'normal', extra: 'extra', max: 'max', 'max-ship': 'max', twin: 'twin' },
    activeLead: () => webState.leads.find((l) => l.id === webState.activeLeadId) || null,
    showToast: () => {},
    api: async (pathname, method = 'GET', body = null) => {
      webCalls.push({ method, pathname, body });
      return { ok: true };
    },
  });

  assert.equal(web.getLeadFleetMode(webState.leads[0]), 'off');
  assert.equal(web.getLeadFleetMode(webState.leads[1]), 'max');
  assert.equal(web.getParallelismLabel('max', web.getLeadFleetCustomLimit(webState.leads[1])), '6f');
  assert.equal(web.getParallelismLabel('off', web.getLeadFleetCustomLimit(webState.leads[0])), 'Off');

  web.setFleetSelection('max');
  webState.activeLeadId = 'lead-b';
  web.setFleetSelection('4f');
  web.setFleetSelection('default twin');
  web.setFleetSelection('default');
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(JSON.parse(JSON.stringify(webCalls)), [
    { method: 'PATCH', pathname: '/api/leads/lead-a', body: { parallelism: 'max', fleetCustomLimit: null } },
    { method: 'PATCH', pathname: '/api/leads/lead-b', body: { parallelism: 'max', fleetCustomLimit: 4 } },
    { method: 'POST', pathname: '/api/settings', body: { fleetMode: 'twin', fleetCustomLimit: null } },
    { method: 'PATCH', pathname: '/api/leads/lead-b', body: { fleetModePinned: false } },
  ]);
});
