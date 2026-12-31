import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHooksWorkflowsStore, EVENT_ACTIONS } from '../server/lib/agent-hooks-workflows.mjs';
import { findNoWorkTurn, findUnfinishedWork } from '../server/lib/finish-check.mjs';
import { createToolHooks, readHookAnswer } from '../server/lib/hook-runner.mjs';
import { createRuntimeBuilder, readProgramHooks } from '../server/lib/runtime-builder.mjs';
import { prepareRuntimeOverlayStatic, resolveRuntimeOverlayTurnAsync } from '../server/lib/runtime-overlay.mjs';
import { createTesoloMcpSession } from '../server/lib/tesolo-mcp-server.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createRuntimeBuilderPage } from '../tui/runtime-builder.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { afterLifo, rmDirResilient } from './helpers/cleanup.mjs';

const posix = { skip: process.platform === 'win32' ? 'the hook commands of this test are shell commands' : false };

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-runtimebuilder-'));
  afterLifo(t, () => rmDirResilient(dir));
  return dir;
}

// A stand-in for the private runtime policy: the same call, only the decisions that these tests need.
const POLICY = `export function r(input) {
  const key = input.id + ':' + input.eventId;
  if (input.event === 'open-ask') return { action: input.nowMs >= input.openedAtMs + input.escalateAfterMs ? 'escalate' : 'wait', reason: 'ask', key };
  if (input.interrupted && input.pendingWork && !input.inFlight) return { action: 'resume', reason: 'interrupted-work', key };
  if (input.event === 'unfinished-work') return { action: input.mutationReconciled ? 'fresh-attempt' : 'inspect', reason: 'unfinished', key };
  return { action: 'retain', reason: 'no-action-required', key };
}
`;

function fakeClaude(answer) {
  const proc = new EventEmitter();
  Object.assign(proc, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, killed: false, pid: 99992 });
  const out = (row) => proc.stdout.write(`${JSON.stringify(row)}\n`);
  const end = () => { if (proc.exitCode === null) { proc.exitCode = 0; proc.emit('close', 0); } };
  let rest = '';
  proc.stdin.on('data', (chunk) => {
    rest += chunk;
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      const line = rest.slice(0, at);
      rest = rest.slice(at + 1);
      let message = null;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.type !== 'user') continue;
      const content = message.message.content;
      const reply = answer(Array.isArray(content) ? content.map((part) => part.text || '').join('') : String(content));
      out({ type: 'system', subtype: 'init', session_id: 'sess-rb' });
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'a.txt' } }] } });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
      out({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } });
      out({ type: 'result', subtype: 'success', session_id: 'sess-rb', result: reply });
      proc.stdout.end();
      end();
    }
  });
  proc.kill = () => { proc.killed = true; end(); return true; };
  return proc;
}

async function hub(t, { answer = () => 'Done and live.', policy = true, sweepMs = 60_000, space = null } = {}) {
  const dir = folder(t);
  const stateDir = path.join(dir, 'state');
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(stateDir, 'runtime-policy'), { recursive: true });
  if (policy) fs.writeFileSync(path.join(stateDir, 'runtime-policy', 'runtime-policy.mjs'), POLICY);
  const prompts = [];
  const srv = createHarnessServer({
    port: 0, stateDir, execMode: 'live-cli', readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
    attachLeadConnectors: false, detectCliOnPath: () => ({ installed: true }), schedulerSweepIntervalMs: sweepMs, runtimeBuilderHome: dir,
    spawnImpl: () => fakeClaude((text) => { prompts.push(text); return answer(text, prompts.length); }),
  });
  afterLifo(t, () => srv.close());
  const { url } = await srv.listen();
  const call = async (route, method = 'GET', body = undefined) => {
    const res = await fetch(url + route, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, ...(await res.json()) };
  };
  if (space) assert.equal((await call('/api/workspaces', 'POST', { action: 'upsert', id: 'ws-new', name: 'New', path: workspace, computerId: 'local', ...(space.fenced ? { fencedFolder: workspace } : space) })).status, 200);
  const { lead } = await call('/api/leads', 'POST', { name: 'Builder', provider: 'claude', mode: 'ACT', workspace, ...(space ? { workspaceId: 'ws-new' } : {}) });
  const until = async (ready, label) => {
    for (let i = 0; i < 1200; i += 1) { if (await ready()) return; await sleep(25); }
    assert.fail(`Timed out: ${label}. Prompts: ${JSON.stringify(prompts.map((text) => text.slice(-200)))}`);
  };
  return { dir, workspace, srv, call, lead, prompts, until, say: (text) => call(`/api/leads/${lead.id}/message`, 'POST', { text, mode: 'ACT' }) };
}

