import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createFixtureChild } from './fixture-cli-child.mjs';
import {
  buildDriverLaunchSpec,
  createCliDriver,
  parseClaudeStreamLine,
} from '../server/lib/engine-drivers.mjs';
import {
  createNativeCommandsRegistry,
  parseNativeSlashInvocation,
} from '../server/lib/native-commands.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const settle = async (n = 6) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};

function makeFakeNdjsonChild() {
  const proc = createFixtureChild();
  const sent = [];
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        try { sent.push(JSON.parse(line)); } catch { sent.push(line); }
      }
    }
  });
  return {
    proc,
    sent,
    say: (obj) => proc.stdout.write(`${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`),
    finish: (code = 0) => {
      proc.exitCode = code;
      proc.stdout.end();
      proc.emit('exit', code);
      proc.emit('close', code);
    },
  };
}

async function waitFor(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('parseNativeSlashInvocation & resolveForProvider handle direct, fuzzy, escape hatches, and ignore file paths', () => {
  const swarm = parseNativeSlashInvocation('/swarm build the widgets');
  assert.deepEqual(swarm, {
    explicit: false,
    empty: false,
    cmd: '/swarm',
    name: 'swarm',
    args: 'build the widgets',
    passThroughText: '/swarm build the widgets',
  });

  const explicitNative = parseNativeSlashInvocation('/native /help extra');
  assert.equal(explicitNative.explicit, true);
  assert.equal(explicitNative.cmd, '/help');
  assert.equal(explicitNative.passThroughText, '/help extra');

  const doubleSlash = parseNativeSlashInvocation('//doctor status');
  assert.equal(doubleSlash.explicit, true);
  assert.equal(doubleSlash.cmd, '/doctor');
  assert.equal(doubleSlash.passThroughText, '/doctor status');

  // File paths must NEVER be misclassified as native slash commands.
  assert.equal(parseNativeSlashInvocation('/home/user/project/foo.mjs inspect this'), null);
  assert.equal(parseNativeSlashInvocation('normal prompt without leading slash'), null);

  // Hyphen-less alias resolution on Claude (`/codereview` -> `/code-review`).
  const reg = createNativeCommandsRegistry({ isProviderInstalled: () => false });
  const fuzzy = reg.resolveForProvider('claude', '/codereview --fix src/');
  assert.equal(fuzzy.cmd, '/code-review');
  assert.equal(fuzzy.passThroughText, '/code-review --fix src/');
  assert.equal(fuzzy.known, true);

  // Explicit `/native /codereview` keeps literal spelling untouched.
  const literal = reg.resolveForProvider('claude', '/native /codereview --fix');
  assert.equal(literal.cmd, '/codereview');
  assert.equal(literal.passThroughText, '/codereview --fix');
});

test('buildDriverLaunchSpec enables Antigravity slash commands only when requested, preserving default', () => {
  const def = buildDriverLaunchSpec('antigravity', { mode: 'ACT', actPermission: 'full' });
  assert.equal(def.args.includes('--disable-slash-commands'), true);

  const enabled = buildDriverLaunchSpec('antigravity', {
    mode: 'ACT',
    actPermission: 'full',
    enableSlashCommands: true,
  });
  assert.equal(enabled.args.includes('--disable-slash-commands'), false);
  assert.equal(enabled.args.includes('--dangerously-skip-permissions'), true);
});

test('Claude and Grok drivers passively report discovered native slash commands', async () => {
  const parsed = parseClaudeStreamLine({
    type: 'system',
    subtype: 'init',
    session_id: 'sess-1',
    slash_commands: ['code-review', 'simplify', 'my-custom-skill'],
  });
  assert.deepEqual(parsed[0]?.slashCommands, ['code-review', 'simplify', 'my-custom-skill']);

  const claudeCaptured = [];
  const claudeFake = makeFakeNdjsonChild();
  const claudeDriver = createCliDriver('claude', {
    cwd: process.cwd(),
    spawnImpl: () => claudeFake.proc,
    onNativeCommands: (list) => claudeCaptured.push(...list),
  });
  await claudeDriver.startThread({});
  await claudeDriver.sendTurn('/code-review');
  claudeFake.say({ type: 'system', subtype: 'init', session_id: 's1', slash_commands: ['code-review', 'custom-x'] });
  claudeFake.say({ type: 'result', subtype: 'success', result: 'ok', session_id: 's1' });
  claudeFake.finish(0);
  await settle();
  assert.deepEqual(claudeCaptured, ['code-review', 'custom-x']);

  const grokCaptured = [];
  const grokFake = makeFakeNdjsonChild();
  const grokDriver = createCliDriver('grok', {
    cwd: process.cwd(),
    spawnImpl: () => grokFake.proc,
    onNativeCommands: (list) => grokCaptured.push(...list),
  });
  await grokDriver.startThread({});
  await grokDriver.sendTurn('/deep-research compilers');
  await settle();
  grokFake.say({ jsonrpc: '2.0', id: grokFake.sent[0].id, result: { protocolVersion: 1 } });
  await settle();
  grokFake.say({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'deep-research', description: 'Deep research', input: { hint: '<topic>' } }],
      },
    },
  });
  grokFake.say({ jsonrpc: '2.0', id: grokFake.sent[1].id, result: { sessionId: 'grok-s1' } });
  await settle();
  assert.equal(grokCaptured.length, 1);
  assert.equal(grokCaptured[0].name, 'deep-research');
  assert.equal(grokFake.sent[2].method, 'session/prompt');
  assert.equal(grokFake.sent[2].params.prompt[0].text, '/deep-research compilers');
  grokFake.say({ jsonrpc: '2.0', id: grokFake.sent[2].id, result: { stopReason: 'end_turn' } });
  await settle();
  await grokDriver.close?.();
});

