// Turning a rented GPU off deletes what is on it, so TEHarness asks first. The same when its last lead leaves and the
// GPU turns off because of that. A stand-in Instance Manager and a stand-in model answer here. No GPU, no provider and
// no network outside this computer is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { promisify, stripVTControlCharacters } from 'node:util';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { readOperatorToken } from '../server/lib/operator-auth.mjs';
import { listManagedInstances, managedProvider, rentalStopQuestion, stopManagedRental } from '../server/lib/managed-instances.mjs';
import { formatLeadInstanceBadge, normalizeLeadModelInstance } from '../server/lib/model-instances.mjs';
import { createEmbeddedInstanceManager, findPython3 } from '../tui/lib/embedded-im.mjs';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../bin/teharness.mjs');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ID = 'tegpu-' + 'a1'.repeat(12);
const OTHER = 'tegpu-' + 'b2'.repeat(12);
const UNIT = 'tegpu-rent-' + '0a'.repeat(8);
const COMMAND = 'instance-manager managed download ' + ID;
const WARNING = 'Everything on this GPU server is deleted when it stops. Download what you want to keep first, or ask your agent to do it.';
// The questions of the rental site, word for word as Instance Manager passes them on.
const READY = 'Nothing has been stopped yet. The first hour is charged in full: $2.29. You can still use 41 minutes of it. '
  + 'Everything on this GPU server is deleted when it stops: files you sent, models you made and conversations kept there. '
  + 'Download what you want to keep first, or ask your agent to do it. Then confirm to stop it.';
const STARTING = 'Nothing has been stopped yet. Your GPU server has started and is getting ready. The first hour is charged in full: $2.29. '
  + 'You can still use 52 minutes of it. Confirm to stop it now.';

const row = (more) => ({ id: ID, status: 'running', gpu_id: 'RTX PRO 6000', model: 'managed-test', provider: 'toolsenabled', vendor: 'toolsenabled',
  tools: true, instance_slots: 4, endpoint_url: 'http://127.0.0.1:9/v1', stoppable: true, unit: '', turns_off_after: null, ...more });
const asked = (more) => ({ where: 'toolsenabled', deletes_files: true, message: READY, warning: 'Everything on this GPU is deleted when it turns off.',
  download_command: COMMAND, files_folder: '/home/user/Downloads/instance-manager-files', ...more });
const rented = { instances: [row()], questions: { [ID]: asked() } };
const starting = { instances: [], starting: [row({ status: 'starting', model: 'Qwen 4 35B', endpoint_url: undefined })],
  questions: { [ID]: asked({ deletes_files: false, message: STARTING, warning: '', download_command: '', files_folder: '' }) } };
const older = { older: true, instances: [row({ gpu_id: 'L40S', provider: 'nebius', vendor: 'nebius', unit: undefined, turns_off_after: undefined })] };
const here = { instances: [row({ gpu_id: 'RTX 5090', provider: 'local', vendor: 'local' })],
  questions: { [ID]: asked({ where: 'local', deletes_files: false, message: '', warning: '', download_command: '', files_folder: '' }) } };
// A rental that TEHarness started has no window of its own, so it ends with its last lead.
const ends = (more) => ({ instances: [row({ gpu_id: 'L40S', provider: 'nebius', vendor: 'nebius', unit: UNIT, turns_off_after: 5, ...more })],
  questions: { [ID]: asked({ where: 'nebius', message: '' }) } });
const LAST = 'GPU work is the last lead or window on this GPU. When it disconnects, the GPU turns off within about 5 seconds. ' + WARNING;

// Understands `managed list`, `status` and `stop` like the real program. An older version knows only `--json`, stops at
// once, and ends with a usage error when it gets an option it does not know.
const STAND_IN = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
const file = path.join(__dirname, 'manager.json'), cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.appendFileSync(path.join(__dirname, 'calls.ndjson'), JSON.stringify(args) + '\\n');
const print = (data) => console.log(JSON.stringify(data));
const fail = (error) => { print({ ok: false, error }); process.exit(1); };
const [area, verb, id] = args;
if (area !== 'managed' || cfg.broken || cfg.silent && verb === 'list') { process.stderr.write('No answer.'); process.exit(9); }
if (verb === 'list') print({ ok: true, instances: cfg.instances, ...(cfg.starting ? { starting: cfg.starting } : {}) });
else if (verb === 'status') print({ ok: true, instance: cfg.instances.find((item) => item.id === id) });
else if (verb === 'stop') {
  const known = ['--help', '--json', ...(cfg.older ? [] : ['--ask', '--delete-files', '--download', '--to'])];
  const usage = 'usage: te-instance-manager managed stop ' + known.map((option) => '[' + option + ']').join(' ') + ' id';
  if (args.includes('--help')) { console.log(usage); process.exit(0); }
  const odd = args.slice(3).filter((option) => !known.includes(option));
  if (odd.length) { process.stderr.write(usage + '\\nerror: unrecognized arguments: ' + odd.join(' ')); process.exit(2); }
  if (cfg.error) fail(cfg.error);
  const question = (cfg.questions || {})[id];
  if (!cfg.older && !question) fail('This GPU was not started on this computer, or it has already stopped. Stop it where it was started.');
  if (args.includes('--ask')) { print({ ok: true, id, ...question }); process.exit(0); }
  if (!cfg.older && (question.message || question.deletes_files) && !args.includes('--delete-files')) fail((question.message || question.warning) + ' Add --delete-files to turn it off.');
  fs.writeFileSync(file, JSON.stringify({ ...cfg, instances: [], starting: undefined, questions: {}, stopped: [...(cfg.stopped || []), id] }));
  print({ ok: true, id, stopping: true });
} else process.exit(3);
`;

function fixture(t, config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-stop-test-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.writeFileSync(path.join(home, 'te-instance-manager'), STAND_IN, { mode: 0o700 });
  // A stand-in for the service manager, so that no real service is ever touched.
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/usr/bin/env node
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(path.join(home, 'services.ndjson'))}, JSON.stringify(args) + '\\n');
if (args.includes('show')) console.log('active\\nsuccess');
`, { mode: 0o700 });
  const save = (next) => fs.writeFileSync(path.join(home, 'manager.json'), JSON.stringify(next));
  save(config);
  const lines = (name) => { try { return fs.readFileSync(path.join(home, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line)); } catch { return []; } };
  const before = Object.fromEntries(['TEHARNESS_MANAGED_RUNNER', 'PATH', 'HOME'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { TEHARNESS_MANAGED_RUNNER: path.join(home, 'te-instance-manager'), PATH: bin, HOME: home });
  const cleanUp = () => {
    for (const [key, value] of Object.entries(before)) if (value == null) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(home, { recursive: true, force: true });
  };
  const addUnit = () => {
    fs.mkdirSync(path.join(home, 'managed-rentals'), { recursive: true });
    fs.writeFileSync(path.join(home, 'managed-rentals', UNIT + '.json'), JSON.stringify({ unit: UNIT, startedAt: new Date().toISOString(),
      vendor: 'nebius', platform: 'gpu-l40s-d', gpuLabel: 'L40S', region: 'eu-north1', model: 'qwen4:35b-a3b', minutes: 30 }));
  };
  const all = {
    home, bin, save, addUnit, cleanUp, stateDir: home,
    config: () => JSON.parse(fs.readFileSync(path.join(home, 'manager.json'), 'utf8')),
    stopped: () => all.config().stopped || [],
    stopCalls: () => lines('calls.ndjson').filter((args) => args[1] === 'stop').map((args) => args.slice(2)),
    serviceStops: () => lines('services.ndjson').filter((args) => args.includes('stop')),
  };
  return all;
}