test('saved hooks: every workspace, one program, and the /hooks command keep working together', (t) => {
  const store = createHooksWorkflowsStore({ stateDir: folder(t) });
  const everywhere = store.saveHook({ name: 'Rules', event: 'session_start', action: 'context', body: 'Be brief.', everywhere: true }, '/a');
  store.saveHook({ name: 'Only here', event: 'turn', action: 'note', body: 'Done here.', providers: ['codex'] }, '/a');
  store.handleHooksCommand({ workspace: '/a', command: '/hooks add turn Old kind of hook' });
  assert.deepEqual(store.listHooks('/a').map((hook) => hook.name || hook.body), ['Rules', 'Only here', 'Old kind of hook']);
  assert.deepEqual(store.listHooks('/b').map((hook) => hook.name), ['Rules']);
  assert.equal(store.hooksFor('/b', 'session_start', { provider: 'grok' }).length, 1);
  assert.equal(store.hooksFor('/b', 'session_start', { locked: true }).length, 0, 'a locked workspace gets no text from outside');
  assert.deepEqual(store.evaluateLifecycleHooks('/a', 'turn', 'success', {}, { provider: 'claude' }).notes, ['Old kind of hook']);
  assert.equal(store.evaluateLifecycleHooks('/a', 'turn', 'success', {}, { provider: 'codex' }).notes.length, 2);
  store.handleHooksCommand({ workspace: '/b', command: `/hooks disable ${everywhere.id}` });
  assert.equal(store.hooksFor('/a', 'session_start').length, 0);
  assert.equal(store.saveHook({ ...everywhere, everywhere: true, body: 'Be exact.' }).id, everywhere.id);
  assert.equal(store.listHooks('/a').length, 3, 'saving with an id changes that hook');
  assert.throws(() => store.saveHook({ event: 'turn', action: 'block', body: 'x' }), /Invalid action/);
  assert.throws(() => store.saveHook({ id: 99, event: 'turn', action: 'note', body: 'x' }), /not found/);
});

test('a hook command answers like a Claude Code hook, and its failure blocks nothing', () => {
  assert.deepEqual(readHookAnswer({ ok: true, code: 0, stdout: '{"decision":"block","reason":"Go on."}' }),
    { ok: true, block: true, reason: 'Go on.', text: '', error: null });
  assert.equal(readHookAnswer({ ok: false, code: 2, stdout: '', stderr: 'No.' }).reason, 'No.');
  assert.equal(readHookAnswer({ ok: true, code: 0, stdout: 'plain' }).text, 'plain');
  assert.equal(readHookAnswer({ ok: true, code: 0, stdout: '{"hookSpecificOutput":{"additionalContext":"ctx"}}' }).text, 'ctx');
  const failed = readHookAnswer({ ok: false, code: 1, stdout: '', error: 'boom' });
  assert.equal(failed.block, false);
  assert.equal(failed.error, 'boom');
});

