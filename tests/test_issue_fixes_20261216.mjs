// Regression tests for the 2026-12-16 issue list. Each test names the failure it keeps from returning.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { describeConnectFailure, isBareFailureCode } from '../server/lib/connect-failure-text.mjs';
import { createSerializedStore } from '../server/lib/store.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { slashNearMiss } from '../web/slash-near-miss.js';
import { healthyResources } from './fixture-resources.mjs';
import { readSource } from './ui-vm.mjs';

const serverSource = readSource('server/teharness-server.mjs');
const tuiSource = readSource('tui/teharness-tui.mjs');

test('a bare failure code from a connected computer is explained with computer, vendor and model', () => {
  assert.equal(isBareFailureCode('provider_model_unavailable'), true);
  assert.equal(isBareFailureCode('The CLI ended without a result (exit code 0).'), false);
  const text = describeConnectFailure('provider_model_unavailable', { computer: 'Desk', vendor: 'Antigravity', model: 'Gemini 4 Neon' });
  assert.match(text, /Antigravity sign-in that Desk is using right now does not include Gemini 4 Neon/);
  assert.match(text, /Nothing was run on another model/);
  assert.match(text, /\(code: provider_model_unavailable\)$/);
  // A code nobody has written a sentence for still never reaches the chat bare.
  const unknown = describeConnectFailure('SOME_NEW_CODE', { computer: 'Desk', vendor: 'Codex' });
  assert.match(unknown, /Desk refused the turn for Codex/);
  assert.match(unknown, /\(code: SOME_NEW_CODE\)$/);
  const sentence = 'The gemini CLI ended without a result (exit code 0).';
  assert.equal(describeConnectFailure(sentence, { computer: 'Desk' }), sentence);
  assert.match(describeConnectFailure('', { computer: 'Desk' }), /Desk did not say why/);
  // Every place that shows a connected computer's failure goes through the explainer.
  const shown = serverSource.match(/failed:\*\* \$\{[^}]*\}/g) || [];
  const remote = serverSource.split('\n').filter((line) => /\*\*\$\{remoteName\} \(\$\{[^}]+\}\) failed:\*\*/.test(line));
  assert.ok(remote.length >= 2, `expected the connected-computer failure lines, saw ${shown.length}`);
  for (const line of remote) assert.match(line, /describeConnectFailure\(/);
});

test('a command typed without its space or with a stray character is caught; paths and agent commands are not', () => {
  const known = ['/scheduler', '/theme', '/goal', '/loop', '/pr', '/fleet', '/sign-in', '/model'];
  assert.equal(slashNearMiss('/schedulerok lets try it', known), '/scheduler ok lets try it');
  assert.equal(slashNearMiss("/theme'", known), '/theme');
  assert.equal(slashNearMiss('/theme, dark', known), '/theme dark');
  assert.equal(slashNearMiss('/loop5m check the build', known), '/loop 5m check the build');
  assert.equal(slashNearMiss('/fleetnative', known), '/fleet native');
  for (const fine of ['/theme', '/theme dark', '/goal 1440m do it', '/home/user/notes.txt', '/superpowers:brainstorm idea',
    '/compact', '/sign-in https://example.com', '/model/x', '//native', 'plain text', '/project plan']) {
    assert.equal(slashNearMiss(fine, known), null, fine);
  }
  // The TUI holds the text once and says what was meant.
  assert.match(tuiSource, /holdSlashNearMiss\(raw\.trim\(\)\)\) return;/);
  assert.match(tuiSource, /text\.startsWith\('\/'\) && holdSlashNearMiss\(text\)\) return;/);
});