// -- the hub's own functions --------------------------------------------------------------------

function local(t, config) {
  const all = fixture(t, config);
  t.after(all.cleanUp);
  return all;
}

test('the question names the price and the files, and stops nothing', async (t) => {
  const at = local(t, rented);
  assert.deepEqual(await rentalStopQuestion({ id: ID }, at), { ok: true, id: ID, deletesFiles: true, text: READY, downloadCommand: COMMAND,
    filesFolder: '/home/user/Downloads/instance-manager-files' });
  assert.deepEqual(at.stopCalls(), [[ID, '--ask', '--json']]);
  assert.deepEqual(at.stopped(), []);
});

test('an agent without deleteFiles gets the sentence, and nothing stops', async (t) => {
  const at = local(t, rented);
  for (const deleteFiles of [undefined, false, null, 'true', 1, 'yes']) {
    await assert.rejects(stopManagedRental({ id: ID, deleteFiles }, at), (err) => {
      assert.equal(err.code, 'CONFIRM_DELETE');
      assert.ok(err.message.startsWith(READY), err.message);
      assert.ok(err.message.includes('`' + COMMAND + '` downloads the files.'), err.message);
      assert.match(err.message, /repeat this with deleteFiles: true, or with --delete-files on the command line\.$/);
      return true;
    });
  }
  assert.ok(at.stopCalls().every((call) => call[1] === '--ask'));
  assert.deepEqual(at.stopped(), []);
});

test('with deleteFiles the GPU stops, with one call', async (t) => {
  const at = local(t, rented);
  assert.deepEqual(await stopManagedRental({ id: ID, deleteFiles: true }, at), { ok: true, id: ID, stopping: true });
  assert.deepEqual(at.stopCalls(), [[ID, '--delete-files', '--json']]);
  assert.deepEqual(at.stopped(), [ID]);
});

test('while it starts there are no files, but the first hour is charged', async (t) => {
  const at = local(t, starting);
  const ask = await rentalStopQuestion({ id: ID }, at);
  assert.deepEqual([ask.deletesFiles, ask.text, ask.downloadCommand], [false, STARTING, '']);
  await assert.rejects(stopManagedRental({ id: ID }, at), (err) => err.code === 'CONFIRM_DELETE' && err.message.includes('$2.29'));
  assert.deepEqual(at.stopped(), []);
  await stopManagedRental({ id: ID, deleteFiles: true }, at);
  assert.deepEqual(at.stopped(), [ID]);
});

test('a GPU from another provider gets the standard warning', async (t) => {
  const at = local(t, { instances: [row({ provider: 'vast', vendor: 'vast', secure_cloud: true })], questions: { [ID]: asked({ where: 'vast', message: '' }) } });
  const ask = await rentalStopQuestion({ id: ID }, at);
  assert.deepEqual([ask.deletesFiles, ask.text, ask.downloadCommand], [true, WARNING, COMMAND]);
  await assert.rejects(stopManagedRental({ id: ID }, at), (err) => err.message.startsWith('Nothing was stopped. ' + WARNING));
  assert.deepEqual(at.stopped(), []);
});

test('a model on this computer stops without a warning, because nothing is deleted', async (t) => {
  const at = local(t, here);
  assert.equal((await rentalStopQuestion({ id: ID }, at)).text, '');
  await stopManagedRental({ id: ID }, at);
  assert.deepEqual(at.stopCalls().at(-1), [ID, '--json']);
  assert.deepEqual(at.stopped(), [ID]);
});

test('an older Instance Manager: the standard warning first, then one call without the option it does not know', async (t) => {
  const at = local(t, older);
  const ask = await rentalStopQuestion({ id: ID }, at);
  assert.deepEqual([ask.deletesFiles, ask.text, ask.downloadCommand], [true, WARNING, '']);
  await assert.rejects(stopManagedRental({ id: ID }, at), { code: 'CONFIRM_DELETE' });
  assert.ok(!at.stopCalls().some((call) => call.length === 2 && call[1] === '--json'), 'it was never asked to stop');
  assert.deepEqual(at.stopped(), []);
  const seen = at.stopCalls().length;
  assert.deepEqual(await stopManagedRental({ id: ID, deleteFiles: true }, at), { ok: true, id: ID, stopping: true });
  assert.deepEqual(at.stopCalls().slice(seen), [[ID, '--delete-files', '--json'], ['--help'], [ID, '--json']]);
  assert.deepEqual(at.stopped(), [ID]);
});

test('any other error is passed on, and there is no second call without the option', async (t) => {
  const error = 'ToolsEnabled cannot be reached right now. Nothing was stopped. Try again in a minute.';
  const at = local(t, { ...rented, error });
  await assert.rejects(rentalStopQuestion({ id: ID }, at), { message: error });
  await assert.rejects(stopManagedRental({ id: ID }, at), { message: error });
  await assert.rejects(stopManagedRental({ id: ID, deleteFiles: true }, at), { message: error });
  assert.ok(at.stopCalls().every((call) => call.includes('--ask') || call.includes('--delete-files') || call.includes('--help')), JSON.stringify(at.stopCalls()));
  at.save({ ...older, broken: true });      // Not even the help can be read: nobody knows the version, so nothing is stopped.
  const seen = at.stopCalls().length;
  await assert.rejects(stopManagedRental({ id: ID, deleteFiles: true }, at), /Could not reach Instance Manager/);
  assert.deepEqual(at.stopCalls().slice(seen), [[ID, '--delete-files', '--json'], ['--help']]);
  assert.deepEqual(at.stopped(), []);
});