test('tool hooks stop a call, add a note, and see the command that a tool runs', posix, async (t) => {
  const dir = folder(t);
  const hooks = [
    { event: 'before', matcher: 'run_command:*git push*', action: 'block', body: 'Ask first.' },
    { event: 'after', matcher: 'read_file', action: 'note', body: '{tool} was used.' },
    { event: 'before', matcher: 'write_file', action: 'exec', timeoutMs: 5000,
      body: 'if grep -q secret.txt; then echo "Not this file." >&2; exit 2; fi' },
  ];
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  const session = createTesoloMcpSession({ overrides: { cwd: dir, mode: 'ACT' },
    argv: [], env: { PATH: process.env.PATH, TESOLO_MCP_TOOL_HOOKS: JSON.stringify({ session: 'lead-1', hooks }) } });
  const text = async (name, args) => { const res = await session.callTool(name, args); return `${res.isError} ${res.content[0].text}`; };
  assert.match(await text('computer_exec', { command: 'git push origin main' }), /^true Stopped by a hook: Ask first\./, 'an alias of the tool is the same tool');
  assert.match(await text('run_command', { command: 'echo fine' }), /^false[\s\S]*fine/);
  assert.match(await text('workspace_read_file', { path: 'a.txt' }), /hello[\s\S]*\[Hook\] workspace_read_file was used\./);
  assert.match(await text('write_file', { path: 'secret.txt', content: 'x' }), /^true Stopped by a hook: Not this file\./);
  assert.equal(fs.existsSync(path.join(dir, 'secret.txt')), false);
  assert.match(await text('write_file', { path: 'b.txt', content: 'x' }), /^false/);
  assert.equal(createToolHooks([]), null);
});

test('a runtime layer keeps working as it is, and each of its parts can be switched off', async (t) => {
  const dir = folder(t);
  fs.writeFileSync(path.join(dir, 'runtime-overlay.json'), JSON.stringify({
    name: 'my layer', promptPrefix: 'RULES', promptLabel: 'My rules',
    beforeTurn: [{ id: 'ctx', label: 'Context', command: [process.execPath, '-e', 'process.stdout.write("FRESH")'] }],
    hooks: { claude: { Stop: [{ label: 'Stop guard', hooks: [{ type: 'command', command: 'true' }] }] } },
  }));
  const hooksStore = createHooksWorkflowsStore({ stateDir: dir });
  const builder = createRuntimeBuilder({ stateDir: dir, hooksStore, home: dir });
  const context = { leadId: 'lead-1', provider: 'claude', mode: 'ACT', isFirstTurn: true, promptText: 'hi' };
  const run = async (ctx = context, extra = {}) => {
    const prepared = prepareRuntimeOverlayStatic({ stateDir: dir, env: {}, context: ctx, ...builder.turnOptions(ctx, { workspace: dir, ...extra }) });
    return { prepared, turn: await resolveRuntimeOverlayTurnAsync(prepared, ctx, { stateDir: dir }) };
  };
  let { prepared, turn } = await run();
  assert.equal(turn.promptPrefix, 'RULES\n\nFRESH');
  assert.deepEqual(prepared.hooks.Stop, [{ hooks: [{ type: 'command', command: 'true' }] }], 'a provider never sees our labels');
  assert.deepEqual(builder.snapshot({ workspace: dir }).layer.parts.map((part) => [part.id, part.label, part.enabled]),
    [['prompt', 'My rules', true], ['before:ctx', 'Context', true], ['claude:Stop:0', 'Stop guard', true]]);
  for (const part of ['prompt', 'claude:Stop:0']) builder.change({ part, enabled: false });
  assert.throws(() => builder.change({ part: 'nothing', enabled: false }), /not part of/);
  hooksStore.saveHook({ event: 'session_start', action: 'context', body: 'FIRST', everywhere: true });
  hooksStore.saveHook({ event: 'prompt', action: 'exec', body: 'printf ASKED', matcher: '*hi*', everywhere: true });
  ({ prepared, turn } = await run(context, { pendingContext: 'AFTER COMPACT' }));
  assert.equal(prepared.hooks?.Stop, undefined);
  assert.equal(turn.promptPrefix, process.platform === 'win32' ? turn.promptPrefix : 'FRESH\n\nFIRST\n\nASKED\n\nAFTER COMPACT');
  ({ turn } = await run({ ...context, isFirstTurn: false, promptText: 'other' }));
  assert.equal(turn.promptPrefix, 'FRESH');
  builder.change({ part: 'prompt', enabled: true });
  assert.match((await run()).turn.promptPrefix, /RULES/);

  const noLayer = folder(t);
  const store = createHooksWorkflowsStore({ stateDir: noLayer });
  const plain = createRuntimeBuilder({ stateDir: noLayer, hooksStore: store, home: noLayer });
  const prepare = () => prepareRuntimeOverlayStatic({ stateDir: noLayer, env: {}, context, ...plain.turnOptions(context) });
  assert.equal(prepare().active, false, 'nothing saved: nothing changes');
  store.saveHook({ event: 'session_start', action: 'context', body: 'ALONE', everywhere: true });
  assert.equal((await resolveRuntimeOverlayTurnAsync(prepare(), context, {})).promptPrefix, 'ALONE');
});

