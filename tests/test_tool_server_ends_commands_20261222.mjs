#!/usr/bin/env node
/**
 * The tool server that Codex, Claude Code, Grok and Antigravity use for commands. A command runs in a process group of
 * its own, so when the program was stopped (Ctrl+C, /pause) the server ended and the command went on by itself.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/lib/tesolo-mcp-server.mjs', import.meta.url));
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform === 'linux') {
    try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
  }
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const stat = String(ps.stdout || '').trim();
  return ps.status === 0 && Boolean(stat) && !stat.startsWith('Z');
};
async function until(probe, label, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  return assert.fail(`Timed out waiting for ${label}`);
}
const call = (command) => `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_command', arguments: { command } } })}\n`;
const read = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } };

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-tool-server-'));
  t.after(() => {
    for (const name of ['shell', 'child']) if (Number(read(path.join(dir, name)))) try { process.kill(Number(read(path.join(dir, name))), 'SIGKILL'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
const LONG = 'sleep 300 & echo $! > child; echo $$ > shell; wait; echo late > late';
const running = (dir) => until(() => read(path.join(dir, 'shell')) && ['shell', 'child'].map((name) => Number(read(path.join(dir, name)))), 'the command to run');

for (const signal of ['SIGTERM', 'SIGINT', 'SIGKILL']) {
  test(`${signal} ends the command that is running, with everything it started`, { skip: process.platform === 'win32' }, async (t) => {
    const dir = folder(t);
    const server = spawn(process.execPath, [SERVER, '--cwd', dir], { stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => { try { server.kill('SIGKILL'); } catch {} });
    server.stdin.write(call(LONG));
    const pids = await running(dir);
    assert.deepEqual(pids.map(alive), [true, true]);
    server.kill(signal);
    await until(() => !pids.some(alive), 'the command to end');
    await until(() => server.exitCode !== null || server.signalCode, 'the server to end');
    assert.equal(fs.existsSync(path.join(dir, 'late')), false);
  });
}

test('it also ends when the program that started the server was killed', { skip: process.platform === 'win32' }, async (t) => {
  const dir = folder(t);
  const program = spawn(process.execPath, ['-e', `
    const server = require('node:child_process').spawn(process.execPath, ${JSON.stringify([SERVER, '--cwd', dir])}, { stdio: ['pipe', 'pipe', 'inherit'], detached: true });
    require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, 'server'))}, String(server.pid));
    server.stdin.write(${JSON.stringify(call(LONG))});
    setInterval(() => {}, 1000);`], { stdio: 'inherit' });
  t.after(() => {
    try { program.kill('SIGKILL'); } catch {}
    const srvPid = Number(read(path.join(dir, 'server')));
    if (srvPid > 0) try { process.kill(srvPid, 'SIGKILL'); } catch {}
  });
  const pids = await running(dir);
  program.kill('SIGKILL');
  await until(() => !pids.some(alive), 'the command to end');
  await until(() => !alive(Number(read(path.join(dir, 'server')))), 'the server to end');
});

test('a command still finishes when only the input was closed', async (t) => {
  const dir = folder(t);
  const server = spawn(process.execPath, [SERVER, '--cwd', dir], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { try { server.kill('SIGKILL'); } catch {} });
  let out = '';
  server.stdout.on('data', (chunk) => { out += chunk; });
  server.stdin.end(call('sleep 1; echo finished-42'));
  await until(() => server.exitCode !== null, 'the server to end');
  assert.match(out, /finished-42/);
});

test('of several commands only those that still run are ended', { skip: process.platform === 'win32' }, async (t) => {
  const dir = folder(t);
  const server = spawn(process.execPath, [SERVER, '--cwd', dir], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { try { server.kill('SIGKILL'); } catch {} });
  let out = '';
  server.stdout.on('data', (chunk) => { out += chunk; });
  // A program that a finished command left running on purpose goes on, as before.
  server.stdin.write(call('sleep 300 > /dev/null 2>&1 & echo $! > left; echo started-7'));
  await until(() => out.includes('started-7'), 'the first command to finish');
  const left = Number(read(path.join(dir, 'left')));
  t.after(() => { try { process.kill(left, 'SIGKILL'); } catch {} });
  server.stdin.write(call(LONG).replace('"id":1', '"id":2'));
  const pids = await running(dir);
  server.kill('SIGKILL');
  await until(() => !pids.some(alive), 'the running command to end');
  assert.equal(alive(left), true);
});