test('a rental that TEHarness started: a warning as soon as its model runs', async (t) => {
  const at = local(t, { instances: [] });
  at.addUnit();
  assert.equal((await rentalStopQuestion({ unit: UNIT }, at)).text, '');                          // Still starting.
  at.save({ instances: [row({ unit: UNIT })], questions: { [ID]: asked({ where: 'nebius', message: '' }) } });
  const ask = await rentalStopQuestion({ unit: UNIT }, at);
  assert.deepEqual([ask.id, ask.deletesFiles, ask.text, ask.downloadCommand], [ID, true, WARNING, COMMAND]);
  await assert.rejects(stopManagedRental({ unit: UNIT }, at), { code: 'CONFIRM_DELETE' });
  at.save({ instances: [row({ unit: 'tegpu-rent-' + '0b'.repeat(8) })], questions: { [ID]: asked() } });
  assert.equal((await rentalStopQuestion({ unit: UNIT }, at)).text, '');                          // Another rental runs.
  at.save(older);                                                                                 // It does not say which one runs.
  assert.equal((await rentalStopQuestion({ unit: UNIT }, at)).text, WARNING);
  at.save({ ...older, broken: true });
  assert.equal((await rentalStopQuestion({ unit: UNIT }, at)).text, WARNING);
  await assert.rejects(stopManagedRental({ unit: UNIT }, at), { code: 'CONFIRM_DELETE' });
  assert.deepEqual(at.serviceStops(), []);
  assert.deepEqual(await stopManagedRental({ unit: UNIT, deleteFiles: true }, at), { ok: true, unit: UNIT, stopping: true });
  assert.deepEqual(at.serviceStops(), [['--user', 'stop', '--no-block', UNIT]]);
  for (const bad of [{ unit: 'sshd' }, { unit: 'tegpu-rent-' + '0'.repeat(16) }, { id: 'tegpu-nope' }, {}]) {
    await assert.rejects(rentalStopQuestion(bad, at), /Select a/);
    await assert.rejects(stopManagedRental({ ...bad, deleteFiles: true }, at), /Select a/);
  }
});

// -- the hub, the command line and the terminal ---------------------------------------------------

// A model that answers "Done." With `hold`, its answers stay open until the hub closes them.
async function model(t) {
  const seen = [];
  const state = { hold: false };
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"managed-test"}]}');
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ at: Date.now(), body: JSON.parse(raw) });
    const say = (content) => res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (state.hold) return void say('A long answer begins');
    say('Done.');
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, state, url: `http://127.0.0.1:${server.address().port}/v1` };
}

async function hubFor(t, config) {
  const at = fixture(t, config);
  const srv = createHarnessServer({ stateDir: at.home, host: '127.0.0.1', port: 0, workspaceDir: at.home, execMode: 'live-cli',
    probeVersionsOnStart: false, attachConnectors: false, enableFleetHub: false, quiet: true });
  const { url } = await srv.listen();
  t.after(async () => { await srv.close(); at.cleanUp(); });
  const token = readOperatorToken(at.home);
  const env = { ...process.env, TEHARNESS_OPERATOR_TOKEN: token, TEHARNESS_INSTANCE_MANAGER: 'builtin', TERM: 'xterm-256color' };
  const request = async (ep, body, method = body ? 'POST' : 'GET') => {
    const res = await fetch(url + ep, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
    return { status: res.status, ...await res.json() };
  };
  const im = async (...args) => {
    try {
      const { stdout } = await exec(process.execPath, [cli, 'im', ...args, '--url', url], { env });
      return { code: 0, out: stdout };
    } catch (err) {
      return { code: err.code, out: String(err.stdout || '') + String(err.stderr || '') };
    }
  };
  return Object.assign(at, { url, env, request, im, leads: async () => (await request('/api/state')).leads });
}

async function eventually(check, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(50)) if (await check()) return;
  assert.fail('Not in time: ' + what);
}

/** The real terminal program on a screen of its own. `see` waits until the screen shows a text. */
function terminal(t, hub, cols = 120, rows = 38) {
  const session = createEmbeddedInstanceManager({ exe: process.execPath, args: [cli, 'tui', '--url', hub.url, '--view', 'instances'], cols, rows, env: hub.env });
  t.after(async () => { session.close(); await Promise.race([session.done, pause(3000)]); });
  const screen = () => session.renderLines(cols, rows).map((line) => stripVTControlCharacters(line).trimEnd());
  // The window with the question about the last lead lies over the rest of the screen.
  const over = (rows = screen(), y = rows.findIndex((line) => line.includes(LEAVE))) => {
    if (y < 0) return [];
    const x = rows[y].indexOf(LEAVE), left = rows[y].lastIndexOf('│', x), right = rows[y].indexOf('│', x);
    return rows.slice(y, rows.findIndex((line, i) => i > y && line[left] === '╰')).map((line) => line.slice(left + 1, right).trim());
  };
  const flat = () => [...screen().map((line) => line.replace(/^.*?│ (?=[^│]*│?$)/, '').replace(/[│┃]/g, ' ').trim()), ...over()].join(' ').replace(/\s+/g, ' ');
  const see = async (...texts) => {
    for (const end = Date.now() + 20000; Date.now() < end; await pause(60)) if (texts.every((text) => flat().includes(text))) return flat();
    assert.fail(`The screen does not show ${JSON.stringify(texts.filter((text) => !flat().includes(text)))}:\n${screen().join('\n')}`);
  };
  const press = (keys) => session.write(keys);
  const click = (text) => {
    const y = screen().findIndex((line) => line.includes(text));
    const x = screen()[y].indexOf(text) + 2;
    press(`\x1b[<0;${x};${y + 1}M\x1b[<0;${x};${y + 1}m`);
  };
  return { screen, flat, over: () => over().join(' ').replace(/\s+/g, ' '), see, press, click };
}
async function openRentals(tui, ...texts) {
  await tui.see('GPU INSTANCE MANAGER');
  tui.press('t');
  await tui.see(...texts, 's Stop GPU');
}
const LEFT = '\x1b[D', RIGHT = '\x1b[C', UP = '\x1b[A', DOWN = '\x1b[B', ESC = '\x1b', ENTER = '\r';
const LEAVE = 'Disconnect and turn this GPU off?', STAYS = 'GPU work stays connected. The GPU keeps running.';
/** The question is closed again. The notice alone does not say that: the one before may still be on the screen. */
async function stays(tui) {
  await eventually(() => !tui.over(), 'the end of the question');
  await tui.see(STAYS);
}
const skip = findPython3() ? false : 'python3 is required for a terminal';

