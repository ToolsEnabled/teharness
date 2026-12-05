import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { createCliDriver } from '../server/lib/engine-drivers.mjs';
import { healthyResources } from './fixture-resources.mjs';

const cli = process.env.TEHARNESS_TEST_CLI;
const exec = promisify(execFile);
const windows = process.platform === 'win32';
const marker = 'native qualification worker output';
const leadPrompt = 'Dispatch the native qualification worker';
const workerPrompt = 'Produce the native qualification marker';

const providerSource = String.raw`
const { execFileSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const readline = require('node:readline');
const { cli, trace, leadPrompt, workerPrompt, marker, workerFolder } = require('./fixture.json');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');

if (process.argv.includes('--version')) {
  console.log('2.1.0 (Claude Code fixture)');
  process.exit(0);
}

const input = readline.createInterface({ input: process.stdin });
input.once('line', line => {
  const text = JSON.parse(line).message.content[0].text;
  const followup = text.includes('<worker-result>');
  const worker = !followup && text.includes(workerPrompt);
  const delegated = Boolean(process.env.TEHARNESS_RUN_TOKEN);
  send({ type: 'system', subtype: 'init', session_id: 'fixture-' + process.pid });
  try {
    let result = 'Fixture follow-up received';
    let workerId;
    if (worker) {
      if (delegated || process.cwd() !== workerFolder) throw Error('Worker launch context was incorrect');
      result = marker;
    } else if (!followup && text.includes(leadPrompt)) {
      if (!delegated) throw Error('Lead lacks its worker capability');
      const call = (...args) => execFileSync(process.execPath, [cli, 'worker', ...args], { encoding: 'utf8', timeout: 20000 })
        .trim().split('\n').map(JSON.parse);
      const [accepted, done] = call('start', '--task', workerPrompt, '--provider', 'claude',
        '--model', 'claude-sonnet-5-5', '--effort', 'medium', '--folder', './worker folder', '--wait');
      workerId = accepted.worker.id;
      const [status] = call('status', workerId);
      const [readback] = call('result', workerId);
      if (status.worker.id !== workerId || status.worker.status !== 'done' || done.worker.id !== workerId
          || done.worker.output !== marker || readback.worker.output !== marker) throw Error('Worker receipt mismatch');
      result = 'Fixture lead verified ' + marker;
    }
    appendFileSync(trace, JSON.stringify({ worker, workerId, followup, pid: process.platform === 'win32' ? process.ppid : process.pid, os: process.platform,
      arch: process.arch, delegated }) + '\n');
    send({ type: 'result', result, usage: { input_tokens: 2, output_tokens: 3 } });
  } catch (error) {
    send({ type: 'result', is_error: true, result: error.message });
  } finally {
    input.close();
    process.stdin.destroy();
  }
});
`;