test('state temp files of dead processes are set aside at start, never deleted; live and unrelated files stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-orphan-temp-'));
  try {
    const old = new Date(Date.now() - 60 * 60 * 1000);
    const write = (name, when = old) => {
      fs.writeFileSync(path.join(dir, name), `{"name":"${name}"}`);
      fs.utimesSync(path.join(dir, name), when, when);
    };
    const deadPid = 2 ** 22 + 4321; // above the kernel's largest pid, so it can never be running
    write(`harness-state.json.tmp.${deadPid}.a1b2c3`);
    write(`harness-state.json.bak.tmp.${deadPid}.d4e5f6`);
    write(`harness-state.json.tmp.${process.ppid}.aaaaaa`); // its process is alive
    write(`harness-state.json.tmp.${deadPid}.bbbbbb`, new Date()); // too fresh to judge
    write('notes.tmp.1.aa');
    const store = createSerializedStore({ stateDir: dir });
    store.load(() => ({ version: 1, execMode: 'preview', leads: [] }));
    const side = path.join(dir, 'orphaned-temp');
    assert.deepEqual(fs.readdirSync(side).sort(), [
      `harness-state.json.bak.tmp.${deadPid}.d4e5f6`,
      `harness-state.json.tmp.${deadPid}.a1b2c3`,
    ]);
    assert.equal(fs.readFileSync(path.join(side, `harness-state.json.tmp.${deadPid}.a1b2c3`), 'utf8'),
      `{"name":"harness-state.json.tmp.${deadPid}.a1b2c3"}`, 'moved byte for byte');
    for (const kept of [`harness-state.json.tmp.${process.ppid}.aaaaaa`, `harness-state.json.tmp.${deadPid}.bbbbbb`, 'notes.tmp.1.aa']) {
      assert.ok(fs.existsSync(path.join(dir, kept)), kept);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('hub records who changed Fleet and Ask/Work, keeps one Fleet field per lead and reports fresh host figures', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-issue-fixes-'));
  const srv = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    execMode: 'live-cli',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: healthyResources,
    detectCliOnPath: () => ({ installed: true }),
  });
  t.after(async () => {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const { url } = await srv.listen();
  const reqJson = async (pathname, method = 'GET', body) => {
    const res = await fetch(`${url}${pathname}`, {
      method,
      headers: { 'content-type': 'application/json', origin: url, 'x-teharness-client': 'issue-fix-test' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };
  const readEvents = () => {
    try {
      return fs.readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch { return []; }
  };
  // The hub writes its event log in the background, so wait for the newest expected event before counting.
  const eventsAfter = async (type, count = 1) => {
    const end = Date.now() + 5000;
    for (;;) {
      const all = readEvents();
      if (all.filter((e) => e.type === type).length >= count || Date.now() > end) return all;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  const created = await reqJson('/api/leads', 'POST', { name: 'Issue fixes', provider: 'claude', workspace: stateDir });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const leadId = created.json.lead.id;
  assert.equal(created.json.lead.parallelism, 'native', 'a new lead starts on Native');

  // Fleet set on one lead: on record, with the client that asked.
  const fleet = await reqJson(`/api/leads/${leadId}`, 'PATCH', { parallelism: 'extra' });
  assert.equal(fleet.status, 200, JSON.stringify(fleet.json));
  const leadFleet = (await eventsAfter('lead_fleet_changed')).filter((e) => e.type === 'lead_fleet_changed');
  assert.equal(leadFleet.length, 1);
  assert.deepEqual([leadFleet[0].leadId, leadFleet[0].from, leadFleet[0].to, leadFleet[0].toPinned, leadFleet[0].via],
    [leadId, 'native', 'extra', true, 'issue-fix-test']);
  assert.equal(fleet.json.lead.fleetMode, 'extra', 'the lead view reports one Fleet mode under both names');
  assert.match(serverSource, /if \(Object\.hasOwn\(lead, 'fleetMode'\)\) delete lead\.fleetMode;/, 'the stored lead keeps `parallelism` only');

  // The hub default is a separate, explicit setting, and changing it is on record too.
  const before = (await reqJson('/api/state')).json;
  assert.equal(before.fleetMode, 'native');
  const def = await reqJson('/api/settings', 'POST', { fleetMode: 'normal' });
  assert.equal(def.status, 200, JSON.stringify(def.json));
  const defaults = (await eventsAfter('fleet_default_changed')).filter((e) => e.type === 'fleet_default_changed');
  assert.equal(defaults.length, 1);
  assert.deepEqual([defaults[0].from, defaults[0].to, defaults[0].via], ['native', 'normal', 'issue-fix-test']);
  const still = (await reqJson(`/api/leads/${leadId}`)).json.lead;
  assert.equal(still.parallelism, 'extra', 'a lead with its own Fleet mode does not follow the default');
  await reqJson('/api/settings', 'POST', { fleetMode: 'normal' });

  // Ask and Work decide whether a lead may change anything: every switch is on record.
  const ask = await reqJson(`/api/leads/${leadId}`, 'PATCH', { mode: 'READ' });
  assert.equal(ask.status, 200);
  await reqJson(`/api/leads/${leadId}`, 'PATCH', { mode: 'READ' });
  // Events are written in order, so once a later marker event is on disk every earlier one is too.
  await reqJson(`/api/leads/${leadId}`, 'PATCH', { mode: 'ACT' });
  const all = await eventsAfter('lead_mode_changed', 2);
  const modes = all.filter((e) => e.type === 'lead_mode_changed');
  assert.equal(modes.length, 2, 'only real changes are recorded: Work to Ask, then Ask to Work');
  assert.equal(all.filter((e) => e.type === 'fleet_default_changed').length, 1, 'no event when the default did not change');
  assert.deepEqual([modes[0].leadId, modes[0].from, modes[0].to, modes[0].via], [leadId, 'ACT', 'READ', 'issue-fix-test']);

  // /health carries figures read for this answer, apart from the probe telemetry.
  const health = (await reqJson('/health')).json;
  assert.ok(Math.abs(Date.parse(health.host.at) - Date.now()) < 15_000);
  assert.equal(typeof health.host.load1m, 'number');
  assert.ok(health.host.cores >= 1 && health.host.hubRssMiB > 0);
  // No other computer is connected in this fixture, so the count is exactly zero.
  assert.equal(health.connectedComputers, 0);
});

test('source guards: exhausted vendors fail over in Alt+A order, stale Connect sessions recover on the same vendor first, and a goal needs confirmation', () => {
  // Per vendor-neutral fallback policy, cross-vendor fallback when all eligible
  // accounts of the chosen vendor are exhausted remains intact across local and Connect.
  assert.match(serverSource, /providers: availableSubscriptionVendors\(computerId\),/);
  assert.match(serverSource, /const fallbackPool = vendorPriorityOrder\(\)\s*\.filter\(\(p\) => p && p !== lead\.provider && supportedConnectProviders\.has\(p\)\);/);
  assert.match(serverSource, /let connectProviderQueue = supportedConnectProviders\.has\(lead\.provider\)\s*\? \[lead\.provider, \.\.\.fallbackPool\]\s*: \[\.\.\.fallbackPool\];/);
  assert.doesNotMatch(serverSource, /stopForVendorAvailability|ownVendorOnly|keepsOwnModel/);
  // Connect includes d?.failure?.diagnostic and retries non-quota/non-auth resumed CLI exits fresh on the same vendor first.
  assert.match(serverSource, /\$\{d\?\.failure\?\.diagnostic \|\| ''\}/);
  assert.match(serverSource, /const nonQuotaResumedExit = !ok && !summary && st !== 'cancelled'/);
  // A goal is achieved only on a positive signal; a turn that merely ended keeps the goal active.
  assert.match(serverSource, /\} else if \(normProvider === 'achieved' \|\| parsed\.outcome === 'achieved' \|\| claudeGoalRunEnded\) \{\s*goal\.status = 'achieved';/);
  assert.match(serverSource, /const claudeGoalRunEnded = goalTurn\.providerStyle === 'claude' && lead\.provider === 'claude' && ok === true && !refused/);
  assert.match(serverSource, /assistantMsg\.goalOutcome = 'unconfirmed';/);
  const achievedWrites = serverSource.match(/goal\.status = 'achieved';/g) || [];
  assert.equal(achievedWrites.length, 3, 'harness goal marker, confirmed vendor goal, and active-goal follow-up marker');
});

test('source guards: Computer cards per lead, Fleet per lead, copy picks the newest request and the real reply', () => {
  // With no lead selected a Fleet pick changes nothing hub-wide, in either client.
  for (const [name, source] of [['tui', tuiSource]]) {
    const at = source.indexOf('Select a lead first: Fleet is set per lead.');
    assert.ok(at > 0, name);
    const body = source.slice(Math.max(0, at - 700), at);
    assert.doesNotMatch(body, /\/api\/settings|patchSettingsAction\(/, `${name}: the no-lead Fleet pick must not write the hub default`);
  }
  // "Copy last reply" skips bare interruption notices in both clients.
  assert.match(tuiSource, /const isTurnNotice = \(m\) =>/);
  // A selection is copied from the frame on screen, the one its highlight is drawn on.
  assert.match(tuiSource, /const liveLines = lastCleanFrameLines\.length === s\.height \? lastCleanFrameLines : null;/);
  // Ask-mode sends are announced at send time.
  assert.match(tuiSource, /Sent in Ask mode: this lead only reads/);
});

test('source guards: an agent-started sign-in card is watched, and account-store events say what changed', () => {
  assert.match(serverSource, /async function observeToolSignIn\(lead, flow\)/);
  assert.match(serverSource, /flow\?\.assisted && !flow\.messageId && flow\.cardId && flow\.phase === 'waiting'/);
  assert.match(serverSource, /type: 'lead_tool_sign_in_completed'/);
  assert.match(serverSource, /type: 'lead_tool_sign_in_released'/);
  assert.match(serverSource, /function describeTeloginsChange\(beforeJson, afterJson\)/);
  assert.match(serverSource, /repeatsSincePrevious/);
  assert.match(serverSource, /const nameKey = key\.replace\(\/Id\$\/, 'Name'\);/);
});

test('source guards: parked turns wake across available vendors, recovered Connect contracts reattach, and goals are settled by how they were delivered', () => {
  assert.match(serverSource, /function pickParkedSubscription\(wait(?:,\s*lead = null)?\) \{/);
  assert.match(serverSource, /const providers = availableSubscriptionVendors\(wait\.computerId\);/);
  const callers = serverSource.match(/pickParkedSubscription\([^\n]*\)/g) || [];
  assert.equal(callers.length, 3, 'the definition and its two callers');
  // A turn that already runs on the computer is reattached after a restart, whatever its seat reports since.
  assert.match(serverSource, /const recoveredOnThisComputer = Boolean\(recoveredConnectWorker\?\.contractId && recoveredConnectWorker\.computerId === computerId\);/);
  // A /goal rewritten into a TEHarness prompt on a connected computer is settled as a harness turn.
  assert.match(serverSource, /if \(turn\.opts\?\.goalTurn && overlayGoal\.kind === 'harness'\) turn\.opts\.goalTurn\.deliveryMode = 'harness';/);
  // A turn that cannot attach Knowledge on a connected computer when no Knowledge-capable vendor remains is explained before anything is sent.
  assert.match(serverSource, /so TEHarness did not start this turn there without Knowledge\./);
});

test('source guards: tool sign-in waits, computer names in events, and the client send checks', () => {
  // A sign-in the agent opened with its own tool puts the lead into "waiting for sign-in" at turn end.
  assert.match(serverSource, /if \(!waitingForSignIn && !parked && !stoppedOnLimit && ok && assistantMsg\.signInCard\s*&& lead\.signInWorkflow\?\.phase === 'waiting' && !lead\.signInWorkflow\.messageId && lead\.signInWorkflow\.cardId\) \{\s*waitingForSignIn = true;/);
  assert.match(serverSource, /const toolObservation = observeToolSignIn\(lead, flow\);\s*browserObservations\.set\(flow, toolObservation\);/);
  assert.match(serverSource, /const waitingMsg = lastAssistant\?\.turnStatus === 'waiting-for-sign-in' \? lastAssistant : null;/);
  // Events name SSH computers as well as connected ones.
  assert.match(serverSource, /const name = displayComputerName\(id\);\s*if \(name && name !== id\) named = /);
  // /health counts computers that can take work now.
  assert.match(serverSource, /listOnlineConnectPeersSync\(\)\.length\s*\+ computersStore\.list\(\)\.filter\(\(c\) => c && c\.probe\?\.reachable && physicalHostSiblings\(c\.id\)\.length === 0\)\.length/);
  // A link with a temp-file name is never followed.
  assert.match(readSource('server/lib/store.mjs'), /const stat = fs\.lstatSync\(accessPath\(from\)\);\s*if \(!stat\.isFile\(\)/);
  // A held near-miss goes out as typed on leads that are not vendor CLIs, in both clients.
  assert.match(tuiSource, /if \(wasHeld && lead\) return sendPrompt\(raw\.trim\(\), ui\.enterBusyMode === 'queue' \? 'queue' : 'steer', \{ asTyped: true \}\);/);
  // "Copy last reply" in the terminal skips a reply that is still being written.
  assert.match(tuiSource, /m\.role !== 'system' && !m\.streaming && String\(m\.text \|\| ''\)\.trim\(\)/);
});

test('source guards: sign-in waits hold automation, empty Connect queues refuse cleanly after recovery checks, defaults follow the account priority', () => {
  // A sign-in the agent opened with its Computer tool holds a goal, loop, scheduler, hillclimb or
  // owner plan exactly like a sign-in blocker in the reply does.
  assert.match(serverSource, /toolSignInWait = false(?:,[^}]+)? \} = \{\}\) \{/);
  assert.match(serverSource, /const signInHold = Boolean\(assistantMsg\.signInBlocker\) \|\| Boolean\(toolSignInWait\);/);
  assert.equal(serverSource.split('if (signInHold) {').length - 1, 7, 'every automation checks the hold');
  assert.equal(serverSource.split('if (assistantMsg.signInBlocker) {').length - 1, 0);
  assert.match(serverSource, /toolSignInWait: waitingForSignIn && !signInBlocker,/);
  // Recovered Connect contracts are allowed to reattach even if all providers are currently held; if
  // the saved contract already ended and connectProviderQueue is empty, the turn ends cleanly.
  assert.match(serverSource, /if \(!recoveredOnThisComputer && !supportedConnectProviders\.size\) \{/);
  assert.match(serverSource, /if \(connectRun\.cancelled \|\| closing\) return;\s*if \(!reattach && !connectProviderQueue\.length\) \{/);
  // The Twin does not check a reply that stopped for a sign-in.
  assert.match(serverSource, /settleTwinTurn\(lead, turn, assistantMsg, \{ ok: Boolean\(ok\) && !signInHold, parked, reason \}\);/);
  assert.match(serverSource, /if \(\(lead\.queue \|\| \[\]\)\.some\(\(item\) => item\?\.wait\)\) scheduleLeadQueue\(lead\);/);
  assert.doesNotMatch(serverSource, /model or computer yourself/);
  // No vendor is placed first by the hub: defaults use the account priority, then alphabetical order.
  assert.match(serverSource, /const NEUTRAL_VENDOR_ORDER = Object\.freeze\(\['antigravity', 'claude', 'codex', 'grok'\]\);/);
  assert.doesNotMatch(serverSource, /state\.providerPriority/);
  assert.doesNotMatch(serverSource, /\['antigravity', 'codex', 'grok', 'claude'\]/);
  assert.ok(serverSource.split('vendorPriorityOrder()').length - 1 >= 5);
});

test('no test or source file of this change carries a personal home path', () => {
  // 2026-12-16 review: a test fixture used a real user name in a path. The release privacy gate
  // refuses that; this keeps it from reaching the gate at all.
  const allowed = new Set(['user', 'you', 'dev']);
  const files = [
    ...fs.readdirSync(new URL('.', import.meta.url)).filter((name) => /\.(?:mjs|js|json|sh|py)$/.test(name)).map((name) => `tests/${name}`),
    'server/teharness-server.mjs', 'server/lib/store.mjs', 'server/lib/connect-failure-text.mjs',
    'tui/teharness-tui.mjs', 'web/slash-near-miss.js',
  ];
  const seen = new Map();
  for (const file of files) {
    const text = readSource(file);
    for (const match of text.matchAll(/\/home\/([a-z][a-z0-9_-]{1,31})(?=[\/'"`\s]|$)/g)) {
      const name = match[1].toLowerCase();
      if (!allowed.has(name)) seen.set(name, [...(seen.get(name) || []), file]);
    }
  }
  const found = [...seen.keys()];
  assert.deepEqual(found, [], `home paths that name a person: ${found.map((name) => `${name} in ${[...new Set(seen.get(name))].slice(0, 3).join(', ')}`).join('; ')}`);
});