async function join(hub, more = {}) {
  const joined = await hub.request('/api/instances/rentals/join', { id: ID, leadAction: 'spawn', name: 'GPU work', ...more });
  assert.equal(joined.status, 200, joined.error);
  return joined.leadId;
}

test('the routes: asking stops nothing, and a stop needs deleteFiles on both addresses', async (t) => {
  const hub = await hubFor(t, rented);
  const ask = await hub.request('/api/instances/rentals/stop?id=' + ID);
  assert.deepEqual([ask.status, ask.ok, ask.text, ask.downloadCommand], [200, true, READY, COMMAND]);
  for (const ep of ['/api/instances/rentals/stop', '/api/instances/managed/stop']) {
    const refused = await hub.request(ep, { id: ID });
    assert.deepEqual([refused.status, refused.ok, refused.code], [409, false, 'CONFIRM_DELETE']);
    assert.ok(refused.error.startsWith(READY) && refused.error.includes('deleteFiles: true'), refused.error);
  }
  assert.deepEqual(hub.stopped(), []);
  const done = await hub.request('/api/instances/rentals/stop', { id: ID, deleteFiles: true });
  assert.deepEqual([done.status, done.stopping], [200, true]);
  assert.deepEqual(hub.stopped(), [ID]);
  const gone = await hub.request('/api/instances/rentals/stop?id=' + ID);
  assert.deepEqual([gone.status, gone.code], [409, 'STOP_FAILED']);
  assert.match(gone.error, /already stopped/);
  assert.equal((await hub.request('/api/instances/rentals/stop?id=..%2Fx')).status, 409);
});

test('the command line: the sentence and an error first, then --delete-files', async (t) => {
  const hub = await hubFor(t, rented);
  for (const args of [['rentals', 'stop', ID], ['managed', 'stop', ID, '--json']]) {
    const refused = await hub.im(...args);
    assert.notEqual(refused.code, 0);
    assert.ok(refused.out.includes('The first hour is charged in full: $2.29.') && refused.out.includes('--delete-files'), refused.out);
  }
  assert.deepEqual(hub.stopped(), []);
  const done = await hub.im('rentals', 'stop', ID, '--delete-files');
  assert.deepEqual([done.code, done.out.trim()], [0, `Stopping ${ID}.`]);
  assert.deepEqual(hub.stopped(), [ID]);
  assert.match((await hub.im('--help')).out, /im rentals stop <id\|unit> \[--delete-files\]/);
});

// -- the last lead leaves its GPU ------------------------------------------------------------------

const gpuOf = async (hub, id) => {
  const inst = (await hub.leads()).find((lead) => lead.id === id)?.modelInstance;
  return inst && !inst.detached ? inst.managedId || inst.target : null;
};
const detach = (hub, leadId, more) => hub.request('/api/instances/detach', { leadId, managedId: ID, ...more });
const refusedFor = (text) => ['Nothing was changed.', text, '`' + COMMAND + '` downloads the files.',
  'To disconnect it, repeat this with deleteFiles: true, or with --delete-files on the command line.'].join(' ');

test('the last lead is asked about first on every way out, and nothing changes or starts', async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, { ...ends({ endpoint_url: llm.url }), instances: [row({ gpu_id: 'L40S', endpoint_url: llm.url, turns_off_after: 5 }), row({ id: OTHER, endpoint_url: llm.url })] });
  // A stand-in for the program that starts other GPUs. The one on this computer is on.
  fs.writeFileSync(path.join(hub.home, 'starter'), `#!/usr/bin/env node
require('node:fs').appendFileSync(__dirname + '/starts.ndjson', JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ ok: true, slots: {}, desktop: { active: true, healthy: true, target: 'desktop', model: 'here', instance_slots: 4, bound_windows: [], bound_window_count: 0 } }));
`, { mode: 0o700 });
  fs.writeFileSync(path.join(hub.home, 'instance-runner.json'), JSON.stringify({ command: path.join(hub.home, 'starter'), desktopBaseUrl: 'http://127.0.0.1:9/v1' }));
  const leadId = await join(hub);
  const before = JSON.stringify((await hub.leads()).find((lead) => lead.id === leadId).modelInstance);
  for (const deleteFiles of [false, 'true', 1]) assert.equal((await detach(hub, leadId, { deleteFiles })).code, 'CONFIRM_DELETE');
  for (const [ep, body, method] of [
    ['/api/instances/detach', { leadId, managedId: ID }],
    [`/api/leads/${leadId}`, {}, 'DELETE'],
    [`/api/leads/${leadId}`, { provider: 'claude' }, 'PATCH'],
    [`/api/leads/${leadId}/end`, {}],
    [`/api/leads/${leadId}/popout-tesolo`, {}],
    ['/api/instances/rentals/join', { id: OTHER, leadId }],
    ['/api/instances/launch', { target: 'desktop', leadAction: 'bind', leadId }],
    ['/api/instances/race', { targets: ['g4'], leadAction: 'bind', leadId }],
    ['/api/instances/attach', { slot: 0, leadAction: 'bind', leadId }],
  ]) {
    const refused = await hub.request(ep, body, method);
    assert.deepEqual([refused.status, refused.code, refused.error], [409, 'CONFIRM_DELETE', refusedFor(LAST)], ep);
    assert.deepEqual(refused.lastDisconnect, { ok: true, id: ID, deletesFiles: true, text: LAST, downloadCommand: COMMAND, filesFolder: '/home/user/Downloads/instance-manager-files',
      gpu: 'L40S', model: 'managed-test', lead: { id: leadId, name: 'GPU work', tools: true, toolsMode: 'on' } }, ep);
    assert.equal(JSON.stringify((await hub.leads()).find((lead) => lead.id === leadId).modelInstance), before, ep);
  }
  const starts = fs.readFileSync(path.join(hub.home, 'starts.ndjson'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)[0]);
  assert.ok(!starts.some((verb) => ['launch', 'race', 'attach', 'preset'].includes(verb)), String(starts));
  assert.ok(hub.stopCalls().every((call) => call[1] === '--ask'));
  assert.equal((await hub.request(`/api/leads/${leadId}`, { effort: 'low' }, 'PATCH')).status, 200);      // This does not leave the GPU.
  assert.equal((await hub.request('/api/instances/rentals/join', { id: ID, leadId })).status, 200);        // Nor does the same GPU again.
  const moved = await hub.request('/api/instances/rentals/join', { id: OTHER, leadId, deleteFiles: true });
  assert.deepEqual([moved.status, await gpuOf(hub, leadId)], [200, OTHER]);
});