test('the finish check finds work that is left unused and respects what the person asked for', () => {
  const toolEvents = [{ name: 'write_file' }];
  const found = (reply, request = 'build the page', extra = {}) => findUnfinishedWork({ reply, request, toolEvents, ...extra })?.kind || null;
  for (const reply of ['Built and tested. It is not deployed yet.', 'All tests pass. Ready to deploy.', 'Done. I left it switched off.',
    'It hasn’t been switched on yet.', 'Finished, but not yet released.']) assert.equal(found(reply), 'not-live', reply);
  assert.equal(found('Page built.\n\n**Still to do:** the menu.'), 'rest');
  for (const reply of ['Deployed and live.', 'Not deployed: you asked me to wait for your go.', 'Not live yet.\nBlocked: the signing key is with the owner.',
    'Installed on both machines.', 'The label `not deployed` is gone.']) assert.equal(found(reply), null, reply);
  assert.equal(found('Not deployed yet.', 'make a plan only'), null);
  assert.equal(found('Not deployed yet.', "don't release it"), null);
  assert.equal(found('Not deployed yet.', "don't stop until it is done"), 'not-live');
  assert.equal(found('Not deployed yet.', 'build', { mode: 'READ' }), null);
  assert.equal(found('Not deployed yet.', 'build', { toolEvents: [{ name: 'read_file' }] }), null, 'a turn that changed nothing left nothing');
});

test('an intent-only ACT turn with no tool work is no-work, and answers are not', () => {
  const noWork = (reply, extra = {}) => findNoWorkTurn({ reply, toolEvents: [], ...extra })?.kind || null;
  assert.equal(noWork('Resuming — checking the lane state first to see what is already done before repeating anything.'), 'no-work');
  assert.equal(noWork('Checking the state first.'), 'no-work');
  // Substantive no-tool answers close normally.
  assert.equal(noWork('The capital of France is Paris.'), null);
  assert.equal(noWork('The final page will look like a two-column grid with the menu on the left.'), null);
  assert.equal(noWork('I will check nothing further; the build is already verified at commit 5beafc4.'), null);
  // Tool work, READ mode, and long evidence-bearing replies are not no-work.
  assert.equal(noWork('Resuming — checking the lane state first.', { toolEvents: [{ name: 'read_file' }] }), null);
  assert.equal(noWork('Resuming — checking the lane state first.', { mode: 'READ' }), null);
  assert.equal(noWork('Resuming — checking the lane state first. ' + 'Evidence: '.repeat(200)), null, 'long replies are answers');
  // A named blocker is a terminal answer, even when it mentions resuming.
  assert.equal(noWork('Blocked: the key is not plugged in, so resuming the ship is impossible right now.'), null);
  // A long answer whose prose is short once code blocks are stripped is still an answer.
  assert.equal(noWork('Resuming the build. ```\n' + 'const x = 1;\n'.repeat(60) + '```'), null, 'raw length, not stripped prose, sets the cap');
});