test('Codex driver dispatches native /review, /compact, /goal, /revert, /plan, and discovered skills via app-server RPCs', async () => {
  async function openCodex() {
    const fake = makeFakeNdjsonChild();
    const driver = createCliDriver('codex', { cwd: process.cwd(), spawnImpl: () => fake.proc });
    const events = [];
    driver.onEvent((e) => events.push(e));
    const opening = driver.startThread({});
    await settle();
    fake.say({ id: fake.sent[0].id, result: {} });
    await settle();
    const startReq = fake.sent.at(-1);
    fake.say({ id: startReq.id, result: { thread: { id: 'thr-codex-1' } } });
    await opening;
    return { fake, driver, events };
  }

  // 1. /review --base main
  {
    const { fake, driver } = await openCodex();
    const sending = driver.sendTurn('/review --base main', {
      nativeCommand: { name: 'review', cmd: '/review', args: '--base main', kind: 'rpc' },
    });
    await settle();
    const req = fake.sent.at(-1);
    assert.equal(req.method, 'review/start');
    assert.deepEqual(req.params.target, { type: 'baseBranch', branch: 'main' });
    fake.say({ id: req.id, result: { turn: { id: 'rev-1' } } });
    await sending;
    await driver.close?.();
  }

  // 2. /review (default uncommittedChanges)
  {
    const { fake, driver } = await openCodex();
    const sending = driver.sendTurn('/review', {
      nativeCommand: { name: 'review', cmd: '/review', args: '', kind: 'rpc' },
    });
    await settle();
    const req = fake.sent.at(-1);
    assert.equal(req.method, 'review/start');
    assert.deepEqual(req.params.target, { type: 'uncommittedChanges' });
    fake.say({ id: req.id, result: { turn: { id: 'rev-2' } } });
    await sending;
    await driver.close?.();
  }

  // 3. /compact -> thread/compact/start -> thread/compacted
  {
    const { fake, driver, events } = await openCodex();
    const sending = driver.sendTurn('/compact', {
      nativeCommand: { name: 'compact', cmd: '/compact', args: '', kind: 'rpc' },
    });
    await settle();
    const req = fake.sent.at(-1);
    assert.equal(req.method, 'thread/compact/start');
    fake.say({ id: req.id, result: {} });
    await sending;
    fake.say({ method: 'thread/compacted', params: { threadId: 'thr-codex-1' } });
    await settle();
    const done = events.find((e) => e.type === 'turn_completed');
    assert.equal(done?.status, 'completed');
    await driver.close?.();
  }

  // 4. /goal set
  {
    const { fake, driver, events } = await openCodex();
    const sending = driver.sendTurn('/goal ship release', {
      nativeCommand: { name: 'goal', cmd: '/goal', args: 'ship release', kind: 'rpc' },
    });
    await settle();
    const req = fake.sent.at(-1);
    assert.equal(req.method, 'thread/goal/set');
    assert.equal(req.params.objective, 'ship release');
    fake.say({ id: req.id, result: { goal: { objective: 'ship release', status: 'active' } } });
    await sending;
    await settle();
    assert.equal(events.find((e) => e.type === 'turn_completed')?.status, 'completed');
    await driver.close?.();
  }

  // 5. /plan -> readOnly sandboxPolicy
  {
    const { fake, driver } = await openCodex();
    const sending = driver.sendTurn('/plan design cache', {
      nativeCommand: { name: 'plan', cmd: '/plan', args: 'design cache', kind: 'rpc' },
    });
    await settle();
    const req = fake.sent.at(-1);
    assert.equal(req.method, 'turn/start');
    assert.deepEqual(req.params.sandboxPolicy, { type: 'readOnly' });
    assert.match(req.params.input[0].text, /design cache/);
    fake.say({ id: req.id, result: { turn: { id: 'plan-1' } } });
    await sending;
    await driver.close?.();
  }

  // 6. Codex skill -> SkillUserInput
  {
    const { fake, driver } = await openCodex();
    const sending = driver.sendTurn('/imagegen draw a mascot', {
      nativeCommand: {
        name: 'imagegen',
        cmd: '/imagegen',
        args: 'draw a mascot',
        kind: 'skill',
        skillPath: '/tmp/skills/imagegen/SKILL.md',
      },
    });
    await settle();
    const req = fake.sent.at(-1);
    assert.equal(req.method, 'turn/start');
    assert.deepEqual(req.params.input[0], {
      type: 'skill',
      name: 'imagegen',
      path: '/tmp/skills/imagegen/SKILL.md',
    });
    assert.deepEqual(req.params.input[1], { type: 'text', text: 'draw a mascot' });
    fake.say({ id: req.id, result: { turn: { id: 'sk-1' } } });
    await sending;
    await driver.close?.();
  }
});