test('with the yes the lead leaves, whichever way', async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, ends({ endpoint_url: llm.url }));
  const leadId = await join(hub);
  assert.match((await hub.leads()).find((lead) => lead.id === leadId).messages.at(-1).text, /When its last lead or window disconnects, this GPU turns off within about 5 seconds, and everything on it is deleted\.$/);
  const done = await detach(hub, leadId, { deleteFiles: true });
  assert.deepEqual([done.status, done.detached, done.note, await gpuOf(hub, leadId)], [200, true, 'The GPU turns off within about 5 seconds.', null]);
  await hub.request('/api/instances/rentals/join', { id: ID, leadId });
  const ended = await hub.request(`/api/leads/${leadId}/end`, { deleteFiles: true });
  assert.deepEqual([ended.status, ended.summary, await gpuOf(hub, leadId)], [200, 'Ended GPU work · GPU disconnected. The GPU turns off within about 5 seconds.', null]);
  await hub.request('/api/instances/rentals/join', { id: ID, leadId });
  const switched = await hub.request(`/api/leads/${leadId}`, { provider: 'claude', deleteFiles: true }, 'PATCH');
  assert.deepEqual([switched.status, switched.lead?.provider, await gpuOf(hub, leadId)], [200, 'claude', null], switched.message);
  await hub.request('/api/instances/rentals/join', { id: ID, leadId });
  assert.equal((await hub.request(`/api/leads/${leadId}`, { deleteFiles: true }, 'DELETE')).status, 200);
  assert.ok(!(await hub.leads()).some((lead) => lead.id === leadId));
  assert.ok(hub.stopCalls().every((call) => call[1] === '--ask'), 'the GPU turns itself off when nobody uses it');
});

test('two leads: no question at the first one, but at the last one, also when both leave at once', async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, ends({ endpoint_url: llm.url }));
  const enter = [() => join(hub, { name: 'First' }), () => join(hub)];
  const leads = [await enter[0](), await enter[1]()];
  for (let round = 0; ; round += 1) {
    const both = await Promise.all(leads.map((leadId) => detach(hub, leadId)));
    const left = both.findIndex((answer) => answer.code !== 'CONFIRM_DELETE');
    if (left < 0) break;
    // On a busy computer the hub can answer one before it reads the other. Then one leaves and the other is asked.
    assert.deepEqual([both[left].status, both[1 - left].code, await gpuOf(hub, leads[1 - left])], [200, 'CONFIRM_DELETE', ID]);
    assert.ok(round < 9, 'both at once');
    leads[left] = await enter[left]();
  }
  const [first, second] = leads;
  assert.deepEqual([await gpuOf(hub, first), await gpuOf(hub, second)], [ID, ID]);
  const one = await detach(hub, first);
  assert.deepEqual([one.status, one.note], [200, 'The GPU keeps running.']);
  assert.equal((await detach(hub, second)).lastDisconnect?.text, LAST);
  assert.deepEqual([await gpuOf(hub, first), await gpuOf(hub, second)], [null, ID]);
});

test('no question when the GPU goes on, a TESolo window uses it, or it has ended', async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, rented);
  for (const [config, note] of [
    [ends({ endpoint_url: llm.url, turns_off_after: null }), 'The GPU keeps running.'],
    [ends({ endpoint_url: llm.url, solo_windows: 1 }), 'The GPU keeps running.'],
    [{ instances: [] }, 'This rental has ended.'],
  ]) {
    hub.save(ends({ endpoint_url: llm.url }));
    const leadId = await join(hub);
    hub.save(config);
    const done = await detach(hub, leadId);
    assert.deepEqual([done.status, done.note, await gpuOf(hub, leadId)], [200, note, null], done.error);
  }
  hub.save(ends({ endpoint_url: llm.url, turns_off_after: null }));
  const leadId = await join(hub);
  assert.match((await hub.leads()).find((lead) => lead.id === leadId).messages.at(-1).text, /Without a lead this GPU keeps running until you turn it off or its time is over\.$/);
  hub.save(ends({ endpoint_url: llm.url, turns_off_after: 'soon' }));
  assert.equal((await detach(hub, leadId)).status, 409, 'an unknown answer does not mean that the GPU goes on');
});

test('when Instance Manager does not answer, a person has to decide', async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, ends({ endpoint_url: llm.url }));
  const leadId = await join(hub);
  hub.save({ ...ends(), silent: true });
  const refused = await detach(hub, leadId);
  assert.equal(refused.lastDisconnect?.text, 'Instance Manager does not answer now. GPU work may be the last lead or window on this GPU, and then the GPU turns off without it. ' + WARNING);
  assert.deepEqual([refused.status, refused.lastDisconnect.downloadCommand, await gpuOf(hub, leadId)], [409, undefined, ID]);
  assert.deepEqual([(await detach(hub, leadId, { deleteFiles: true })).status, await gpuOf(hub, leadId)], [200, null]);
});

test('the command line and an older Instance Manager', async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, ends({ endpoint_url: llm.url }));
  const leadId = await join(hub);
  // Its own disconnect says --if-managed. A new Instance Manager never needs the yes there, so an agent cannot use it to get around the question.
  for (const args of [['detach', leadId], ['detach', leadId, '--if-managed', ID, '--json']]) {
    const refused = await hub.im(...args);
    assert.notEqual(refused.code, 0);
    assert.ok(refused.out.includes(refusedFor(LAST)), refused.out);
  }
  assert.equal(await gpuOf(hub, leadId), ID);
  const done = await hub.im('detach', leadId, '--delete-files');
  assert.deepEqual([done.code, done.out.trim(), await gpuOf(hub, leadId)], [0, `Disconnected ${leadId}. The GPU turns off within about 5 seconds.`, null]);
  assert.match((await hub.im('--help')).out, /im detach <leadId> \[--if-managed <id>\] \[--delete-files\] \[--json\]/);

  hub.save({ ...older, instances: [{ ...older.instances[0], endpoint_url: llm.url }] });
  await hub.request('/api/instances/rentals/join', { id: ID, leadId });
  assert.deepEqual([(await detach(hub, leadId)).lastDisconnect?.text, await gpuOf(hub, leadId)], [LAST, ID]);
  // An older one disconnects its own lead when the window has closed. Nobody is there to answer.
  const closed = await hub.im('detach', leadId, '--if-managed', ID, '--json');
  assert.deepEqual([closed.code, JSON.parse(closed.out), await gpuOf(hub, leadId)], [0, { ok: true, leadId, detached: true }, null]);
});

