import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createCliDriver, createNdjsonLineSplitter } from '../server/lib/engine-drivers.mjs';

function makeFakeCodexProc(onRequest) {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.pid = 424242;
  proc.exitCode = null;
  proc.killed = false;
  proc.kill = () => { proc.killed = true; proc.exitCode = 0; };

  const requests = [];
  const say = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
  const sayRaw = (str) => proc.stdout.write(str);

  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      requests.push(msg);
      if (msg.method === 'initialize') {
        say({ id: msg.id, result: { userAgent: 'fake-codex/0.179.0' } });
      } else if (msg.method && msg.id !== undefined) {
        onRequest(msg, { say, sayRaw, proc, requests });
      }
    }
  });

  return { proc, requests, say, sayRaw };
}

test('createNdjsonLineSplitter passes bounded head prefix to onOverflow for single and multi-chunk lines', () => {
  const seen = [];
  const overflows = [];
  const splitter = createNdjsonLineSplitter({
    maxLineBytes: 400,
    onMessage: (msg) => seen.push(msg),
    onOverflow: (limit, head) => overflows.push({ limit, head }),
  });

  // Single-chunk line overflow
  const single = `{"id":2,"result":{"blob":"${'x'.repeat(500)}"}}\n`;
  splitter.push(Buffer.from(single, 'utf8'));

  // Multi-chunk line overflow
  splitter.push(Buffer.from('{"id":3,"result":{"blob":"', 'utf8'));
  splitter.push(Buffer.from('y'.repeat(250), 'utf8'));
  splitter.push(Buffer.from('z'.repeat(250), 'utf8'));
  splitter.push(Buffer.from('"}}\n', 'utf8'));

  // Normal line after overflow still parses cleanly
  splitter.push(Buffer.from('{"id":4,"result":{"ok":true}}\n', 'utf8'));

  assert.equal(overflows.length, 2);
  assert.equal(overflows[0].limit, 400);
  assert.equal(overflows[0].head.length, 256);
  assert.match(overflows[0].head, /^\{"id":2,"result":/);
  assert.equal(overflows[1].limit, 400);
  assert.equal(overflows[1].head.length, 256);
  assert.match(overflows[1].head, /^\{"id":3,"result":/);
  assert.deepEqual(seen, [{ id: 4, result: { ok: true } }]);
});

test('Codex thread/resume and thread/fork send excludeTurns: true while thread/start omits it', async () => {
  const fake = makeFakeCodexProc((msg, { say }) => {
    if (msg.method === 'thread/start') say({ id: msg.id, result: { thread: { id: 'thr-started' } } });
    if (msg.method === 'thread/resume') say({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    if (msg.method === 'thread/fork') say({ id: msg.id, result: { thread: { id: 'thr-forked' } } });
  });

  const driver = createCliDriver('codex', {
    cwd: '/tmp',
    spawnImpl: () => fake.proc,
    handshakeTimeoutMs: 5000,
  });

  const started = await driver.startThread();
  assert.equal(started.threadId, 'thr-started');
  const startReq = fake.requests.find((m) => m.method === 'thread/start');
  assert.equal('excludeTurns' in startReq.params, false);

  const resumed = await driver.resumeThread('thr-existing');
  assert.equal(resumed.threadId, 'thr-existing');
  const resumeReq = fake.requests.find((m) => m.method === 'thread/resume');
  assert.equal(resumeReq.params.excludeTurns, true);

  const forked = await driver.forkThread('thr-existing');
  assert.equal(forked.threadId, 'thr-forked');
  const forkReq = fake.requests.find((m) => m.method === 'thread/fork');
  assert.equal(forkReq.params.excludeTurns, true);

  await driver.close();
});

test('Codex thread/resume retries once without excludeTurns on legacy servers rejecting unknown field', async () => {
  const fake = makeFakeCodexProc((msg, { say }) => {
    if (msg.method === 'thread/resume') {
      if (msg.params.excludeTurns === true) {
        say({ id: msg.id, error: { code: -32602, message: 'unknown field `excludeTurns`' } });
      } else {
        say({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
      }
    }
  });

  const driver = createCliDriver('codex', {
    cwd: '/tmp',
    threadId: 'thr-legacy',
    spawnImpl: () => fake.proc,
    handshakeTimeoutMs: 5000,
  });

  const res = await driver.startThread();
  assert.equal(res.threadId, 'thr-legacy');
  const resumeReqs = fake.requests.filter((m) => m.method === 'thread/resume');
  assert.equal(resumeReqs.length, 2);
  assert.equal(resumeReqs[0].params.excludeTurns, true);
  assert.equal('excludeTurns' in resumeReqs[1].params, false);

  await driver.close();
});

test('Codex thread/resume does not retry on unrelated RPC rejections', async () => {
  const fake = makeFakeCodexProc((msg, { say }) => {
    if (msg.method === 'thread/resume') {
      say({ id: msg.id, error: { code: -32602, message: 'no rollout found for thread id' } });
    }
  });

  const driver = createCliDriver('codex', {
    cwd: '/tmp',
    threadId: 'thr-missing',
    spawnImpl: () => fake.proc,
    handshakeTimeoutMs: 5000,
  });

  await assert.rejects(
    () => driver.startThread(),
    (err) => err.code === 'CODEX_THREAD_RESUME_REJECTED' && /no rollout found/i.test(err.message),
  );
  assert.equal(fake.requests.filter((m) => m.method === 'thread/resume').length, 1);

  await driver.close();
});

test('oversized Codex thread/resume response fails fast with CODEX_THREAD_RESUME_REJECTED instead of timing out', async () => {
  const fake = makeFakeCodexProc((msg, { sayRaw }) => {
    if (msg.method === 'thread/resume') {
      const huge = `{"id":${msg.id},"result":{"thread":{"id":"${msg.params.threadId}","turns":["${'A'.repeat(4000)}"]}}}\n`;
      // Stream in small chunks to verify multi-chunk overflow detection.
      for (let i = 0; i < huge.length; i += 250) {
        sayRaw(huge.slice(i, i + 250));
      }
    }
  });

  const driver = createCliDriver('codex', {
    cwd: '/tmp',
    threadId: 'thr-oversized',
    spawnImpl: () => fake.proc,
    maxLineBytes: 1024,
    handshakeTimeoutMs: 30_000,
  });

  const t0 = Date.now();
  await assert.rejects(
    () => driver.startThread(),
    (err) => err.code === 'CODEX_THREAD_RESUME_REJECTED' && /line limit/i.test(err.message),
  );
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 2000, `expected fast rejection, took ${elapsedMs}ms`);

  await driver.close();
});

test('oversized notification line while thread/resume is pending does not spuriously fail the pending request', async () => {
  const fake = makeFakeCodexProc((msg, { say, sayRaw }) => {
    if (msg.method === 'thread/resume') {
      sayRaw(`{"method":"item/completed","params":{"blob":"${'B'.repeat(4000)}"}}\n`);
      say({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    }
  });

  const driver = createCliDriver('codex', {
    cwd: '/tmp',
    threadId: 'thr-notif-overflow',
    spawnImpl: () => fake.proc,
    maxLineBytes: 1024,
    handshakeTimeoutMs: 5000,
  });

  const res = await driver.startThread();
  assert.equal(res.threadId, 'thr-notif-overflow');

  await driver.close();
});