test('unfinished work goes back to the agent, at most as often as allowed, and only when it is switched on', async (t) => {
  const h = await hub(t, { answer: (text, n) => (n < 9 ? 'Built. It is not deployed yet.' : 'Live.') });
  await h.say('Build the page');
  await h.until(() => h.prompts.length === 1, 'first turn');
  await sleep(300);
  assert.equal(h.prompts.length, 1, 'off by default');

  const view = await h.call('/api/runtimebuilder/settings', 'POST', { leadId: h.lead.id, finishCheck: { enabled: true } });
  assert.equal(view.settings.finishCheck.enabled, true);
  assert.equal(view.policy.installed, true);
  await h.say('Build the next page');
  await h.until(() => h.prompts.length === 4, 'two continuations');
  assert.match(h.prompts[2], /Unfinished-work continuation[\s\S]*It is not deployed yet\.[\s\S]*Preserve explicit user limits/);
  await sleep(400);
  assert.equal(h.prompts.length, 4, 'the limit of two holds');
  const after = await h.call(`/api/runtimebuilder?lead=${h.lead.id}`);
  assert.equal(after.policy.decisions[0].action, 'fresh-attempt');
  const { state } = await h.call(`/api/leads/${h.lead.id}/hooks`).then(() => h.call('/api/state')).then((state) => ({ state }));
  const lead = (state.leads || state.state.leads).find((row) => row.id === h.lead.id);
  assert.ok(lead.messages.some((message) => /the limit of 2 per request is reached/.test(message.text)));
});

test('a hook command at the end of a turn sends the agent back, for a program without hooks of its own too', posix, async (t) => {
  // A new workspace has a Knowledge store of its own by default; hooks for every folder work there too.
  const h = await hub(t, { policy: false, space: { knowledgeMode: 'isolated' }, answer: (text, n) => (n === 1 ? 'Should I proceed?' : 'All done.') });
  const saved = await h.call('/api/runtimebuilder/hooks', 'POST', { leadId: h.lead.id, hook: { name: 'Guard', event: 'turn', action: 'exec', everywhere: true,
    body: 'if grep -q "Should I proceed"; then echo \'{"decision":"block","reason":"Go on without asking."}\'; fi' } });
  assert.equal(saved.hooks.length, 1);
  await h.say('Do it');
  await h.until(() => h.prompts.length === 2, 'the continuation');
  assert.match(h.prompts[1], /Go on without asking\./);
  await sleep(300);
  assert.equal(h.prompts.length, 2);
  const removed = await h.call(`/api/runtimebuilder/hooks/${saved.hooks[0].id}`, 'DELETE', { leadId: h.lead.id });
  assert.equal(removed.hooks.length, 0);
  assert.equal(removed.policy.installed, false);
  const refused = await h.call('/api/runtimebuilder/hooks', 'POST', { leadId: h.lead.id, hook: { event: 'turn', action: 'exec', body: '' } });
  assert.equal(refused.status, 400);
});

test('workflows are saved, renamed and listed; bad settings are refused', async (t) => {
  const h = await hub(t);
  const save = (body) => h.call('/api/runtimebuilder/workflows', 'POST', { leadId: h.lead.id, ...body });
  assert.deepEqual((await save({ name: 'ship', steps: ['Build', 'Test {{input}}'] })).promptWorkflows[0].steps, ['Build', 'Test {{input}}']);
  assert.deepEqual((await save({ name: 'release', previousName: 'ship', steps: ['Build'] })).promptWorkflows.map((row) => row.name), ['release']);
  assert.equal((await save({ name: 'bad', steps: ['a => b'] })).status, 400);
  assert.equal((await h.call('/api/runtimebuilder/settings', 'POST', { limit: 0 })).status, 400);
  assert.equal((await h.call('/api/runtimebuilder/settings', 'POST', { policy: { askMinutes: 20 }, limit: 3 })).settings.policy.askMinutes, 20);
});

test('hooks in the settings of the agent programs are listed by name only', (t) => {
  const home = folder(t);
  const write = (file, value) => { fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true }); fs.writeFileSync(path.join(home, file), JSON.stringify(value)); };
  const command = { type: 'command', command: 'run --token abc' };
  write('.claude/settings.json', { model: 'x', hooks: { SessionStart: [{ matcher: '*', hooks: [command, command] }] } });
  write('.codex/hooks.json', { hooks: { UserPromptSubmit: [{ hooks: [command] }] } });
  write('.gemini/config/hooks.json', { guard: { Stop: [command], PreToolUse: [{ matcher: '*', hooks: [command] }] } });
  assert.deepEqual(readProgramHooks(home).map((row) => [row.provider, row.count, row.events]), [
    ['claude', 2, { SessionStart: 2 }], ['codex', 1, { UserPromptSubmit: 1 }], ['antigravity', 2, { Stop: 1, PreToolUse: 1 }]]);
  assert.doesNotMatch(JSON.stringify(readProgramHooks(home)), /abc/);
});