test('a rented GPU carries the name of its real provider', async (t) => {
  const at = local(t, rented);
  for (const [provider, gpu, label, place] of [
    ['toolsenabled', 'RTX PRO 6000', 'ToolsEnabled', 'ToolsEnabled'],
    ['local', 'RTX 5090', 'This computer', 'This computer'],
    ['nebius', 'L40S', 'Nebius', 'ToolsEnabled · Nebius'],
    ['vast', 'RTX 4090 (Vast)', 'Vast.ai', 'ToolsEnabled · Vast.ai'],
    ['newcloud', 'H100', 'newcloud', 'ToolsEnabled · newcloud'],
    [undefined, 'L40S', 'Nebius', 'ToolsEnabled · Nebius'],                // An older Instance Manager names nobody.
    [undefined, 'RTX 4090 (Vast)', 'Vast.ai', 'ToolsEnabled · Vast.ai'],
  ]) {
    at.save({ instances: [row({ provider, vendor: provider, gpu_id: gpu })] });
    const [listed] = await listManagedInstances([]);
    assert.equal(listed.vendorLabel, label);
    const lead = normalizeLeadModelInstance({ target: 'managed', managedId: ID, gpu, vendor: listed.vendor, provider: listed.provider });
    assert.equal(formatLeadInstanceBadge({ modelInstance: lead })?.text, `${place} · ${gpu}`);
    assert.equal(managedProvider(lead).label, place === 'This computer' ? place : place.replace('ToolsEnabled', 'ToolsEnabled GPU'));
  }
});

test('terminal: the agent is asked to download the files, by a person, and nothing is turned off', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, { ...rented, instances: [row({ endpoint_url: llm.url })] });
  const leadId = await join(hub);
  llm.state.hold = true;      // The agent is in the middle of a long answer.
  await hub.request(`/api/leads/${leadId}/message`, { text: 'Write a long report.' });
  await eventually(() => llm.seen.length === 1, 'the first request');
  const tui = terminal(t, hub);
  await openRentals(tui, 'RTX PRO 6000', 'GPU work');
  tui.press('s');
  const shown = await tui.see('Turn this GPU off?', READY, '› Ask the agent to download the files', 'Turn it off', 'Keep it running');
  assert.ok(shown.includes('RTX PRO 6000 · managed-test · 1 attached lead or window loses it.'), shown);
  assert.ok(!shown.includes(COMMAND), 'the command is only shown when no agent can help');
  llm.state.hold = false;
  tui.press(ENTER);
  await tui.see('Asked GPU work to download the files. The GPU keeps running.');
  // A message typed by a person reaches a busy agent at once. One from a program would wait for the end of the answer.
  await eventually(() => llm.seen.length === 2, 'the message in front of the model', 8000);
  const text = llm.seen[1].body.messages.filter((message) => message.role === 'user').map((message) => message.content).join('\n');
  for (const part of ['Please download my files from the GPU server your model runs on.', `GPU: RTX PRO 6000 · managed-test · ${ID}`,
    'everything on it except the model itself', 'in a new folder in /home/user/Downloads/instance-manager-files on this computer, the one TEHarness runs on.',
    'This command does it:\n' + COMMAND, 'tell me that it is done, which folder they are in', 'Do not turn the GPU off.']) assert.ok(text.includes(part), part + '\n' + text);
  const lead = (await hub.leads()).find((item) => item.id === leadId);
  assert.ok(lead.messages.some((message) => message.role === 'user' && message.text.includes(COMMAND)), 'the message is in the conversation');
  assert.deepEqual(hub.stopCalls(), [[ID, '--ask', '--json']]);
  assert.deepEqual(hub.stopped(), []);
});

test('terminal: cancel keeps the GPU, "Turn it off" asks nothing more', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, { ...rented, instances: [row({ endpoint_url: llm.url })] });
  await join(hub);
  const tui = terminal(t, hub);
  await openRentals(tui, 'RTX PRO 6000');
  tui.press('s');
  await tui.see('› Ask the agent to download the files');
  tui.press('y');      // The old key for yes, and other keys, do nothing here.
  tui.press('q');
  await pause(300);
  await tui.see('Turn this GPU off?', '› Ask the agent to download the files');
  tui.press(ESC);
  await tui.see('The GPU keeps running.');
  tui.press('s');
  await tui.see('Turn this GPU off?');
  tui.press(LEFT);     // Round to the last choice.
  await tui.see('› Keep it running');
  tui.press(ENTER);
  await tui.see('The GPU keeps running.', 's Stop GPU');
  assert.deepEqual(hub.stopped(), []);
  assert.ok(hub.stopCalls().every((call) => call[1] === '--ask'));
  tui.press('s');
  await tui.see('Turn this GPU off?');
  tui.press(RIGHT);
  await tui.see('› Turn it off');
  tui.press(ENTER);
  await tui.see('Releasing RTX PRO 6000.');
  assert.deepEqual(hub.stopCalls().at(-1), [ID, '--delete-files', '--json']);
  assert.deepEqual(hub.stopped(), [ID]);
  assert.equal(llm.seen.length, 0, 'no agent got a message');
});

test('terminal: no agent can help, so the download command is shown, and the mouse works', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, { ...rented, instances: [row({ endpoint_url: llm.url, tools: false })] });
  await join(hub);      // A chat-only lead cannot run a command.
  const tui = terminal(t, hub);
  await openRentals(tui, 'RTX PRO 6000');
  tui.press('s');
  const shown = await tui.see('Turn this GPU off?', READY, 'Run it on the computer TEHarness runs on: ' + COMMAND, '› Copy the download command');
  assert.ok(!shown.includes('Ask the agent to'), shown);
  tui.press(ENTER);
  await tui.see('Copied the download command. The GPU keeps running.');
  assert.deepEqual(hub.stopped(), []);
  tui.press('s');
  await tui.see('Keep it running');
  tui.click('Keep it running');
  await tui.see('The GPU keeps running.', 's Stop GPU');
  tui.press('s');
  await tui.see('Turn it off');
  tui.click('Turn it off');
  await tui.see('Releasing RTX PRO 6000.');
  assert.deepEqual(hub.stopped(), [ID]);
});