test('Server /api/native-commands and live-cli verbatim pass-through across Antigravity, Claude, and preview', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-native-cmd-'));
  const stateDir = path.join(dir, 'state');
  const spawned = [];
  const compactRuns = [];
  let server;
  try {
    server = createHarnessServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      defaultWorkspace: dir,
      execMode: 'live-cli',
      readResources: healthyResources,
      detectCliOnPath: (bin) => ({ bin, installed: true }),
      disableDoctorMonitor: true,
      disableTeloginsWatch: true,
      nativeCommandsProbe: async (provider) => {
        if (provider === 'antigravity') {
          return [{ name: 'swarm', args: '<task>', desc: 'Swarm live', kind: 'slash' }, { name: 'custom-agy', args: '', desc: 'Custom AGY skill', kind: 'slash' }];
        }
        if (provider === 'claude') {
          return [{ name: 'code-review', args: '[--fix]', desc: 'Claude review live', kind: 'slash' }];
        }
        return null;
      },
      runImpl: async (cmd, args) => {
        compactRuns.push({ cmd, args });
        return { exitCode: 0, stdout: 'Compacted 12 messages', stderr: '' };
      },
      spawnImpl: (cmd, args) => {
        const fake = makeFakeNdjsonChild();
        spawned.push({ cmd, args, sent: fake.sent });
        // Drive appropriate CLI protocol based on binary name.
        fake.proc.stdin.on('data', () => {
          setImmediate(() => {
            const first = fake.sent[0];
            if (!first) return;
            if (String(cmd).includes('agy')) {
              fake.say({ event: 'init', conversation_id: 'agy-conv-99', init: { model: 'gemini-4-neon-xhigh' } });
              fake.say({ event: 'result', result: { status: 'SUCCESS', response: 'SWARM_OK' } });
              fake.finish(0);
            } else if (String(cmd).includes('claude')) {
              fake.say({
                type: 'system',
                subtype: 'init',
                session_id: 'claude-sess-77',
                slash_commands: ['code-review', 'my-live-claude-skill'],
              });
              fake.say({ type: 'result', subtype: 'success', result: 'REVIEW_OK', session_id: 'claude-sess-77' });
              fake.finish(0);
            }
          });
        });
        return fake.proc;
      },
    });
    const { url: base } = await server.listen();

    // 1. GET /api/native-commands?refresh=1 returns all 4 providers + dynamically probed commands
    const navRes = await fetch(`${base}/api/native-commands?refresh=1`);
    assert.equal(navRes.status, 200);
    const navData = await navRes.json();
    assert.equal(navData.ok, true);
    assert.ok(navData.providers.antigravity.some((c) => c.cmd === '/swarm'));
    assert.ok(navData.providers.antigravity.some((c) => c.cmd === '/custom-agy'));
    assert.ok(navData.providers.claude.some((c) => c.cmd === '/code-review'));
    assert.ok(navData.providers.codex.some((c) => c.cmd === '/review'));
    assert.ok(navData.providers.grok.some((c) => c.cmd === '/deep-research'));

    // 2. Spawn Antigravity and Claude leads; enable autoManageLeads to verify native commands are NOT auto-routed away
    const agyLeadRes = await fetch(`${base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'AGY Lead', provider: 'antigravity', workspace: dir, mode: 'ACT' }),
    });
    const agyLead = (await agyLeadRes.json()).lead;
    const claudeLeadRes = await fetch(`${base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Claude Lead', provider: 'claude', workspace: dir, mode: 'ACT' }),
    });
    const claudeLead = (await claudeLeadRes.json()).lead;
    await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoManageLeads: true, actPermission: 'full' }),
    });

    // 3. Send `/swarm build alpha` on Antigravity lead -> no --disable-slash-commands, verbatim stdin text, NOT auto-routed
    const swarmRes = await fetch(`${base}/api/leads/${agyLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '/swarm build alpha', allowAutoRoute: true, nativeSlash: true }),
    });
    const swarmBody = await swarmRes.json();
    assert.equal(swarmBody.ok, true);
    assert.equal(swarmBody.autoRouted, false);

    await waitFor(async () => {
      const st = await (await fetch(`${base}/api/state`)).json();
      const l = st.leads.find((x) => x.id === agyLead.id);
      return l?.status === 'ready' && l.messages.some((m) => m.role === 'assistant' && m.text.includes('SWARM_OK'));
    });

    const agySpawn = spawned.find((s) => String(s.cmd).includes('agy'));
    assert.ok(agySpawn, 'Antigravity CLI was spawned');
    assert.equal(agySpawn.args.includes('--disable-slash-commands'), false, 'slash commands must NOT be disabled for /swarm');
    const agySentText = agySpawn.sent[0]?.message?.content?.[0]?.text || '';
    assert.equal(agySentText, '/swarm build alpha', 'native slash prompt must be verbatim with zero TEVault/delegation wrapper');

    // 4. Send `/compact` on Antigravity lead (now has threadId agy-conv-99) -> runs `agy conversations compact --yes agy-conv-99`
    const compactRes = await fetch(`${base}/api/leads/${agyLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '/compact', nativeSlash: true }),
    });
    assert.equal(compactRes.status, 200);
    await waitFor(async () => {
      const st = await (await fetch(`${base}/api/state`)).json();
      const l = st.leads.find((x) => x.id === agyLead.id);
      return l?.status === 'ready' && l.messages.some((m) => m.role === 'assistant' && m.text.includes('Compacted 12 messages'));
    });
    assert.equal(compactRuns.length, 1);
    assert.deepEqual(compactRuns[0].args, ['conversations', 'compact', '--yes', 'agy-conv-99']);

    // 5. Send `/codereview --fix` on Claude lead -> resolves to `/code-review --fix` verbatim & passively records `my-live-claude-skill`
    const revRes = await fetch(`${base}/api/leads/${claudeLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '/codereview --fix', nativeSlash: true }),
    });
    assert.equal(revRes.status, 200);
    await waitFor(async () => {
      const st = await (await fetch(`${base}/api/state`)).json();
      const l = st.leads.find((x) => x.id === claudeLead.id);
      return l?.status === 'ready' && l.messages.some((m) => m.role === 'assistant' && m.text.includes('REVIEW_OK'));
    });
    const claudeSpawn = spawned.find((s) => String(s.cmd).includes('claude'));
    assert.ok(claudeSpawn, 'Claude CLI was spawned');
    const claudeSentText = claudeSpawn.sent[0]?.message?.content?.[0]?.text || '';
    assert.equal(claudeSentText, '/code-review --fix', 'Claude slash prompt must be verbatim with zero wrapper');

    const postClaudeNav = await (await fetch(`${base}/api/native-commands?provider=claude`)).json();
    assert.ok(
      postClaudeNav.providers.claude.some((c) => c.cmd === '/my-live-claude-skill'),
      'Passive system.init slash_commands must merge into /api/native-commands'
    );

    // 6. Preview mode shows native command pass-through cleanly
    await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ execMode: 'preview' }),
    });
    const prevRes = await fetch(`${base}/api/leads/${agyLead.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '/swarm preview smoke', nativeSlash: true }),
    });
    assert.equal(prevRes.status, 200);
    await waitFor(async () => {
      const st = await (await fetch(`${base}/api/state`)).json();
      const l = st.leads.find((x) => x.id === agyLead.id);
      return l?.status === 'ready' && l.messages.some((m) => m.role === 'assistant' && m.text.includes('Native command pass-through'));
    });
  } finally {
    await server?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a native-command probe child that closes stdin mid-handshake falls back instead of crashing the hub (EPIPE)', async (t) => {
  // Each fake CLI answers the first request, then closes its stdin while staying alive,
  // so the probe's next write fails asynchronously with EPIPE on the child's stdin.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-epipe-'));
  const fake = (name) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '#!/bin/bash\nread -r line\nexec 0<&-\nprintf \'{"jsonrpc":"2.0","id":1,"result":{}}\\n\'\nsleep 2\n', { mode: 0o755 });
    return file;
  };
  const oldPath = process.env.PATH;
  const oldAgy = process.env.TEHARNESS_AGY_BIN;
  process.env.TEHARNESS_AGY_BIN = fake('agy');
  fake('codex');
  fake('grok');
  process.env.PATH = dir + path.delimiter + oldPath;
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err?.code || String(err));
  process.prependListener('uncaughtException', onUncaught);
  t.after(() => {
    process.removeListener('uncaughtException', onUncaught);
    process.env.PATH = oldPath;
    if (oldAgy === undefined) delete process.env.TEHARNESS_AGY_BIN; else process.env.TEHARNESS_AGY_BIN = oldAgy;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const registry = createNativeCommandsRegistry({ isProviderInstalled: () => true });
  for (const provider of ['antigravity', 'codex', 'grok']) {
    await registry.refreshProvider(provider, { cwd: dir, force: true });
    assert.ok(registry.getCommands(provider).length > 0, provider + ' keeps its baseline commands');
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(uncaught, [], 'no probe write error escapes as an uncaught exception');
});