function page(t, { width = 100, height = 40 } = {}) {
  const dir = folder(t);
  const hooksStore = createHooksWorkflowsStore({ stateDir: dir });
  const builder = createRuntimeBuilder({ stateDir: dir, hooksStore, home: dir });
  const requests = [];
  const left = [];
  const toasts = [];
  const plain = new Proxy({}, { get: () => '' });
  const ui = createRuntimeBuilderPage({
    C: plain, RD: plain, BOLD: '', RST: '', padCell: (text) => text, truncPlain: (text, max) => String(text).slice(0, max), cellLen: (text) => String(text).length,
    setToast: (text) => toasts.push(text), scheduleRender: () => {}, getLead: () => ({ id: 'lead-1', name: 'One' }), leave: (to) => left.push(to), showText: () => {},
    apiCall: async (route, method, body) => {
      requests.push([method, route]);
      if (route.endsWith('/settings')) builder.change(body);
      else if (method === 'POST' && route.endsWith('/hooks')) hooksStore.saveHook(body.hook, dir);
      else if (method === 'DELETE') hooksStore.handleHooksCommand({ workspace: dir, command: `/hooks remove ${route.split('/').at(-1)}` });
      return builder.snapshot({ workspace: dir });
    },
  });
  const press = async (...names) => { for (const name of names) { ui.key(name.length === 1 ? name : undefined, { name }); await sleep(0); } };
  const type = async (text) => { for (const ch of text) ui.key(ch, { name: ch === ' ' ? 'space' : ch }); await sleep(0); };
  const view = () => ui.render(width, height, 5, 0);
  return { ui, builder, hooksStore, dir, press, type, view, text: () => view().lines.join('\n'), requests, left, toasts };
}

test('RuntimeBuilder page: a hook is made, switched, changed and deleted with the keyboard', async (t) => {
  const p = page(t);
  assert.match(p.text(), /Loading/);
  await p.ui.refresh();
  assert.match(p.text(), /Hooks\n.*\+ New hook/);
  assert.match(p.text(), /Not installed on this computer/, 'without a runtime policy the page says so');
  await p.press('n');
  await p.type('My guard');
  await p.press('down', 'right', 'right');
  assert.match(p.text(), /Before an agent uses a tool[\s\S]*Which tool[\s\S]*Stop it, with a reason[\s\S]*Reason/);
  await p.press('down', 'end');
  for (let i = 0; i < 1; i += 1) await p.press('backspace');
  p.ui.paste('run_command:*git push*\n');
  await p.press('down', 'down');
  await p.type('Ask me first, please');
  await p.press('down', 'down', 'down', 'return');
  await sleep(20);
  const [hook] = p.hooksStore.listHooks(p.dir);
  assert.deepEqual([hook.name, hook.event, hook.matcher, hook.action, hook.body, hook.scope], ['My guard', 'before', 'run_command:*git push*', 'block', 'Ask me first, please', '*']);
  assert.match(p.text(), /› \[✓\] My guard/);
  await p.press('space');
  await sleep(20);
  assert.match(p.text(), /› \[ \] My guard/);
  assert.equal(p.hooksStore.hooksFor(p.dir, 'before').length, 0);
  await p.press('return', 'escape', 'x');
  assert.equal(p.hooksStore.listHooks(p.dir).length, 1, 'one X only asks');
  await p.press('x');
  await sleep(20);
  assert.equal(p.hooksStore.listHooks(p.dir).length, 0);
});