test('terminal: a GPU that is starting shows what the stop costs, and "Keep it running" comes first', { skip }, async (t) => {
  const hub = await hubFor(t, starting);
  const tui = terminal(t, hub);
  await openRentals(tui, 'RTX PRO 6000', 'starting');
  tui.press('s');
  const shown = await tui.see('Turn this GPU off?', STARTING, '› Keep it running');
  assert.ok(!/download/i.test(shown), shown);
  tui.press(ENTER);
  await tui.see('The GPU keeps running.');
  assert.deepEqual(hub.stopped(), []);
  tui.press('s');
  await tui.see('› Keep it running');
  tui.press(LEFT + ENTER);
  await tui.see('Releasing RTX PRO 6000.');
  assert.deepEqual(hub.stopCalls().at(-1), [ID, '--delete-files', '--json']);
});

test('terminal: an older Instance Manager, and a model on this computer', { skip }, async (t) => {
  const hub = await hubFor(t, older);
  const tui = terminal(t, hub);
  await openRentals(tui, 'L40S');
  tui.press('s');
  await tui.see('Turn this GPU off?', WARNING, '› Keep it running');
  tui.press(LEFT + ENTER);
  await tui.see('Releasing L40S.');
  assert.deepEqual(hub.stopped(), [ID]);
  hub.save(here);
  tui.press('g');
  await tui.see('RTX 5090', 's Stop GPU');
  tui.press('s');
  const plain = await tui.see('Stop RTX 5090 now?', 'y Yes · Esc No');
  assert.ok(!plain.includes('deleted'), plain);
  tui.press('y');
  await tui.see('Releasing RTX 5090.');
  assert.deepEqual(hub.stopCalls().at(-1), [ID, '--json']);
});

test('terminal: "Stop starting" warns too when that rental already runs', { skip }, async (t) => {
  const hub = await hubFor(t, { instances: [row({ gpu_id: 'L40S', provider: 'nebius', vendor: 'nebius', unit: UNIT })], questions: { [ID]: asked({ where: 'nebius', message: '' }) } });
  hub.addUnit();
  const tui = terminal(t, hub);
  await tui.see('GPU INSTANCE MANAGER');
  tui.press('t');
  await tui.see('x Stop starting');
  tui.press('x');
  await tui.see('Turn this GPU off?', WARNING, COMMAND);
  tui.press(ESC);
  await tui.see('The GPU keeps running.');
  assert.deepEqual(hub.serviceStops(), []);
  tui.press('x');
  await tui.see('› Copy the download command');
  tui.press(RIGHT + ENTER);
  await tui.see('Stopping the starting rental.');
  assert.deepEqual(hub.serviceStops(), [['--user', 'stop', '--no-block', UNIT]]);
});

test('terminal: a hub of an older release has no question, so the terminal asks by itself', { skip }, async (t) => {
  const hub = await hubFor(t, rented);
  const to = new URL(hub.url);
  const older = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/instances/rentals/stop')) return res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
    const next = http.request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers: { ...req.headers, host: to.host } },
      (answer) => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); });
    next.on('error', () => res.destroy());
    res.on('close', () => next.destroy());
    req.pipe(next);
  });
  await new Promise((resolve) => older.listen(0, '127.0.0.1', resolve));
  t.after(() => { older.closeAllConnections(); older.close(); });
  const tui = terminal(t, { ...hub, url: `http://127.0.0.1:${older.address().port}` });
  await openRentals(tui, 'RTX PRO 6000');
  tui.press('s');
  await tui.see('Turn this GPU off?', WARNING, '› Keep it running');
  tui.press(LEFT + ENTER);
  await tui.see('Releasing RTX PRO 6000.');
  assert.deepEqual(hub.stopCalls(), [[ID, '--delete-files', '--json']]);
});

test('terminal: when a stop does not work, the whole reason is shown', { skip }, async (t) => {
  const error = 'This computer is signed out of ToolsEnabled, so nothing was stopped. '
    + 'Press Stop at https://example.test/managed-api/ or sign in again with: instance-manager setup --connect toolsenabled';
  const hub = await hubFor(t, rented);
  const tui = terminal(t, hub);
  await openRentals(tui, 'RTX PRO 6000');
  tui.press('s');
  await tui.see('› Copy the download command');
  hub.save({ ...rented, error });
  tui.press(RIGHT + ENTER);
  await tui.see('Could not turn this GPU off', error, '› Close', 'Esc Close');
  tui.press(ENTER);
  await tui.see('ACTIVE TOOLSENABLED GPU RENTALS', 's Stop GPU');
  tui.press('s');      // Now the question cannot be read either.
  await tui.see('Could not turn this GPU off', error);
  assert.deepEqual(hub.stopCalls().at(-1), [ID, '--ask', '--json']);
  assert.deepEqual(hub.stopped(), []);
});

test('terminal: a small window keeps every choice and says that there is more to read', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, { ...rented, instances: [row({ endpoint_url: llm.url })] });
  const name = 'An agent with a very long name for checking that it fits on the screen';
  await join(hub, { name });
  await join(hub, { name: 'Second agent' });
  const tui = terminal(t, hub, 62, 18);
  await tui.see('GPU INSTANCE MANAGER');
  tui.press('t');
  await tui.see('RTX PRO 6000');
  tui.press('s');
  const shown = await tui.see('Turn this GPU off?', '› Ask An agent with a very long name', 'Turn it off', 'Keep it running', 'Enlarge this window to read it all');
  assert.ok(shown.includes('…'), shown);
});

test('terminal: the last disconnect asks first, and every answer does what it says', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, ends({ endpoint_url: llm.url }));
  const leadId = await join(hub);
  const tui = terminal(t, hub);
  await openRentals(tui, 'L40S (Nebius)', 'GPU work', 'Turns off within about 5 seconds of the last disconnect · s Stop GPU · r Rent another');
  tui.press('d');
  await tui.see(LEAVE, 'L40S · managed-test', LAST, '▸ Ask the agent to download the files', 'Disconnect and turn it off', 'Stay connected');
  assert.ok(!tui.over().includes(COMMAND), 'the command is only shown when no agent can help');
  tui.press('y');      // The key for yes in other windows does nothing here.
  await pause(300);
  await tui.see('▸ Ask the agent to download the files');
  tui.press(ESC);
  await stays(tui);
  tui.press('d');
  await tui.see('▸ Ask the agent to download the files');
  tui.press(UP);       // Round to the last choice.
  await tui.see('▸ Stay connected');
  tui.press(ENTER);
  await stays(tui);
  assert.equal(llm.seen.length, 0);
  tui.press('d');
  await tui.see('▸ Ask the agent to download the files');
  tui.press(ENTER);
  await tui.see('Asked GPU work to download the files. The GPU keeps running.');
  await eventually(() => llm.seen.length === 1, 'the message in front of the model');
  assert.ok(llm.seen[0].body.messages.at(-1).content.includes('This command does it:\n' + COMMAND));
  assert.equal(await gpuOf(hub, leadId), ID);
  await eventually(async () => (await hub.leads()).find((lead) => lead.id === leadId).status !== 'working', 'the answer');
  tui.press('d');
  await tui.see('▸ Ask the agent to download the files');
  tui.press(DOWN + ENTER);
  await tui.see('Lead disconnected. The GPU turns off within about 5 seconds. The chat stays available.');
  assert.equal(await gpuOf(hub, leadId), null);
  assert.ok(hub.stopCalls().every((call) => call[1] === '--ask'));
});