async function providerFixture(t, close) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'teharness-native-worker-')));
  const workerFolder = path.join(dir, 'worker folder');
  const account = path.join(dir, 'account');
  const fixtureBin = path.join(dir, 'bin');
  const trace = path.join(dir, 'processes.jsonl');
  const baselinePath = process.env.PATH;
  t.after(async () => {
    try {
      await close?.();
    } finally {
      process.env.PATH = baselinePath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  await Promise.all([workerFolder, account, fixtureBin].map(folder => fs.mkdir(folder)));
  await fs.writeFile(path.join(fixtureBin, 'fixture.json'), JSON.stringify({
    cli, trace, leadPrompt, workerPrompt, marker, workerFolder,
  }));
  if (windows) {
    // Windows requires a native executable for direct, shell-free provider launches.
    await fs.writeFile(path.join(fixtureBin, 'provider.cjs'), providerSource);
    await fs.writeFile(path.join(fixtureBin, 'provider.go'), `package main
import ("os"; "os/exec"; "path/filepath")
func main() {
  exe, err := os.Executable()
  if err != nil { panic(err) }
  cmd := exec.Command("node", append([]string{filepath.Join(filepath.Dir(exe), "provider.cjs")}, os.Args[1:]...)...)
  cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
  if err := cmd.Run(); err != nil { os.Exit(1) }
}
`);
    await exec('go', ['build', '-o', 'claude.exe', 'provider.go'], { cwd: fixtureBin });
  } else {
    await fs.writeFile(path.join(fixtureBin, 'claude'), '#!/usr/bin/env node\n' + providerSource, { mode: 0o700 });
  }
  process.env.PATH = [fixtureBin, path.dirname(process.execPath), ...(windows ? [path.join(process.env.SystemRoot, 'System32')] : ['/usr/bin', '/bin'])].join(path.delimiter);
  return { dir, workerFolder, account, trace };
}

test('installed provider driver launches and completes a native worker process', { skip: !cli, timeout: windows ? 120_000 : 15_000 }, async t => {
  const { workerFolder, account, trace } = await providerFixture(t);
  let child;
  const driver = createCliDriver('claude', {
    cwd: workerFolder, configDir: account, mode: 'ACT', model: 'claude-sonnet-5-5', effort: 'medium',
    onSpawn(proc) { child = proc; },
  });
  try {
    const completion = new Promise(resolve => driver.onEvent(event => {
      if (event.type === 'turn_completed') resolve(event);
    }));
    await driver.startThread();
    await driver.sendTurn(workerPrompt);
    const event = await Promise.race([completion, delay(8000, null, { ref: false })]);
    assert.ok(event, 'The provider fixture did not complete');
    assert.equal(event.status, 'completed');
    assert.equal(event.text, marker);
    const launch = JSON.parse(await fs.readFile(trace, 'utf8'));
    assert.deepEqual(launch, {
      worker: true, followup: false, pid: child.pid, os: process.platform, arch: process.arch, delegated: false,
    });
    assert.notEqual(child.pid, process.pid);
    t.diagnostic(`${process.platform}/${process.arch} Node ${process.version}: native child returned "${marker}"`);
  } finally {
    assert.equal((await driver.close({ waitForExit: true })).ok, true, 'provider exited before workspace cleanup');
  }
});

test('installed worker CLI launches a native provider fixture and returns the checked result', {
  skip: !cli, timeout: windows ? 150_000 : 45_000,
}, async t => {
  let hub;
  const { dir, account, trace } = await providerFixture(t, () => hub?.close());
  const stateDir = path.join(dir, 'state');
  const startHub = async () => {
    hub = createHarnessServer({ host: '127.0.0.1', port: 0, stateDir, execMode: 'live-cli',
      readResources: healthyResources, enableFleetHub: false, attachConnectors: false });
    return (await hub.listen()).url;
  };
  let url = await startHub();
  const request = async (route, body) => {
    const response = await fetch(url + route, {
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
    const data = await response.json();
    assert.ok(response.ok, `${route} returned ${response.status}: ${JSON.stringify(data)}`);
    return data;
  };
  await request('/api/telogins', { action: 'update', id: 'acc-claude-local', enabled: true, profileDir: account });
  const { lead } = await request('/api/leads', { name: 'Native worker fixture', provider: 'claude',
    accountId: 'acc-claude-local', workspace: dir, parallelism: 'max', mode: 'ACT' });
  const result = await exec(process.execPath, [cli, 'run', leadPrompt, '--url', url, '--lead', lead.id, '--mode', 'work', '--json'], {
    cwd: dir, timeout: 30_000,
  });
  assert.equal(JSON.parse(result.stdout).text, 'Fixture lead verified ' + marker);
  const leadRoute = `/api/leads/${lead.id}`;
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await request(leadRoute)).lead.status === 'ready') break;
    await delay(50);
  }
  const launches = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
  const workers = launches.filter(row => row.worker);
  const leads = launches.filter(row => row.workerId);
  assert.equal(workers.length, 1);
  assert.equal(leads.length, 1);
  assert.notEqual(workers[0].pid, leads[0].pid);
  assert.equal(workers[0].os, process.platform);
  assert.equal(workers[0].arch, process.arch);
  assert.equal(workers[0].delegated, false);
  assert.equal(leads[0].delegated, true);
  assert.equal(launches.filter(row => row.followup).length, 1);

  await hub.close();
  url = await startHub();
  const { worker } = await request(`${leadRoute}/workers/${leads[0].workerId}/result`);
  assert.equal(worker.status, 'done');
  assert.equal(worker.output, marker);
  t.diagnostic(`${process.platform}/${process.arch} Node ${process.version}: one native worker fixture, installed start/status/result and restart readback passed`);
});