test('RuntimeBuilder page: switches, limits, leaving, clicks, and every action the hub accepts', async (t) => {
  const p = page(t);
  await p.ui.refresh();
  await p.press('down', 'down', 'space');
  await sleep(20);
  assert.equal(p.builder.settings().finishCheck.enabled, true);
  await p.press('end');
  while (!/› .*Extra turns/.test(p.text())) await p.press('up');
  await p.press('+');
  await sleep(20);
  assert.equal(p.builder.settings().limit, 3);
  const { localHits } = p.view();
  localHits.find((hit) => hit.label === 'RB:finish').action();
  await sleep(20);
  assert.equal(p.builder.settings().finishCheck.enabled, false, 'a click switches too');
  await p.press('left', 'escape');
  assert.deepEqual(p.left, ['tools', 'leads']);
  await p.press('n', 'down');
  for (const [event, actions] of Object.entries(EVENT_ACTIONS)) {
    while (p.ui.state.form.values.event !== event) await p.press('right');
    const row = p.view().localHits.length;
    assert.ok(row > 0);
    const seen = new Set();
    while (!/› +Do/.test(p.text())) await p.press('down');
    for (const _ of actions) { seen.add(p.ui.state.form.values.action); await p.press('right'); }
    assert.deepEqual([...seen].sort(), [...actions].sort(), event);
    while (!/› +When/.test(p.text())) await p.press('up');
  }
  for (const [width, height] of [[40, 8], [60, 12], [200, 60]]) {
    const small = page(t, { width, height });
    await small.ui.refresh();
    assert.ok(small.view().lines.length <= height);
    await small.press('n');
    assert.ok(small.view().lines.length <= height);
  }
});

test('Runtime Policy wakes an agent once for a question that stays open, and never for questions from before', async (t) => {
  const h = await hub(t, { sweepMs: 40 });
  await h.say('Build it');
  await h.until(() => h.prompts.length === 1, 'first turn');
  const stateDir = path.join(h.dir, 'state');
  const builderFile = path.join(stateDir, 'runtime-builder.json');
  const { since } = JSON.parse(fs.readFileSync(builderFile, 'utf8')).policy;
  assert.ok(Date.parse(since) > Date.now() - 60_000);
  assert.equal((await h.call('/api/runtimebuilder/settings', 'POST', { policy: { askMinutes: 1 } })).settings.policy.since, since, 'the minutes keep the start');
  await sleep(200);
  await h.srv.close();

  const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
  const restart = async (asks, policySince, { expectWake = false } = {}) => {
    const stateFile = path.join(stateDir, 'harness-state.json');
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    saved.leads.find((row) => row.id === h.lead.id).asks = asks;
    fs.writeFileSync(stateFile, JSON.stringify(saved));
    const builder = JSON.parse(fs.readFileSync(builderFile, 'utf8'));
    builder.policy.since = policySince;
    fs.writeFileSync(builderFile, JSON.stringify(builder));
    const prompts = [];
    const srv = createHarnessServer({ port: 0, stateDir, execMode: 'live-cli', readResources: healthyResources, localLlmUrl: 'http://127.0.0.1:1',
      attachLeadConnectors: false, detectCliOnPath: () => ({ installed: true }), schedulerSweepIntervalMs: 40, runtimeBuilderHome: h.dir,
      spawnImpl: () => fakeClaude((text) => { prompts.push(text); return 'Did what I could.'; }) });
    await srv.listen();
    if (expectWake) {
      const deadline = Date.now() + 5000;
      while (prompts.length === 0 && Date.now() < deadline) await sleep(40);
      await sleep(300);
    } else {
      await sleep(700);
    }
    await srv.close();
    return prompts;
  };
  const ask = { id: 'ask-1', title: 'Which colour?', createdAt: minutesAgo(30) };
  assert.equal((await restart([ask], minutesAgo(10))).length, 0, 'asked before Runtime Policy was switched on');
  const woken = await restart([ask], minutesAgo(60), { expectWake: true });
  assert.equal(woken.length, 1, 'once');
  assert.match(woken[0], /"Which colour\?"\) has been open for 1 minutes[\s\S]*No answer is not a yes/);
});

test('a hook for every folder stays out of a locked workspace', posix, async (t) => {
  const h = await hub(t, { space: { fenced: true }, answer: () => 'Should I proceed?' });
  const mark = path.join(h.dir, 'ran');
  await h.call('/api/runtimebuilder/hooks', 'POST', { leadId: h.lead.id, hook: { event: 'turn', action: 'exec', everywhere: true, body: `touch ${mark}` } });
  await h.say('Do it');
  await h.until(() => h.prompts.length === 1, 'the turn');
  await sleep(400);
  assert.equal(fs.existsSync(mark), false);
});