test('terminal: two leads, so the first one leaves after a plain question', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, ends({ endpoint_url: llm.url }));
  const first = await join(hub, { name: 'First' }), second = await join(hub);
  const tui = terminal(t, hub);
  await openRentals(tui, 'First', 'GPU work', 'Attached 2/4');
  tui.press('d');
  await tui.see('Disconnect First?', 'y Yes · Esc No');
  assert.equal(tui.over(), '');
  tui.press('y');
  await tui.see('Lead disconnected. The GPU keeps running. The chat stays available.', 'Attached 1/4');
  assert.deepEqual([await gpuOf(hub, first), await gpuOf(hub, second)], [null, ID]);
  tui.press('d');
  await tui.see(LEAVE, LAST);
  tui.click('Stay connected');
  await stays(tui);
  assert.equal(await gpuOf(hub, second), ID);
});

test('terminal: a lead that cannot run commands, and an older Instance Manager', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, ends({ endpoint_url: llm.url, tools: false }));
  const leadId = await join(hub);
  const tui = terminal(t, hub);
  await openRentals(tui, 'Attached 1/4');
  tui.press('d');
  await tui.see(LEAVE, LAST, 'Run it on the computer TEHarness runs on: ' + COMMAND, '▸ Copy the download command', 'Disconnect and turn it off');
  assert.ok(!tui.over().includes('Ask the agent to'), tui.over());
  tui.press(ENTER);
  await tui.see('Copied the download command. The GPU keeps running.');
  assert.equal(await gpuOf(hub, leadId), ID);
  hub.save({ ...older, instances: [{ ...older.instances[0], endpoint_url: llm.url, tools: false }] });
  tui.press('g');
  await tui.see('Turns off within about 5 seconds of the last disconnect');
  tui.press('d');
  await tui.see(LEAVE, LAST, '▸ Stay connected');
  assert.ok(!/download command|Ask the agent to/.test(tui.over()), tui.over());
  tui.press(UP + ENTER);
  await tui.see('Lead disconnected. The GPU turns off within about 5 seconds.');
  assert.equal(await gpuOf(hub, leadId), null);
});

test('terminal: another GPU, delete, another model, /end and pop-out ask the same, and the bottom line says Instance Manager', { skip }, async (t) => {
  const llm = await model(t);
  const mine = ends({ endpoint_url: llm.url });
  const hub = await hubFor(t, { ...mine, instances: [...mine.instances, row({ id: OTHER, endpoint_url: llm.url })] });
  const leadId = await join(hub);
  const tui = terminal(t, hub);
  await openRentals(tui, 'Attached 1/4');
  tui.press(RIGHT);
  await tui.see('RTX PRO 6000 (ToolsEnabled)', 'Attached 0/4');
  tui.press('b');
  await tui.see(LEAVE, LAST);
  tui.press(ESC);
  await stays(tui);
  assert.equal(tui.over(), '', 'it asks once');
  tui.press(LEFT);
  await tui.see('L40S (Nebius)', 'Attached 1/4');
  tui.press(ENTER);
  await tui.see('MAIN LEAD → GPU work', 'GPU Instance Manager · managed-test');
  assert.ok(!tui.flat().includes('TECI'), tui.flat());
  for (const keys of ['\x1bx', '/model opus' + ENTER, '/end' + ENTER, '/pop-out' + ENTER]) {
    tui.press(keys);
    await tui.see(LEAVE, LAST, '▸ Ask the agent to download the files');
    tui.press(ESC);
    await stays(tui);
    assert.equal(await gpuOf(hub, leadId), ID, keys);
  }
  tui.press('\x1bx');
  await tui.see(LEAVE);
  tui.press(DOWN + ENTER);
  await tui.see('Closed "GPU work"');
  assert.ok(!(await hub.leads()).some((lead) => lead.id === leadId));
  const bottom = () => tui.screen().find((line) => line.includes('▸ TEHarness')) || '';
  await eventually(() => bottom() && !bottom().includes('Closed'), 'the end of the notice');
  assert.match(bottom(), /▸ TEHarness ─+╮$/);
});

test('terminal: a GPU that goes on without a lead, and the names of the providers', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, { instances: [row({ endpoint_url: llm.url }), row({ id: OTHER, provider: 'local', vendor: 'local', gpu_id: 'RTX 5090' })] });
  await join(hub);
  const tui = terminal(t, hub);
  await openRentals(tui, 'RTX PRO 6000 (ToolsEnabled)', 'Keeps running without a lead · s Stop GPU · r Rent another');
  tui.press('d');
  await tui.see('Disconnect GPU work?');
  tui.press('y');
  await tui.see('Lead disconnected. The GPU keeps running. The chat stays available.');
  tui.press(RIGHT);
  await tui.see('RTX 5090 (This computer)');
  tui.press(ESC);
  await tui.see('Your GPUs');
  tui.press('v');
  const shown = await tui.see('[3] ToolsEnabled', '[4] This computer');
  assert.ok(!shown.includes('Nebius'), shown);
});

test('terminal: the question about the last lead in a small window keeps every choice', { skip }, async (t) => {
  const llm = await model(t);
  const hub = await hubFor(t, ends({ endpoint_url: llm.url }));
  await join(hub);
  const tui = terminal(t, hub, 44, 16);
  await tui.see('GPU INSTANCE MANAGER');
  tui.press('t');
  await tui.see('L40S');
  tui.press('d');
  await tui.see(LEAVE, 'When it disconnects, the GPU turns off within about 5 seconds. Everything on this GPU server is deleted when it stops. …',
    '▸ Ask the agent to download the fi…', 'Disconnect and turn it off', 'Stay connected');
});
