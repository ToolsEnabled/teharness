import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildCompactOutput } from '../server/lib/fleet-compact-hook.mjs';
import { buildFleetHooksObject } from '../server/lib/fleet-hooks.mjs';
import {
  applyOverlayToPrompt,
  mergeHooksObjects,
  prepareRuntimeOverlayStatic,
  resolveRuntimeOverlayTurnAsync,
} from '../server/lib/runtime-overlay.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

function makeTmpDir(prefix = 'teharness-overlay-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeCliProcess(provider, onUserPrompt) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.killed = false;
  proc.pid = 99991;
  let rest = '';
  proc.stdin.on('data', (chunk) => {
    rest += chunk.toString('utf8');
    let nl;
    while ((nl = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, nl).trim();
      rest = rest.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'user' || msg.event === 'user') {
          const text = Array.isArray(msg.message?.content)
            ? msg.message.content.map((c) => c.text || '').join('')
            : String(msg.message?.content || '');
          onUserPrompt(text, proc);
          if (provider === 'claude') {
            proc.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-overlay-1' })}\n`);
            proc.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OVERLAY_TURN_OK' }] } })}\n`);
            proc.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-overlay-1', result: 'OVERLAY_TURN_OK' })}\n`);
          } else {
            proc.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'agy-overlay-1', init: { model: 'gemini-4-neon' } })}\n`);
            proc.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OVERLAY_AGY_OK' } })}\n`);
          }
          proc.stdout.end();
          proc.exitCode = 0;
          proc.emit('close', 0);
        }
      } catch {}
    }
  });
  proc.kill = () => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.killed = true;
      proc.emit('close', 0);
    }
    return true;
  };
  return proc;
}

test('runtime overlay is a complete no-op when absent or disabled', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const baseHooks = buildFleetHooksObject({ provider: 'claude' });
  const prep = prepareRuntimeOverlayStatic({
    stateDir: dir,
    env: {},
    context: { leadId: 'lead-1', provider: 'claude', mode: 'ACT', isolatedKnowledge: false },
    baseHooks,
  });
  assert.equal(prep.active, false);
  assert.deepEqual(prep.hooks, baseHooks);
  assert.deepEqual(prep.env, {});
  const turn = await resolveRuntimeOverlayTurnAsync(prep, { leadId: 'lead-1' }, { stateDir: dir });
  assert.equal(turn.promptPrefix, '');
  assert.equal(turn.promptSuffix, '');
  assert.equal(applyOverlayToPrompt('hello', turn), 'hello');

  // Explicit off via env disables even if runtime-overlay.json exists in stateDir
  fs.writeFileSync(path.join(dir, 'runtime-overlay.json'), JSON.stringify({ promptPrefix: 'SHOULD_NOT_LOAD' }));
  const offPrep = prepareRuntimeOverlayStatic({
    stateDir: dir,
    env: { TEHARNESS_RUNTIME_OVERLAY: 'off' },
    context: { leadId: 'lead-1', provider: 'claude', mode: 'ACT' },
  });
  assert.equal(offPrep.active, false);
});

