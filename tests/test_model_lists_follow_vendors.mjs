#!/usr/bin/env node
/**
 * The model list follows the vendors' programs by itself: a model that a vendor adds appears without a change in
 * the code, a removed one leaves the choice and its leads are told, and a program that hangs, answers nonsense or
 * is missing changes nothing. The programs here are stand-ins (fixture-vendor-models.mjs); no account is used.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { localFetch } from './fixture-http.mjs';
import { vendorPrograms } from './fixture-vendor-models.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-model-lists-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME);
const programs = vendorPrograms(path.join(TMP, 'bin'));
// The hub finds the stand-ins as it finds the real programs: by name, on the PATH.
Object.assign(process.env, { HOME, XDG_STATE_HOME: path.join(TMP, 'state'), PATH: `${programs.dir}${path.delimiter}${process.env.PATH}` });
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME', 'TEHARNESS_AGY_BIN', 'TEHARNESS_STATE_DIR']) delete process.env[name];

const { createHarnessServer, resolveProviderModel } = await import('../server/teharness-server.mjs');
const { createModelLists, NEW_FOR_MS, RENEW_EVERY_MS, RENEW_ON_OPEN_MS } = await import('../server/lib/model-lists.mjs');
const { discoverModels } = await import('../server/lib/model-discovery.mjs');
const { builtinCatalog, MODEL_SEED } = await import('../server/lib/model-catalog.mjs');
const { checkCatalogParity, seedChecksum } = await import('../scripts/lib/catalog-parity-gate.mjs');
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const FIVE = ['low', 'medium', 'high', 'xhigh', 'max'];
const FOUR = ['low', 'medium', 'high', 'xhigh'];
// What the four programs really offered on 2026-12-22, shortened to what matters here.
const TODAY = {
  claude: [['claude-opus-5-6', 'Claude Opus 5.6', FIVE], ['claude-fable-5-2', 'Claude Fable 5.2', FIVE], ['claude-sonnet-5-6', 'Claude Sonnet 5.6', FIVE],
    ['claude-haiku-5-5', 'Claude Haiku 5.5', FIVE], ['claude-opus-5-5', 'Claude Opus 5.5', FIVE], ['claude-sonnet-5-5', 'Claude Sonnet 5.5', FIVE]],
  codex: [['gpt-6.3-astra', 'GPT-6.3-Astra', FIVE], ['gpt-6.2-sol', 'GPT-6.2-Sol', FIVE], ['gpt-6.1-terra', 'GPT-6.1-Terra', FIVE],
    ['gpt-6-luna', 'GPT-6-Luna', FOUR], ['gpt-6.2-astra', 'GPT-6.2-Astra', FIVE], ['gpt-6.1-sol', 'GPT-6.1-Sol', FIVE]],
  antigravity: [['gemini-4-neon', 'Gemini Neon', FOUR], ['gemini-4-carbon', 'Gemini Carbon', ['low', 'medium', 'high']], ['gemini-helium', 'Gemini Helium', FOUR],
    ['gemini-4-hydrogen', 'Gemini Hydrogen', FOUR], ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', []], ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', []],
    ['claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high']]],
  grok: [['grok-4.7', 'Grok 4.7', FOUR], ['grok-4.7-build-fast', 'Grok 4.7 Fast', FOUR], ['grok-4.6', 'Grok 4.6', FOUR]],
};
const VENDORS = Object.keys(TODAY);
const ids = (rows) => rows.map((row) => row.id);
const ORCHESTRATOR = 'gemini-pro-orchestrator-argon';     // offered until this day, and gone

async function until(check, what, limit = 60_000) {
  const end = Date.now() + limit;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`not in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function hub(t, stateDir, modelLists = {}) {
  // Each test has a home of its own: the programs keep their lists there, and the hub reads them.
  const env = homeFor(path.join(stateDir, 'home'));
  const instance = createHarnessServer({ port: 0, stateDir, execMode: 'live-cli', localLlmUrl: '', probeVersionsOnStart: false,
    modelLists: { timing: { delay: 0, every: 50 }, env, ...modelLists } });
  const { url } = await instance.listen();
  let open = true;
  const close = async () => { if (open) { open = false; await instance.close(); } };
  t.after(close);
  const call = async (method, route, body) => {
    const res = await localFetch(`${url}${route}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const state = async () => (await call('GET', '/api/state')).body;
  const answered = (vendors = VENDORS) => until(async () => {
    const now = await state();
    return vendors.every((vendor) => now.modelCatalog.lists[vendor].source === 'program' && !now.modelCatalog.lists[vendor].reading) && now;
  }, 'the programs have answered');
  return { url, call, state, answered, close };
}

const offerToday = () => { for (const vendor of VENDORS) programs.offer(vendor, TODAY[vendor]); };
const newState = () => fs.mkdtempSync(path.join(TMP, 'state-'));
const homeFor = (dir) => { fs.mkdirSync(dir, { recursive: true }); return { ...process.env, HOME: dir }; };

test('today: Opus 5.6, Sonnet 5.6 and Gemini Helium arrive, the Argon orchestrator goes, and no lead is switched', async (t) => {
  offerToday();
  const stateDir = newState();
  // The last release wrote its list by hand. A lead was left on the model that has disappeared since.
  assert.ok(ids(MODEL_SEED.vendors.antigravity).includes(ORCHESTRATOR));
  const before = await hub(t, stateDir, { program: () => null });
  const old = await before.state();
  assert.deepEqual(ids(old.providers.claude.models), ids(MODEL_SEED.vendors.claude), 'without a program the release has a list');
  assert.equal(old.modelCatalog.lists.claude.source, 'release');
  const made = await before.call('POST', '/api/leads', { name: 'Old model', provider: 'antigravity', model: ORCHESTRATOR });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await before.close();

  const now = await hub(t, stateDir);
  const seen = await now.answered();
  const claude = seen.providers.claude.models;
  assert.deepEqual(ids(claude), ['claude-opus-5-6', 'claude-fable-5-2', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
  assert.deepEqual(claude.filter((row) => row.isNew).map((row) => row.label), ['Claude Opus 5.6', 'Claude Sonnet 5.6']);
  assert.deepEqual(claude[0].efforts, FIVE);
  assert.equal(claude[0].defaultEffort, 'high', 'every vendor starts at high effort');
  const gemini = seen.providers.antigravity.models;
  assert.ok(gemini.some((row) => row.id === 'gemini-helium' && row.isNew && row.label === 'Gemini Helium' && row.effortInModelId));
  assert.ok(!ids(gemini).includes(ORCHESTRATOR));
  assert.deepEqual(ids(seen.providers.codex.models), ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna'], 'the default stays first');
  assert.ok(!seen.providers.codex.models.some((row) => row.isNew), 'a model that was offered before is not new');
  assert.deepEqual(ids(seen.providers.codex.moreModels), ['gpt-6.2-astra', 'gpt-6.1-sol'], 'earlier versions are found by name');
  assert.deepEqual(ids(seen.providers.antigravity.moreModels), ['claude-opus-5-5'], 'another vendor has a list of its own');

  const lead = seen.leads.find((entry) => entry.name === 'Old model');
  assert.equal(lead.model, ORCHESTRATOR, 'the lead stays on its model');
  assert.equal(lead.modelLabel, 'Gemini Orchestrator Argon');
  assert.equal(lead.modelGone.successor.id, 'gemini-pro-orchestrator-neon');
  const notes = lead.messages.filter((message) => message.kind === 'model-gone');
  assert.equal(notes.length, 1, 'it is told once');
  assert.match(notes[0].text, /no longer offers Gemini Orchestrator Argon.*not switched.*\/model Gemini Orchestrator Neon/s);

  // Nobody gets another model in its place without having asked for it.
  const refused = await now.call('POST', '/api/leads', { provider: 'antigravity', model: ORCHESTRATOR });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'model_removed');
  assert.match(refused.body.message, /successor is Gemini Orchestrator Neon/);
  const changed = await now.call('PATCH', `/api/leads/${lead.id}`, { model: 'gemini-pro-orchestrator-neon' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const after = await until(async () => { const found = (await now.state()).leads.find((entry) => entry.id === lead.id); return found.model !== ORCHESTRATOR && found; }, 'the lead changes');
  assert.equal(after.model, 'gemini-pro-orchestrator-neon');
  assert.equal((await now.call('PATCH', `/api/leads/${lead.id}`, { model: ORCHESTRATOR })).body.error, 'model_removed');
});

test('an updated program changes the list of every vendor without a restart and without a change in the code', async (t) => {
  offerToday();
  const here = await hub(t, newState());
  await here.answered();
  const next = {
    claude: [['claude-opus-7', 'Claude Opus 7', [...FIVE, 'beyond']], ...TODAY.claude.filter(([id]) => id !== 'claude-haiku-5-5')],
    codex: [['gpt-7-sol', 'GPT-7-Sol', FIVE], ...TODAY.codex.filter(([id]) => id !== 'gpt-6.1-terra')],
    antigravity: [['gemini-5-xenon', 'Gemini Xenon', FOUR], ...TODAY.antigravity.filter(([id]) => id !== 'gemini-4-carbon')],
    grok: [['grok-5', 'Grok 5', FOUR], ...TODAY.grok.filter(([id]) => id !== 'grok-4.7-build-fast')],
  };
  for (const vendor of VENDORS) {
    const [added] = next[vendor][0];
    const [dropped] = TODAY[vendor].find(([id]) => !ids(next[vendor].map(([name]) => ({ id: name }))).includes(id));
    programs.offer(vendor, next[vendor]);
    programs.update(vendor);
    const seen = await until(async () => { const now = await here.state(); return ids(now.providers[vendor].models).includes(added) && now; }, `${added} appears`);
    const row = seen.providers[vendor].models.find((entry) => entry.id === added);
    assert.equal(row.isNew, true, `${added} is marked new`);
    assert.ok(row.efforts.length >= 4 && !row.efforts.includes('beyond'), 'with the effort levels that this release can send');
    assert.ok(![...ids(seen.providers[vendor].models), ...ids(seen.providers[vendor].moreModels)].includes(dropped), `${dropped} leaves the choice`);
    const made = await here.call('POST', '/api/leads', { provider: vendor, model: added });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await here.state()).leads.find((lead) => lead.model === added)?.modelLabel, row.label);
    assert.equal((await here.call('POST', '/api/leads', { provider: vendor, model: dropped })).body.error, 'model_removed');
  }
  // The newest strong model of a vendor is now the one that a new lead gets.
  const lists = (await here.state()).providers;
  assert.deepEqual([lists.claude, lists.codex, lists.grok].map((provider) => provider.models[0].id), ['claude-opus-7', 'gpt-7-sol', 'grok-5']);
});

test('a program that hangs, answers nonsense, ends with an error or is missing changes nothing in the list', async (t) => {
  offerToday();
  let ahead = 0;
  let timeoutMs = 20_000;                    // the good answers may take their time on a busy computer
  const discover = (vendor, options) => discoverModels(vendor, { ...options, timeoutMs });
  const here = await hub(t, newState(), { discover, now: () => Date.now() + ahead });
  const good = await here.answered();
  timeoutMs = 700;
  for (const how of ['hangs', 'nonsense', 'crashes']) {
    for (const vendor of VENDORS) programs.offer(vendor, { how });
    ahead += RENEW_ON_OPEN_MS + 60_000;
    const asked = Date.now();
    const renewed = await here.call('POST', '/api/models/renew', {});
    assert.ok(Date.now() - asked < 600, 'opening the list waits for no program');
    assert.deepEqual([...renewed.body.reading].sort(), [...VENDORS].sort());
    const seen = await until(async () => { const now = await here.state(); return VENDORS.every((vendor) => now.modelCatalog.lists[vendor].failed) && now; }, `every program ${how}`);
    for (const vendor of VENDORS) {
      assert.deepEqual(seen.providers[vendor].models, good.providers[vendor].models, `${vendor} ${how}`);
      assert.deepEqual(seen.providers[vendor].moreModels, good.providers[vendor].moreModels);
      assert.equal(seen.modelCatalog.lists[vendor].at, good.modelCatalog.lists[vendor].at, 'the list says how old it is');
    }
  }
});

test('the last good list survives a restart without any program, and "new" ends after a week', async (t) => {
  offerToday();
  const stateDir = newState();
  const first = await hub(t, stateDir);
  const good = await first.answered();
  await first.close();
  let ahead = 0;
  const later = await hub(t, stateDir, { program: () => null, now: () => Date.now() + ahead });
  const seen = await later.state();
  assert.deepEqual(seen.providers.claude.models, good.providers.claude.models);
  assert.equal(seen.modelCatalog.lists.claude.source, 'program');
  await later.close();
  ahead = NEW_FOR_MS + 60_000;
  const week = await hub(t, stateDir, { program: () => null, now: () => Date.now() + ahead });
  const old = await week.state();
  assert.deepEqual(ids(old.providers.claude.models), ids(good.providers.claude.models));
  assert.ok(!old.providers.claude.models.some((row) => row.isNew));
});

test('starting waits for no program', async (t) => {
  for (const vendor of VENDORS) programs.offer(vendor, { how: 'hangs' });
  const began = Date.now();
  const here = await hub(t, newState(), { discover: (vendor, options) => discoverModels(vendor, { ...options, timeoutMs: 1_500 }) });
  const seen = await here.state();
  assert.ok(Date.now() - began < 5_000);
  assert.deepEqual(ids(seen.providers.grok.models), ids(MODEL_SEED.vendors.grok));
});

test('each account has its own list: the union is offered, and a launch may only take an account that has the model', async () => {
  offerToday();
  programs.offer('codex', { accounts: { 'seat-large': { models: TODAY.codex }, 'seat-small': { models: TODAY.codex.slice(1) } } });
  const seats = ['seat-small', 'seat-large'].map((id) => ({ id, profileDir: path.join(TMP, id), enabled: true }));
  const lists = createModelLists({ seed: builtinCatalog(), env: homeFor(newState()), accounts: (vendor) => (vendor === 'codex' ? seats : []), program: (vendor) => (vendor === 'codex' ? programs.program(vendor) : null) });
  lists.start({ delay: 0, every: 60_000 });
  await until(() => lists.info().codex.source === 'program' && !lists.info().codex.reading, 'both accounts answer');
  assert.ok(ids(lists.catalog('codex').models).includes('gpt-6.3-astra'));
  assert.equal(lists.accountOffers('codex', 'seat-large', 'gpt-6.3-astra'), true);
  assert.equal(lists.accountOffers('codex', 'seat-small', 'gpt-6.3-astra'), false);
  assert.equal(lists.accountOffers('codex', 'seat-small', 'gpt-6.2-sol'), true);
  assert.equal(lists.accountOffers('codex', 'seat-small', 'gpt-9-sol'), null, 'nobody has said it');
  // An account that is switched off does not add its models.
  seats[1].enabled = false;
  assert.ok(!ids(lists.catalog('codex').models).includes('gpt-6.3-astra'));
  await lists.stop();
});

test('a model is not called removed while the account that has it has not answered', async () => {
  let answer = null;
  let ahead = 0;
  const sources = [];
  const seats = ['seat-one', 'seat-two'].map((id) => ({ id, profileDir: path.join(TMP, 'quiet', id), enabled: true }));
  const rows = (list) => ({ at: null, models: list.map(([id, , efforts]) => ({ id, efforts })) });
  const lists = createModelLists({ seed: builtinCatalog(), env: homeFor(newState()), now: () => Date.now() + ahead,
    accounts: (vendor) => (vendor === 'codex' ? seats : []), program: (vendor) => (vendor === 'codex' ? programs.program(vendor) : null),
    discover: async (vendor, { profileDir }) => {
      if (profileDir.endsWith('one')) return rows(TODAY.codex.slice(1));
      await new Promise((resolve) => setTimeout(resolve, 30));
      sources.push(lists.info().codex.source);
      return answer;
    } });
  lists.start({ delay: 0, every: 5 });
  await until(() => lists.info().codex.failed, 'the second account does not answer');
  assert.equal(sources[0], 'release', 'one account alone does not change the list');
  assert.equal(lists.complete('codex'), false);
  answer = rows(TODAY.codex);
  ahead = 16 * 60_000;
  await until(() => lists.complete('codex'), 'it answers later');
  assert.ok(ids(lists.offered('codex')).includes(TODAY.codex[0][0]));
  assert.equal(lists.removed('codex', TODAY.codex[0][0]), null);
  await lists.stop();
});

test('the programs are asked again after a few hours, and one after the other', async () => {
  offerToday();
  let ahead = 0;
  let running = 0;
  let most = 0;
  const asked = [];
  const lists = createModelLists({ seed: builtinCatalog(), env: homeFor(newState()), program: (vendor) => programs.program(vendor), now: () => Date.now() + ahead,
    discover: async (vendor) => {
      asked.push(vendor); running += 1; most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return { at: null, models: TODAY[vendor].map(([id, , efforts]) => ({ id, efforts })) };
    } });
  assert.deepEqual(lists.renew(), [], 'nothing is asked before the start');
  lists.start({ delay: 0, every: 5 });
  await until(() => asked.length >= 4, 'the first round');
  await lists.settled();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(asked.length, 4, 'a fresh list is not asked for again');
  ahead = RENEW_EVERY_MS + 1_000;
  await until(() => asked.length >= 8, 'the next round');
  await lists.settled();
  assert.equal(most, 1);
  await lists.stop();
});

test('the terminal shows new and removed models, the age of the list and what typing finds', async (t) => {
  offerToday();
  const stateDir = newState();
  const before = await hub(t, stateDir, { program: () => null });
  await before.call('POST', '/api/leads', { name: 'Old model', provider: 'antigravity', model: ORCHESTRATOR });
  await before.close();
  const here = await hub(t, stateDir);
  const lead = (await here.answered()).leads.find((entry) => entry.name === 'Old model');
  await here.call('POST', '/api/active-lead', { leadId: lead.id }).catch(() => {});
  const draw = (size) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'tui/teharness-tui.mjs'), '--url', here.url, '--modal', 'model', '--snapshot-ansi', size, '--theme', 'dark'],
      { env: { ...process.env, TEHARNESS_URL: '', TERM: 'xterm-256color' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', (chunk) => { text += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(stripVTControlCharacters(text)));
  });
  const wide = await draw('140x60');
  assert.match(wide, /SWITCH LEAD MODEL/);
  assert.match(wide, /Claude Opus 5\.6[^\n]*New/);
  assert.match(wide, /Gemini Helium[^\n]*New/);
  assert.match(wide, /Gemini Orchestrator Argon[^\n]*Removed/);
  assert.match(wide, /list: just now · type to find \d+ more/);
  assert.doesNotMatch(wide, /GPT-6\.1 Sol/);
});

test('no model of a vendor is written into the code, and somebody who writes one there is told', () => {
  const now = checkCatalogParity(ROOT);
  assert.deepEqual(now.violations, []);
  assert.ok(now.scannedFiles > 100);
  const dir = path.join(TMP, 'gate');
  const plant = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  plant('server/lib/a.mjs', "const best = ['claude-opus-9', 'gpt-9.1-sol', 'gemini-9-neon', 'grok-9'];\n");
  plant('web/b.js', "const label = 'Sonnet 9.2';\nconst rule = /^claude-sonnet/;\nconst family = 'gpt-sol';\n");
  plant('tui/c.mjs', "if (model === 'gemini-pro-orchestrator') wait();\n");
  const seed = { ...structuredClone(MODEL_SEED), sha256: '' };
  seed.sha256 = seedChecksum(seed);
  plant('server/lib/model-seed.v1.json', JSON.stringify(seed));
  assert.deepEqual(checkCatalogParity(dir).violations.map((line) => /^(\S+?):(\d+): .*?"(.*?)"/.exec(line).slice(1).join(' ')).sort(),
    ['server/lib/a.mjs 1 claude-opus-9', 'server/lib/a.mjs 1 gemini-9-neon', 'server/lib/a.mjs 1 gpt-9.1-sol', 'server/lib/a.mjs 1 grok-9',
      'tui/c.mjs 1 gemini-pro-orchestrator', 'web/b.js 1 Sonnet 9.2']);
  seed.vendors.claude.push({ id: 'claude-opus-9' });
  plant('server/lib/model-seed.v1.json', JSON.stringify(seed));
  assert.ok(checkCatalogParity(dir).violations.some((line) => line.includes('model-seed-edited')));
});

test('an old name or a family means the newest model, an exact one is taken as it is', () => {
  const rows = (list) => list.map(([id, label, efforts]) => ({ id, label, short: label, efforts, defaultEffort: 'high', effortInModelId: id.startsWith('gemini-') && efforts.length > 0 }));
  const map = { claude: { id: 'claude', models: rows(TODAY.claude.slice(0, 4)), moreModels: rows(TODAY.claude.slice(4)) },
    antigravity: { id: 'antigravity', models: rows(TODAY.antigravity.slice(0, 6)), moreModels: [] } };
  assert.equal(resolveProviderModel('claude', 'opus', map).id, 'claude-opus-5-6');
  assert.equal(resolveProviderModel('claude', 'claude-opus-4-6', map).id, 'claude-opus-5-6');
  assert.equal(resolveProviderModel('claude', 'claude-opus-5-5', map).id, 'claude-opus-5-5', 'an earlier version that is still offered');
  assert.deepEqual([resolveProviderModel('antigravity', 'gemini-4-neon-xhigh', map)].map((row) => [row.id, row.inferredEffort])[0], ['gemini-4-neon', 'xhigh']);
  assert.equal(resolveProviderModel('antigravity', 'gemini-3.1-pro', map).id, 'gemini-4-carbon');
});
