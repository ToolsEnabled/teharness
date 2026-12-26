import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_ENTRY = path.resolve(HERE, '..', 'bin', 'teharness.mjs');

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function until(probe, { timeoutMs = 15000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await probe();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

test('Issue 27a: hub shutdown with active running turn, open keep-alive HTTP client, and restartEvents flushes immediately without 1500ms coalesce sleep', async (t) => {
  const stateDir = makeTempDir('th-issue27-fast-');
  const workDir = makeTempDir('th-issue27-work-');
  let started = false;

  const hub = createHarnessServer({
    stateDir,
    port: 0,
    execMode: 'live-cli',
    enableFleetHub: false,
    probeVersionsOnStart: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: (bin) => ({ installed: bin === 'claude' }),
    spawnImpl: () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = () => {
        proc.exitCode = 0;
        queueMicrotask(() => proc.emit('close', 0, null));
        return true;
      };
      proc.stdin.on('data', () => {
        started = true;
        proc.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-27' }) + '\n');
        proc.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } }) + '\n');
      });
      return proc;
    },
  });
  t.after(async () => {
    try { await hub.close(); } catch {}
  });
  const { url } = await hub.listen();
  const parsed = new URL(url);

  const createRes = await fetch(`${url}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'ActiveShutdownLead', provider: 'claude', mode: 'READ', workspace: workDir }),
  });
  assert.equal(createRes.status, 201);
  const { lead } = await createRes.json();

  const msgRes = await fetch(`${url}/api/leads/${lead.id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Hold active turn across shutdown', mode: 'READ' }),
  });
  assert.equal(msgRes.status, 200);
  await until(() => started, { label: 'in-flight CLI turn started' });

  // Open an idle HTTP keep-alive socket so finishClose exercises shutdownHttpGraceMs AND publishRestartEvents().
  const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
  t.after(() => agent.destroy());
  await new Promise((resolve, reject) => {
    const req = http.request({ hostname: parsed.hostname, port: parsed.port, path: '/health', agent }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end();
  });

  const t0 = Date.now();
  await hub.close();
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 1800, `expected immediate restart-event flush without 1500ms coalesce wait, took ${elapsedMs}ms`);

  const events = fs.readFileSync(path.join(stateDir, 'events.jsonl'), 'utf8')
    .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(events.some((e) => e.type === 'turn_lost_on_restart' && e.leadId === lead.id));
  const leftoverTmp = fs.readdirSync(stateDir).filter((name) => name.includes('.tmp.'));
  assert.deepEqual(leftoverTmp, [], 'no orphaned state temp files left behind');
});

test('Issue 27b: `teharness serve` exits with status 0 on SIGTERM even when stdout/stderr pipes close mid-shutdown', async (t) => {
  const stateDir = makeTempDir('th-issue27-cli-');
  const child = spawn(process.execPath, [BIN_ENTRY, 'serve', '--host', '127.0.0.1', '--port', '0', '--llm-url', 'http://127.0.0.1:1'], {
    env: {
      ...process.env,
      TEHARNESS_STATE_DIR: stateDir,
      TEHARNESS_FLEET_HUB: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  });

  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
  await until(() => /http:\/\/127\.0\.0\.1:\d+/i.test(out), { timeoutMs: 20000, label: 'teharness serve listening banner' });

  // Destroy parent stdout/stderr pipes right before SIGTERM to simulate journal/pipe close during service teardown.
  child.stdout.destroy();
  child.stderr.destroy();
  child.kill('SIGTERM');

  const [code, signal] = await once(child, 'exit');
  assert.equal(signal, null);
  assert.equal(code, 0, `expected clean status 0 exit on SIGTERM, got code=${code}`);
});