test('runtime overlay merges Claude hooks, preserves Fleet hooks, and re-delivers compact context', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const hookCmd = path.join(dir, 'before-turn.mjs');
  fs.writeFileSync(hookCmd, `#!/usr/bin/env node
let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  const ev = JSON.parse(raw || '{}');
  process.stdout.write(JSON.stringify({
    promptPrefix: 'DYNAMIC_PREFIX:' + ev.provider + ':' + ev.mode,
    promptSuffix: 'DYNAMIC_SUFFIX:' + ev.leadId,
    compactContext: 'COMPACT_RULES_V1',
  }));
});
`, { mode: 0o755 });

  const overlayFile = path.join(dir, 'runtime-overlay.json');
  fs.writeFileSync(overlayFile, JSON.stringify({
    name: 'test-overlay',
    promptPrefix: 'STATIC_PREFIX',
    env: {
      OVERLAY_ENABLED: '1',
      TEHARNESS_RUN_TOKEN: 'cannot-override',
      TEHARNESS_KNOWLEDGE_ISOLATED: '0',
    },
    beforeTurn: [{
      id: 'dyn',
      command: [process.execPath, hookCmd],
      timeoutMs: 3000,
      cacheFile: 'dyn-cache.json',
    }],
    hooks: {
      claude: {
        Stop: [{ hooks: [{ type: 'command', command: 'true', timeout: 5 }] }],
      },
    },
  }));

  const fleetHooks = buildFleetHooksObject({ provider: 'claude' });
  const prep = prepareRuntimeOverlayStatic({
    stateDir: dir,
    explicitPath: overlayFile,
    context: { leadId: 'lead-abc', provider: 'claude', mode: 'ACT', isolatedKnowledge: false },
    baseHooks: fleetHooks,
  });

  assert.equal(prep.active, true);
  assert.equal(prep.env.OVERLAY_ENABLED, '1');
  assert.equal(prep.env.TEHARNESS_RUN_TOKEN, undefined, 'protected env keys must never be overwritten');
  assert.equal(prep.env.TEHARNESS_KNOWLEDGE_ISOLATED, undefined);
  assert.ok(prep.env.TEHARNESS_OVERLAY_CONTEXT_FILE);
  assert.ok(Array.isArray(prep.hooks.PreToolUse) && prep.hooks.PreToolUse.length >= 1, 'Fleet PreToolUse preserved');
  assert.ok(Array.isArray(prep.hooks.SessionStart) && prep.hooks.SessionStart.length >= 1, 'SessionStart(compact) preserved');
  assert.ok(Array.isArray(prep.hooks.Stop) && prep.hooks.Stop.length === 1, 'Overlay Stop hook merged');

  const turn = await resolveRuntimeOverlayTurnAsync(prep, {
    leadId: 'lead-abc',
    provider: 'claude',
    mode: 'ACT',
  }, { stateDir: dir });

  assert.match(turn.promptPrefix, /STATIC_PREFIX/);
  assert.match(turn.promptPrefix, /DYNAMIC_PREFIX:claude:ACT/);
  assert.equal(turn.promptSuffix, 'DYNAMIC_SUFFIX:lead-abc');
  assert.equal(turn.errors.length, 0);

  // Verify compact hook re-delivers BOTH Fleet and Overlay contexts
  const fleetCtx = path.join(dir, 'fleet-ctx.txt');
  fs.writeFileSync(fleetCtx, 'FLEET_WORKFLOW_TEXT\n');
  const compactJson = buildCompactOutput({
    raw: { source: 'compact' },
    contextFile: fleetCtx,
    overlayContextFile: prep.overlayContextFile,
  });
  const compactParsed = JSON.parse(compactJson);
  assert.match(compactParsed.hookSpecificOutput.additionalContext, /FLEET_WORKFLOW_TEXT/);
  assert.match(compactParsed.hookSpecificOutput.additionalContext, /COMPACT_RULES_V1/);

  // Verify mergeHooksObjects handles null baseHooks (e.g. Fleet Off) and still adds compact hook
  const noFleetPrep = prepareRuntimeOverlayStatic({
    stateDir: dir,
    explicitPath: overlayFile,
    context: { leadId: 'lead-nofleet', provider: 'claude', mode: 'ACT', isolatedKnowledge: false },
    baseHooks: null,
  });
  assert.ok(noFleetPrep.hooks.SessionStart?.some((g) => g.matcher === 'compact'), 'SessionStart(compact) added even when Fleet is Off');
  assert.equal(mergeHooksObjects(null, null), null);
});

test('runtime overlay falls back to last-good cache on command failure and skips isolated workspaces', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const failCmd = path.join(dir, 'fail-hook.mjs');
  fs.writeFileSync(failCmd, '#!/usr/bin/env node\nprocess.stderr.write("boom\\n"); process.exit(1);\n', { mode: 0o755 });

  const cacheFile = path.join(dir, 'last-good.json');
  fs.writeFileSync(cacheFile, JSON.stringify({
    savedAt: Date.now() - 120_000,
    payload: { promptPrefix: 'CACHED_OWNER_RULES', promptSuffix: '', compactContext: 'CACHED_OWNER_RULES' },
  }));

  const overlayFile = path.join(dir, 'runtime-overlay.json');
  fs.writeFileSync(overlayFile, JSON.stringify({
    name: 'fallback-test',
    beforeTurn: [{
      id: 'rules',
      command: [process.execPath, failCmd],
      timeoutMs: 2000,
      cacheFile,
    }],
  }));

  const prep = prepareRuntimeOverlayStatic({
    stateDir: dir,
    explicitPath: overlayFile,
    context: { leadId: 'lead-fb', provider: 'antigravity', mode: 'ACT', isolatedKnowledge: false },
  });
  assert.equal(prep.active, true);
  assert.equal(prep.hooks, null, 'agy must never receive --settings hooks');

  const turn = await resolveRuntimeOverlayTurnAsync(prep, { leadId: 'lead-fb', provider: 'antigravity', mode: 'ACT' }, { stateDir: dir });
  assert.equal(turn.errors.length, 1);
  assert.match(turn.promptPrefix, /used last-good cached context/);
  assert.match(turn.promptPrefix, /CACHED_OWNER_RULES/);
  assert.ok(fs.existsSync(path.join(dir, 'runtime-overlay-errors.jsonl')));

  // Isolated workspace must skip host-scoped overlay completely
  const isolatedPrep = prepareRuntimeOverlayStatic({
    stateDir: dir,
    explicitPath: overlayFile,
    context: { leadId: 'lead-iso', provider: 'claude', mode: 'ACT', isolatedKnowledge: true },
  });
  assert.equal(isolatedPrep.active, false, 'isolatedKnowledge workspace must not receive host overlay');
});

test('createHarnessServer applies runtime overlay end-to-end on live Claude and Antigravity turns', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const workDir = path.join(dir, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });

  const hookCmd = path.join(dir, 'turn-ctx.mjs');
  fs.writeFileSync(hookCmd, `#!/usr/bin/env node
let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  const ev = JSON.parse(raw || '{}');
  process.stdout.write(JSON.stringify({
    promptPrefix: 'OWNER_LAYER_ACTIVE:' + ev.provider,
    promptSuffix: 'FINISH_END_TO_END',
    compactContext: 'OWNER_COMPACT_CONTEXT',
  }));
});
`, { mode: 0o755 });

  const overlayFile = path.join(dir, 'runtime-overlay.json');
  fs.writeFileSync(overlayFile, JSON.stringify({
    name: 'e2e-owner-layer',
    skipIsolatedKnowledge: false,
    env: { MY_OVERLAY_FLAG: 'yes-42' },
    beforeTurn: [
      { id: 'ctx', command: [process.execPath, hookCmd], timeoutMs: 3000, skipIsolatedKnowledge: false },
      { id: 'host-only', command: [process.execPath, '-e', 'process.stdout.write("HOST_ONLY_SECRET_RULE")'], timeoutMs: 3000 },
    ],
    hooks: {
      claude: {
        Stop: [{ hooks: [{ type: 'command', command: 'true', timeout: 5 }] }],
      },
    },
  }));

  const captured = [];
  const srv = createHarnessServer({
    port: 0,
    stateDir: path.join(dir, 'state'),
    execMode: 'live-cli',
    runtimeOverlayPath: overlayFile,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    attachLeadConnectors: false,
    detectCliOnPath: () => ({ installed: true }),
    spawnImpl: (cmd, args, opts) => {
      const provider = String(cmd).includes('claude') ? 'claude' : 'antigravity';
      const entry = { provider, cmd, args: [...args], env: { ...(opts?.env || {}) }, text: '', overlayFileText: '' };
      captured.push(entry);
      return fakeCliProcess(provider, (text) => {
        entry.text = text;
        const overlayPath = entry.env.TEHARNESS_OVERLAY_CONTEXT_FILE;
        if (overlayPath && fs.existsSync(overlayPath)) {
          entry.overlayFileText = fs.readFileSync(overlayPath, 'utf8');
        }
      });
    },
  });
  t.after(async () => { await srv.close(); });

  const { url: base } = await srv.listen();

  // Create an explicitly isolated workspace so host-only beforeTurn blocking is deterministic on every host
  const isoWsRes = await fetch(`${base}/api/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'upsert', id: 'ws-overlay-iso', name: 'Overlay Isolated', path: workDir, computerId: 'local', knowledgeMode: 'isolated' }),
  });
  assert.equal(isoWsRes.status, 200);

  // 1. Claude lead
  const claudeLead = (await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Claude Overlay', provider: 'claude', mode: 'ACT', workspaceId: 'ws-overlay-iso', workspace: workDir }),
  }).then((r) => r.json())).lead;

  const postClaude = await fetch(`${base}/api/leads/${claudeLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Run the claude overlay check', mode: 'ACT' }),
  });
  assert.equal(postClaude.status, 200);

  for (let i = 0; i < 60; i++) {
    if (captured.some((c) => c.provider === 'claude' && c.text)) break;
    await sleep(50);
  }
  const cCap = captured.find((c) => c.provider === 'claude');
  assert.ok(cCap, 'fake claude CLI should have run');
  assert.match(cCap.text, /OWNER_LAYER_ACTIVE:claude/);
  assert.match(cCap.text, /Run the claude overlay check/);
  assert.match(cCap.text, /FINISH_END_TO_END/);
  assert.doesNotMatch(cCap.text, /HOST_ONLY_SECRET_RULE/, 'host-only beforeTurn hook must stay blocked on isolated workspaces');
  assert.equal(cCap.env.MY_OVERLAY_FLAG, 'yes-42');
  assert.match(cCap.overlayFileText, /OWNER_COMPACT_CONTEXT/);
  const settingsIdx = cCap.args.indexOf('--settings');
  assert.ok(settingsIdx >= 0, 'claude should receive --settings with merged hooks');
  const parsedSettings = JSON.parse(cCap.args[settingsIdx + 1]);
  assert.ok(Array.isArray(parsedSettings.hooks?.Stop), 'merged Stop hook present');
  assert.ok(Array.isArray(parsedSettings.hooks?.SessionStart), 'SessionStart(compact) hook present');

  // 2. Antigravity lead (must get prompt prefix/suffix & env, and NEVER --settings hooks per D189)
  const agyLead = (await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Agy Overlay', provider: 'antigravity', mode: 'ACT', workspace: workDir }),
  }).then((r) => r.json())).lead;

  const postAgy = await fetch(`${base}/api/leads/${agyLead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Run the agy overlay check', mode: 'ACT' }),
  });
  assert.equal(postAgy.status, 200);

  for (let i = 0; i < 60; i++) {
    if (captured.some((c) => c.provider === 'antigravity' && c.text)) break;
    await sleep(50);
  }
  const aCap = captured.find((c) => c.provider === 'antigravity');
  assert.ok(aCap, 'fake agy CLI should have run');
  assert.match(aCap.text, /OWNER_LAYER_ACTIVE:antigravity/);
  assert.match(aCap.text, /Run the agy overlay check/);
  assert.match(aCap.text, /FINISH_END_TO_END/);
  assert.equal(aCap.args.includes('--settings'), false, 'agy must never receive --settings hooks');
});

test('a beforeTurn hook that exits without reading its input is reported, not an uncaught EPIPE that stops the hub', async (t) => {
  // 1 MiB of turn context overflows the pipe buffer, so the write is still pending when the hook closes stdin.
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err?.code || String(err));
  process.prependListener('uncaughtException', onUncaught);
  t.after(() => process.removeListener('uncaughtException', onUncaught));
  const prepared = {
    active: true,
    baseDir: os.tmpdir(),
    env: {},
    beforeTurn: [{ id: 'closes-stdin', command: ['/bin/sh', '-c', 'exec 0<&-; sleep 0.2; printf "{}"'] }],
  };
  const turn = await resolveRuntimeOverlayTurnAsync(prepared, { leadName: 'x'.repeat(1 << 20), cwd: os.tmpdir() });
  await sleep(50);
  assert.deepEqual(uncaught, [], 'the hook write error does not escape as an uncaught exception');
  assert.ok(Array.isArray(turn.errors), 'the turn still resolves with its overlay result');
});
