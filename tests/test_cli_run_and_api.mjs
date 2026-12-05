#!/usr/bin/env node
/**
 * test_cli_run_and_api.mjs — Round 26 verification tests for:
 *   (a) GET /api/leads/:id returns 200 with lead & totalMessages, and 404 with plain-English message on unknown id;
 *   (b) GET /api/board?q=...&limit=... filters cleanly after POST /api/board;
 *   (c) `teharness run "Verify one-shot CLI" --port 0 --json` exits 0 with valid JSON answer (safe preview mode);
 *   (d) `teharness doctor --json` and plain text with empty PATH honestly report 0 installed CLIs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { readHarnessState } from './fixture-state-path.mjs';
import { createTeciApiClient } from '../server/lib/api-client.mjs';
import { probeDriverHealth } from '../server/lib/engine-drivers.mjs';
import { killTree, runProcess, RUN_OUTCOME } from '../server/lib/safety-guard.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(ROOT_DIR, 'bin', 'teharness.mjs');

test('run applies its timeout to unfinished health, state, send and poll response bodies', async () => {
  // Each scenario starts a full CLI. Give it the entire test slot to reach the intended response body.
  for (const stalled of ['/health', '/api/state', '/api/leads/main/message', '/api/leads/main']) {
    let blocked = false;
    const fixture = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === stalled) {
        blocked = true;
        res.write('{');
      } else if (req.url === '/health') {
        res.end(JSON.stringify({ ok: true, service: 'teharness' }));
      } else if (req.url === '/api/state') {
        res.end(JSON.stringify({ activeLeadId: 'main', leads: [{ id: 'main' }] }));
      } else {
        res.end(JSON.stringify({ leadId: 'main', assistantMsg: { id: 'reply' } }));
      }
    });
    try {
      await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
      await assert.rejects(execFileAsync(process.execPath, [
        CLI_BIN, 'run', 'test prompt', '--url', `http://127.0.0.1:${fixture.address().port}`, '--timeout', '1', '--json',
      ], { timeout: 15000 }), error => {
        assert.equal(blocked, true, `Fixture did not reach ${stalled}`);
        assert.equal(error.code, 1);
        assert.equal(error.stderr, '');
        assert.equal(JSON.parse(error.stdout).error, 'timeout', stalled);
        return true;
      });
    } finally {
      fixture.closeAllConnections();
      await new Promise(resolve => fixture.close(resolve));
    }
  }
});

test('run writes its complete JSON error to a pipe for a large lead inventory', async () => {
  const name = 'x'.repeat(1024);
  const leads = Array.from({ length: 512 }, (_, index) => ({ id: String(index), name }));
  const fixture = http.createServer((req, res) => res.end(JSON.stringify(req.url === '/health'
    ? { ok: true, service: 'teharness' } : { leads })));
  try {
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    await assert.rejects(execFileAsync(process.execPath, [
      CLI_BIN, 'run', 'test prompt', '--url', `http://127.0.0.1:${fixture.address().port}`, '--lead', 'missing', '--json',
    ], { timeout: 15000 }), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stderr, '');
      const result = JSON.parse(error.stdout);
      assert.equal(result.error, 'lead_not_found');
      assert.ok(result.message.endsWith(`511 (${name}).`));
      return true;
    });
  } finally {
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
  }
});

function makeTempDir(prefix = 'teharness-r26-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('run follows the accepted FIFO ticket across history pages while other turns continue', async t => {
  const own = { id: 'own', role: 'assistant', text: 'my queued answer', streaming: false };
  const unrelated = { id: 'else', role: 'assistant', text: 'different answer', streaming: false };
  const user = { id: 'user', role: 'user', queueId: 'ticket', text: 'queued' };
  let historyReads = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url.pathname === '/health') return send(200, { ok: true, service: 'teharness' });
    if (url.pathname === '/api/state') return send(200, { activeLeadId: 'main', leads: [{ id: 'main', messageCount: 1 }] });
    if (url.pathname.endsWith('/message')) return send(202, { leadId: 'main', queued: true, queueId: 'ticket' });
    if (url.pathname.endsWith('/queue')) return send(200, { items: [] });
    if (url.pathname.endsWith('/messages')) {
      if (url.searchParams.has('before')) return send(200, { start: 0, messages: [unrelated, user] });
      historyReads++;
      // The ticket leaves the queue between the first history read and the queue read.
      if (historyReads === 1) return send(200, { start: 0, messages: [unrelated] });
      return send(200, { start: 2, messages: [own, { role: 'user', text: 'next' }, unrelated] });
    }
    return send(404, { error: 'not_found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { stdout } = await execFileAsync(process.execPath, [CLI_BIN, 'run', 'queued', '--url',
    `http://127.0.0.1:${server.address().port}`, '--json']);
  assert.equal(JSON.parse(stdout).text, 'my queued answer');
});

test('run returns a removed ticket as a cancellation, even with an earlier successful reply', async t => {
  const server = http.createServer((req, res) => {
    const data = req.url === '/health' ? { ok: true, service: 'teharness' }
      : req.url === '/api/state' ? { activeLeadId: 'main', leads: [{ id: 'main' }] }
      : req.url.endsWith('/message') ? { queued: true, queueId: 'removed' }
      : req.url.endsWith('/queue') ? { items: [] }
      : { start: 0, messages: [{ role: 'assistant', text: 'another answer', streaming: false }] };
    res.writeHead(data.queued ? 202 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await assert.rejects(execFileAsync(process.execPath, [CLI_BIN, 'run', 'cancelled', '--url',
    `http://127.0.0.1:${server.address().port}`, '--json']), err => {
    assert.equal(err.code, 1);
    assert.equal(JSON.parse(err.stdout).error, 'queue_cancelled');
    return true;
  });
});

test('an immediate run finishes its own reply while a different turn is working on the same lead', async t => {
  const own = { id: 'mine', role: 'assistant', streaming: false, text: 'my answer' };
  const later = { id: 'later', role: 'assistant', streaming: true };
  let sends = 0;
  let reads = 0;
  const server = http.createServer((req, res) => {
    let data;
    if (req.url === '/health') data = { ok: true, service: 'teharness' };
    else if (req.url === '/api/state') data = { activeLeadId: 'main', leads: [{ id: 'main' }] };
    else if (req.url.endsWith('/message')) {
      sends++;
      data = { leadId: 'main', assistantMsg: { id: 'mine' } };
    } else if (++reads === 1) {
      req.socket.destroy();
      return;
    } else data = { lead: { id: 'main', status: 'working', messages: [own, later] } };
    res.end(JSON.stringify(data));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { stdout } = await execFileAsync(process.execPath, [CLI_BIN, 'run', 'immediate', '--url',
    `http://127.0.0.1:${server.address().port}`, '--timeout', '2', '--json']);
  assert.equal(JSON.parse(stdout).text, 'my answer');
  assert.equal(sends, 1);
  assert.equal(reads, 2);
});

test('interrupting an unsaved standalone preview removes its private temporary workspace', {
  skip: process.platform === 'win32', timeout: 30000,
}, async t => {
  const scratch = makeTempDir('teharness-interrupted-preview-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const health = await stalledHealth(t);
  const env = { ...process.env, TMPDIR: scratch, TEHARNESS_EXEC_MODE: 'preview',
    TECI_LOCAL_URL: health.url, TECI_API_URL: 'http://127.0.0.1:0' };
  delete env.TEHARNESS_STATE_DIR;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const active = health.pendingBody('/health');
    const child = spawn(process.execPath, [CLI_BIN, 'run', 'preview interrupted', '--port', '0', '--json'],
      { env, stdio: 'ignore' });
    const closed = once(child, 'close');
    const killDeadline = setTimeout(() => child.kill('SIGKILL'), 9000);
    try {
      await Promise.race([active, closed.then(() => { throw new Error('CLI exited before startup'); })]);
      assert.equal(fs.readdirSync(scratch).filter(name => name.startsWith('teharness-run-')).length, 1);
      child.kill(signal);
      assert.deepEqual(await closed, [null, signal]);
      assert.deepEqual(fs.readdirSync(scratch), []);
    } finally {
      clearTimeout(killDeadline);
      child.kill('SIGKILL');
      await closed;
    }
  }
});

test('GET /api/leads/:id returns lead & totalMessages, and 404 with plain-English message on unknown id', async () => {
  const stateDir = makeTempDir('teharness-r26-lead-');
  const srv = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await srv.listen();

    const okRes = await fetch(`${url}/api/leads/lead-api`);
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.ok, true);
    assert.equal(okData.lead.id, 'lead-api');
    assert.equal(typeof okData.totalMessages, 'number');
    assert.ok(okData.totalMessages >= 1);
    assert.equal(okData.lead.messageCount, okData.totalMessages);

    const missRes = await fetch(`${url}/api/leads/does-not-exist`);
    assert.equal(missRes.status, 404);
    const missData = await missRes.json();
    assert.equal(missData.ok, false);
    assert.equal(missData.error, 'lead_not_found');
    assert.ok(typeof missData.message === 'string' && missData.message.includes('does-not-exist'));
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('GET /api/board supports ?q= case-insensitive filtering and ?limit= capping after POST /api/board', async () => {
  const stateDir = makeTempDir('teharness-r26-board-');
  const srv = createHarnessServer({ port: 0, stateDir, execMode: 'preview' });
  try {
    const { url } = await srv.listen();

    const notes = [
      { author: 'ReleaseLead', kind: 'rollout', text: 'Canary rollout verified cleanly' },
      { author: 'QA', kind: 'rollout', text: 'Second rollout checklist note' },
      { author: 'Ops', kind: 'note', text: 'Unrelated telemetry snapshot' },
    ];
    for (const n of notes) {
      const pRes = await fetch(`${url}/api/board`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(n),
      });
      assert.equal(pRes.status, 201);
    }

    const qRes = await fetch(`${url}/api/board?q=ROLLOUT&limit=1`);
    assert.equal(qRes.status, 200);
    const qData = await qRes.json();
    assert.equal(qData.ok, true);
    assert.equal(qData.count, 1);
    assert.equal(qData.total, 2);
    assert.equal(qData.entries.length, 1);
    assert.match(qData.entries[0].text, /rollout/i);

    const authorRes = await fetch(`${url}/api/board?q=releaselead`);
    assert.equal(authorRes.status, 200);
    const authorData = await authorRes.json();
    assert.equal(authorData.total, 1);
    assert.equal(authorData.entries[0].author, 'ReleaseLead');
    assert.equal(authorData.entries[0].kind, 'rollout');

    // Empty board note returns 400 with plain-English message
    const badRes = await fetch(`${url}/api/board`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    });
    assert.equal(badRes.status, 400);
    const badData = await badRes.json();
    assert.equal(badData.error, 'empty_note');
    assert.ok(typeof badData.message === 'string' && badData.message.length > 0);
  } finally {
    await srv.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

async function stalledHealth(t) {
  let received = 0;
  const pendingBodies = new EventEmitter();
  const health = http.createServer((req, res) => {
    received++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{', () => pendingBodies.emit(req.url));
  });
  await new Promise(resolve => health.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    health.close(resolve);
    health.closeAllConnections();
  }));
  return {
    url: `http://127.0.0.1:${health.address().port}`,
    received: () => received,
    pendingBody: (urlPath) => once(pendingBodies, urlPath, { signal: t.signal }),
    disconnect: () => health.closeAllConnections(),
  };
}

test('standalone commands sharing a state directory preserve every acknowledged prompt', async t => {
  const stateDir = makeTempDir('teharness-shared-runs-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const prompts = ['first simultaneous command', 'second simultaneous command'];
  const env = { ...process.env, TEHARNESS_STATE_DIR: stateDir, TEHARNESS_EXEC_MODE: 'preview',
    TECI_LOCAL_URL: 'http://127.0.0.1:0', TECI_API_URL: 'http://127.0.0.1:0', PATH: '' };
  await Promise.all(prompts.map(async prompt => {
    const { stdout } = await execFileAsync(process.execPath,
      [CLI_BIN, 'run', prompt, '--port', '0', '--mode', 'ask', '--json'],
      { env, timeout: 60000, windowsHide: true });
    const answer = JSON.parse(stdout);
    assert.equal(answer.ok, true);
    assert.ok(answer.text.includes(prompt));
  }));
  const saved = readHarnessState(stateDir);
  const messages = saved.leads.flatMap(lead => lead.messages.filter(m => m.role === 'user'));
  for (const prompt of prompts) assert.equal(messages.filter(m => m.text === prompt).length, 1);
});

test('an active hub owns its directory until close and a failed bind releases its own directory', async t => {
  const root = makeTempDir('teharness-hub-ownership-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const open = (dir, port = 0) => createHarnessServer({ stateDir: path.join(root, dir), port,
    host: '127.0.0.1', probeVersionsOnStart: false, localLlmUrl: 'http://127.0.0.1:0' });
  const first = open('first');
  try {
    const started = first.listen();
    await assert.rejects(first.listen(), { code: 'ERR_SERVER_ALREADY_LISTEN' });
    const { port, url } = await started;
    await assert.rejects(first.listen(), { code: 'ERR_SERVER_ALREADY_LISTEN' });
    assert.equal((await fetch(url + '/health')).status, 200);
    assert.throws(() => open('first'), { code: 'STATE_DIRECTORY_IN_USE' });
    const other = open('second', port);
    await assert.rejects(other.listen(), { code: 'EADDRINUSE' });
    const replacement = open('second');
    try { await replacement.listen(); } finally { await replacement.close(); }
  } finally { await first.close(); }
  await assert.rejects(first.listen(), { code: 'HUB_CLOSED' });
  const reopened = open('first');
  try { await reopened.listen(); } finally { await reopened.close(); }
});

test('retargeting a directory alias leaves each running hub writing to its original workspace', async t => {
  const root = makeTempDir('teharness-state-alias-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const firstDir = path.join(root, 'first'), secondDir = path.join(root, 'second');
  const alias = path.join(root, 'selected');
  fs.mkdirSync(firstDir);
  fs.mkdirSync(secondDir);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(firstDir, alias, kind);
  const open = stateDir => createHarnessServer({ port: 0, stateDir, probeVersionsOnStart: false });
  const first = open(alias), second = open(secondDir);
  try {
    const a = await first.listen(), b = await second.listen();
    fs.renameSync(alias, path.join(root, 'old-alias'));
    fs.symlinkSync(secondDir, alias, kind);
    for (const [hub, text] of [[b, 'second workspace note'], [a, 'first workspace note']]) {
      const response = await fetch(hub.url + '/api/board', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
      assert.equal(response.status, 201);
    }
  } finally { await Promise.all([first.close(), second.close()]); }
  for (const [dir, wanted, other] of [[firstDir, 'first', 'second'], [secondDir, 'second', 'first']]) {
    const saved = fs.readFileSync(path.join(dir, 'harness-state.json'), 'utf8');
    assert.ok(saved.includes(wanted + ' workspace note'));
    assert.ok(!saved.includes(other + ' workspace note'));
  }
});

test('a restored copy can write independently while its source hub is still active', async t => {
  const root = makeTempDir('teharness-copy-owner-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), copy = path.join(root, 'copy');
  const start = dir => createHarnessServer({ stateDir: dir, port: 0, probeVersionsOnStart: false,
    execMode: 'preview', localLlmUrl: 'http://127.0.0.1:0' });
  const write = (url, text) => fetch(url + '/api/board', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  const a = start(source);
  try {
    const aUrl = (await a.listen()).url;
    assert.equal((await write(aUrl, 'shared before copy')).status, 201);
    await a.store.flush();
    fs.cpSync(source, copy, { recursive: true });
    const b = start(copy);
    try {
      const bUrl = (await b.listen()).url;
      assert.equal((await write(aUrl, 'only source')).status, 201);
      assert.equal((await write(bUrl, 'only copy')).status, 201);
      assert.throws(() => start(source), { code: 'STATE_DIRECTORY_IN_USE' });
      assert.throws(() => start(copy), { code: 'STATE_DIRECTORY_IN_USE' });
    } finally { await b.close(); }
  } finally { await a.close(); }
  const notes = dir => JSON.parse(fs.readFileSync(path.join(dir, 'harness-state.json'))).board.map(entry => entry.text);
  assert.ok(notes(source).includes('shared before copy') && notes(copy).includes('shared before copy'));
  assert.ok(notes(source).includes('only source') && !notes(source).includes('only copy'));
  assert.ok(notes(copy).includes('only copy') && !notes(copy).includes('only source'));
});

test('ownership cleanup can be retried without blocking or writing into a newer owner', async t => {
  const dir = makeTempDir('teharness-retry-owner-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = () => createHarnessServer({ stateDir: dir, port: 0, probeVersionsOnStart: false,
    localLlmUrl: 'http://127.0.0.1:0', execMode: 'preview' });
  const old = start();
  await old.listen();
  const original = fs.unlinkSync;
  const denied = t.mock.method(fs, 'unlinkSync', file => {
    if (path.basename(path.dirname(file)) === '.teharness-writers') {
      throw Object.assign(new Error('transient cleanup refusal'), { code: 'EACCES' });
    }
    return original(file);
  });
  await assert.rejects(old.close(), { code: 'EACCES' });
  denied.mock.restore();
  const current = start();
  try {
    const { url } = await current.listen();
    await old.close();
    assert.throws(() => start(), { code: 'STATE_DIRECTORY_IN_USE' });
    assert.equal(old.store.saveSync({ wrongOwner: true }), false);
    await old.store.enqueueSave({ wrongOwner: true });
    await old.store.appendEvent({ type: 'old_writer' });
    assert.ok((await (await fetch(url + '/api/state')).json()).leads.length);
    assert.equal(current.store.readRecentEvents().some(e => e.type === 'old_writer'), false);
    assert.ok(JSON.parse(fs.readFileSync(current.stateFile)).leads.length);
  } finally { await current.close(); }
  assert.deepEqual(fs.readdirSync(path.join(dir, '.teharness-writers')), []);
});

test('moving a live physical state directory cannot redirect its writes', async t => {
  const root = makeTempDir('teharness-physical-move-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const initial = path.join(root, 'original'), moved = path.join(root, 'moved');
  const hub = createHarnessServer({ stateDir: initial, port: 0, probeVersionsOnStart: false,
    execMode: 'preview', localLlmUrl: 'http://127.0.0.1:0' });
  const post = (url, text) => fetch(url + '/api/board', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }) });
  try {
    const { url } = await hub.listen();
    assert.equal((await post(url, 'original receipt')).status, 201);
    if (process.platform === 'win32') {
      assert.throws(() => fs.renameSync(initial, moved), e => ['EBUSY', 'EPERM', 'EACCES'].includes(e.code));
    } else {
      fs.renameSync(initial, moved);
      fs.mkdirSync(initial);
      const replacement = Buffer.from('{"replacement":true}');
      fs.writeFileSync(path.join(initial, 'harness-state.json'), replacement);
      const response = await post(url, 'receipt after physical move');
      assert.ok([201, 503].includes(response.status));
      const original = JSON.parse(fs.readFileSync(path.join(moved, 'harness-state.json')));
      assert.ok(original.board.some(e => e.text === 'original receipt'));
      assert.equal(original.board.some(e => e.text === 'receipt after physical move'), response.status === 201);
      assert.deepEqual(fs.readFileSync(path.join(initial, 'harness-state.json')), replacement);
    }
  } finally { await hub.close(); }
  if (process.platform === 'win32') fs.renameSync(initial, moved);
  assert.ok(fs.existsSync(path.join(moved, 'harness-state.json')));
});

test('without a descriptor path each persistent store refuses a replaced physical directory', {
  skip: process.platform === 'win32' && 'Windows pins the directory against rename',
}, async t => {
  const root = makeTempDir('teharness-identity-fallback-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'workspace');
  const stat = fs.statSync;
  const noDescriptorPath = t.mock.method(fs, 'statSync', (file, ...args) =>
    typeof file === 'string' && file.startsWith('/proc/self/fd/') ? undefined : stat(file, ...args));
  const a = createHarnessServer({ stateDir: dir, port: 0, execMode: 'preview',
    localLlmUrl: 'http://127.0.0.1:0', probeVersionsOnStart: false });
  noDescriptorPath.mock.restore();
  try {
    await a.listen();
    await a.store.flush();
    fs.renameSync(dir, path.join(root, 'original'));
    fs.mkdirSync(dir);
    assert.equal(a.store.saveSync({ stale: true }), false);
    await a.store.enqueueSave({ stale: true });
    await a.store.appendEvent({ type: 'from_moved_directory' });
    assert.equal(a.teloginsStore.applyMutation({ action: 'set_teci_api', enabled: true, url: 'http://127.0.0.1:0' }).ok, false);
    assert.throws(() => a.computersStore.upsert({ name: 'Test', sshTarget: 'qa-host' }), { code: 'STATE_DIRECTORY_MOVED' });
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { await a.close(); }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('local health deadlines cover a stalled response body', { timeout: 10000 }, async t => {
  const health = await stalledHealth(t);
  const client = createTeciApiClient({ localLlmUrl: health.url });
  const result = await client.probeLocalHealth({ timeoutMs: 1500 });
  assert.equal(health.received(), 1);
  assert.equal(result.reachable, false);
});

async function within(promise, ms, failure) {
  let timer;
  try {
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(failure)), ms); });
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

test('IPv6 loopback shares one reachable hub with Doctor, one-shot and the native event stream', { timeout: 45000 }, async t => {
  const stateDir = makeTempDir('teharness-ipv6-');
  const offline = 'http://127.0.0.1:0';
  const hub = createHarnessServer({
    host: '[::1]', port: 0, stateDir, localLlmUrl: offline, apiUrl: offline,
    execMode: 'preview', probeVersionsOnStart: false,
  });
  t.after(async () => {
    await hub.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  let bound;
  try {
    bound = await hub.listen();
  } catch (err) {
    if (['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(err.code)) return t.skip('IPv6 loopback unavailable');
    throw err;
  }
  assert.equal(bound.host, '::1');
  assert.equal(bound.url, `http://[::1]:${bound.port}`);
  const env = { ...process.env, PATH: '', TEHARNESS_STATE_DIR: stateDir,
    TEHARNESS_EXEC_MODE: 'preview', TECI_LOCAL_URL: offline, TECI_API_URL: offline };
  const flags = ['--host', '::1', '--port', String(bound.port), '--json'];
  const doctor = await execFileAsync(process.execPath, [CLI_BIN, 'doctor', ...flags], { env });
  assert.equal(JSON.parse(doctor.stdout).harnessServer.reachable, true);
  const prompt = 'IPv6 loopback preview';
  const reply = await execFileAsync(process.execPath, [CLI_BIN, 'run', prompt, ...flags], { env });
  const leadId = JSON.parse(reply.stdout).leadId;
  const { lead } = await (await fetch(`${bound.url}/api/leads/${leadId}`)).json();
  assert.ok(lead.messages.some(message => message.role === 'user' && message.text === prompt));

  const subscribed = new Promise(resolve => hub.server.on('request', req => {
    if (req.url === '/api/events?patch=1') resolve();
  }));
  const tui = spawn(process.execPath, [path.join(ROOT_DIR, 'tui', 'teharness-tui.mjs'), '--url', bound.url],
    { env, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const closed = once(tui, 'close');
  try {
    await within(subscribed, 10000, 'native terminal did not subscribe to the IPv6 hub');
  } finally {
    tui.kill();
    await closed;
  }
});

test('hub shutdown cancels outstanding health reads before their own deadlines', { timeout: 60000 }, async t => {
  const health = await stalledHealth(t);
  const stateDir = makeTempDir('teharness-r26-close-');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const hub = createHarnessServer({
    stateDir, port: 0, localLlmUrl: health.url, execMode: 'preview', probeVersionsOnStart: false,
  });
  // Tag only the explicit request so unrelated periodic and startup probes
  // cannot satisfy the readiness check. The request and response use real HTTP.
  const path = '/health?shutdown-probe';
  const bodyStarted = health.pendingBody(path);
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, health.url + '/health');
    return realFetch(health.url + path, options);
  }, { times: 1 });
  const longRead = hub.apiClient.probeLocalHealth({ timeoutMs: 60000 });
  let closing;
  try {
    await within(bodyStarted, 30000, 'health fixture did not open the explicit stalled response');
    closing = hub.close();
    const result = await within(longRead, 10000, 'hub shutdown did not cancel the health read');
    assert.equal(result.reachable, false);
  } finally {
    // Even a failed cancellation regression must release its sockets and timers.
    health.disconnect();
    await (closing || hub.close());
    await longRead;
  }
});

test('Ollama health refresh uses the opted-in endpoint and discards stale or cancelled results', { timeout: 30000 }, async t => {
  const seen = [];
  let release;
  const reads = new EventEmitter();
  const local = http.createServer((req, res) => {
    seen.push([req.method, req.url]);
    if (req.url.startsWith('/wait/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":', () => reads.emit('waiting'));
      release = () => res.end('[]}');
      res.on('close', () => reads.emit('closed'));
    } else if (req.url === '/oversized/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(' '.repeat(4 * 1024 * 1024 + 1));
      res.on('close', () => reads.emit('oversized closed'));
    } else if (req.url === '/native/api/tags' || req.url === '/v1/models') {
      res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'example' }] } : { models: [{ name: 'native' }] }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { local.close(resolve); local.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + local.address().port;
  const dir = makeTempDir('teharness-byo-health-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hub = createHarnessServer({ stateDir: dir, port: 0, localLlmUrl: 'http://127.0.0.1:0', probeVersionsOnStart: false });
  const { url } = await hub.listen();
  t.after(() => hub.close());
  const post = async (route, payload) => (await fetch(url + route, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).json();
  const configure = (endpoint, enabled = true) => post('/api/telogins', { action: 'set_byo_local', url: endpoint, enabled });
  const refresh = () => post('/api/telogins', { action: 'test' });

  await configure(base + '/v1', false);
  assert.equal((await refresh()).state.byoLocal.reachable, false);
  assert.equal(seen.length, 0);
  await configure(base + '/v1');
  assert.equal((await refresh()).state.telemetry.byoLocalReachable, true);
  assert.deepEqual(seen, [['GET', '/v1/models']]);
  const doctor = await execFileAsync(process.execPath, [CLI_BIN, 'doctor', '--url', url, '--json'], {
    env: { ...process.env, PATH: '', TEHARNESS_STATE_DIR: dir, TECI_LOCAL_URL: 'http://127.0.0.1:0' }, windowsHide: true,
  });
  assert.equal(JSON.parse(doctor.stdout).drivers.ollama.healthy, true);

  const native = await post('/api/byo-local/health', { url: base + '/native' });
  assert.deepEqual(native.probe.models, ['native']);
  const down = await post('/api/byo-local/health', { url: base + '/absent/v1' });
  assert.equal(down.ok, false);
  assert.equal(down.state.byoLocal.reachable, true, 'an unsaved test must leave the configured endpoint alone');

  await configure(base + '/wait/v1');
  const waiting = once(reads, 'waiting');
  const old = post('/api/byo-local/health', {});
  await waiting;
  await configure(base + '/absent/v1');
  release();
  assert.equal((await old).state.byoLocal.reachable, false);
  const cancel = new AbortController();
  cancel.abort();
  const count = seen.length;
  assert.equal((await probeDriverHealth('ollama', { byoLocalUrl: base, signal: cancel.signal })).reachable, false);
  assert.equal(seen.length, count);

  const oversizedClosed = once(reads, 'oversized closed');
  const oversized = await probeDriverHealth('ollama', { byoLocalUrl: base + '/oversized/v1', timeoutMs: 60000 });
  assert.equal(oversized.reachable, false);
  await oversizedClosed;

  const lifetime = new AbortController();
  const driverWaiting = once(reads, 'waiting');
  const driver = probeDriverHealth('ollama', { byoLocalUrl: base + '/wait/v1', timeoutMs: 60000, signal: lifetime.signal });
  await driverWaiting;
  const driverClosed = once(reads, 'closed');
  lifetime.abort();
  assert.equal((await within(driver, 10000, 'Ollama probe ignored external cancellation')).reachable, false);
  await driverClosed;

  await configure(base + '/wait/v1');
  const active = once(reads, 'waiting');
  const unfinished = post('/api/byo-local/health', {});
  await active;
  const closed = once(reads, 'closed');
  const closing = hub.close();
  assert.equal((await unfinished).probe.reachable, false);
  await closed;
  await closing;
  assert.ok(seen.every(([method]) => method === 'GET'));
});

test('cancelling an owned version probe terminates its process and closes its pipes', { timeout: 60000 }, async () => {
  const lifetime = new AbortController();
  let started, child;
  const probe = runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    signal: lifetime.signal, timeoutMs: 60000,
    spawnImpl(command, args, options) {
      child = spawn(command, args, options);
      started = new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
      return child;
    },
  });
  try {
    await started;
  } finally {
    lifetime.abort();
  }
  const result = await probe;
  assert.equal(result.outcome, RUN_OUTCOME.INDETERMINATE);
  assert.equal(result.error?.name, 'AbortError');
  assert.equal(result.timedOut, false);
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
});

test('Windows terminates the owned process if its tree helper fails or hangs', {
  skip: process.platform !== 'win32', timeout: 60000,
}, async () => {
  for (const helperProgram of ['process.exit(1)', 'setInterval(() => {}, 1000)']) {
    const target = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
    const closed = once(target, 'close');
    let helper, deadline;
    try {
      await once(target, 'spawn');
      killTree(target, { spawnImpl(_cmd, _argv, options) {
        helper = spawn(process.execPath, ['-e', helperProgram], options);
        return helper;
      } });
      await Promise.race([closed, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('The owned process survived a failed termination helper')), 15000);
      })]);
      assert.throws(() => process.kill(target.pid, 0), { code: 'ESRCH' });
    } finally {
      clearTimeout(deadline);
      target.kill();
      helper?.kill();
      await closed;
    }
  }
});

test('standalone --json run reports a state initialization failure in its output', async t => {
  const dir = makeTempDir('teharness-unavailable-state-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'harness-state.json');
  fs.mkdirSync(file);
  await assert.rejects(execFileAsync(process.execPath, [CLI_BIN, 'run', 'test', '--port', '0', '--json'], {
    env: { ...process.env, PATH: path.dirname(process.execPath), TEHARNESS_STATE_DIR: dir,
      TEHARNESS_EXEC_MODE: 'preview', TECI_LOCAL_URL: 'http://127.0.0.1:0', TECI_API_URL: 'http://127.0.0.1:0' },
    timeout: 30000,
  }), err => {
    assert.equal(err.code, 1);
    const response = JSON.parse(err.stdout);
    assert.equal(response.ok, false);
    assert.equal(response.error, 'EISDIR');
    assert.ok(response.message);
    return true;
  });
  assert.ok(fs.statSync(file).isDirectory());
});

test('teharness run "Verify one-shot CLI" --port 0 --json exits 0 with valid JSON answer in preview mode', async t => {
  const stateDir = makeTempDir('teharness-r26-run-');
  const health = await stalledHealth(t);
  try {
    const run = execFileAsync(
      process.execPath,
      [CLI_BIN, 'run', 'Verify one-shot CLI', '--port', '0', '--mode', 'ask', '--json'],
      {
        env: {
          ...process.env,
          TEHARNESS_STATE_DIR: stateDir,
          TEHARNESS_EXEC_MODE: 'preview',
          TECI_LOCAL_URL: health.url,
        },
        timeout: 60000,
      }
    );
    // Subscribed CLI discovery and server startup can contend with other test
    // processes. Measure shutdown independently, once the complete answer exists.
    let output = '', exitDeadline;
    run.child.stdout.on('data', chunk => {
      output += chunk;
      if (exitDeadline) return;
      try { JSON.parse(output.trim()); } catch { return; }
      exitDeadline = setTimeout(() => run.child.kill(), 10000);
    });
    const { stdout } = await run.finally(() => clearTimeout(exitDeadline));
    // Preview can finish before the background health probe connects. The
    // separate shutdown test exercises an established, stalled connection.
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(typeof parsed.leadId, 'string');
    assert.equal(typeof parsed.provider, 'string');
    assert.equal(typeof parsed.model, 'string');
    assert.equal(parsed.execMode, 'preview');
    assert.match(parsed.text, /mode preview/i);
    assert.match(parsed.text, /simulation used zero model tokens/i);
    assert.ok(typeof parsed.text === 'string' && parsed.text.includes('Verify one-shot CLI'));
    assert.ok(Array.isArray(parsed.toolEvents));
    assert.equal(typeof parsed.thinkingSec, 'number');
    assert.equal(typeof parsed.elapsedSec, 'number');

    // Empty prompt fails cleanly with exit code 1
    let emptyFailed = false;
    try {
      await execFileAsync(process.execPath, [CLI_BIN, 'run', '--port', '0', '--json'], {
        env: { ...process.env, TEHARNESS_STATE_DIR: stateDir },
        timeout: 8000,
      });
    } catch (err) {
      emptyFailed = true;
      assert.equal(err.code, 1);
      const errJson = JSON.parse(String(err.stdout || '{}').trim());
      assert.equal(errJson.ok, false);
      assert.equal(errJson.error, 'empty_prompt');
    }
    assert.equal(emptyFailed, true, 'empty teharness run prompt must exit 1');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('teharness doctor with empty PATH honestly reports 0 installed CLIs in both JSON and human output', async () => {
  const stateDir = makeTempDir('teharness-r26-doc-');
  const cleanEnv = {
    HOME: process.env.HOME || os.homedir(),
    PATH: '',
    TEHARNESS_STATE_DIR: stateDir,
    TEHARNESS_PORT: '1',
  };
  try {
    const { stdout: jsonOut } = await execFileAsync(
      process.execPath,
      [CLI_BIN, 'doctor', '--json'],
      { env: cleanEnv, timeout: 15000 }
    );
    const report = JSON.parse(jsonOut.trim());
    assert.equal(report.ok, true);
    assert.equal(report.cliSummary.installed, 0);
    assert.equal(report.cliSummary.total, 5);
    assert.deepEqual(report.cliSummary.installedProviders, []);
    assert.equal(report.telogins.installedClis, 0);
    for (const info of Object.values(report.clis)) {
      assert.equal(info.installed, false);
    }

    const { stdout: textOut } = await execFileAsync(
      process.execPath,
      [CLI_BIN, 'doctor'],
      { env: cleanEnv, timeout: 15000 }
    );
    assert.match(textOut, /Local CLIs on PATH:\s+0\/5 detected/);
    assert.match(textOut, /Install claude, codex, agy, grok, or gemini — or add any API key in TELogins/);
    assert.equal(textOut.includes('4/4 local CLIs enabled'), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('teharness --help exits 0 and documents all subcommands and parser flags', async () => {
  const { stdout: help } = await execFileAsync(process.execPath, [CLI_BIN, '--help'], {
    encoding: 'utf8',
    timeout: 10_000,
  });

  for (const sub of ['serve', 'app', 'tui', 'run', 'doctor']) {
    assert.match(help, new RegExp(`teharness ${sub}\\b`), `missing subcommand ${sub} in --help`);
  }

  const requiredFlags = [
    '--port', '--host', '--live', '--teci-api', '--tui', '--open', '--url',
    '--lead', '--provider', '--model', '--mode', '--effort', '--timeout',
    '--llm-url', '--api-url', '--view', '--modal', '--snapshot-ansi',
    '--wake', '--diagnose', '--escalate', '--clear-cooldowns', '--reason',
    '--json', '--version', '--help',
  ];
  for (const flag of requiredFlags) {
    assert.match(help, new RegExp(`^\\s+${flag}\\b`, 'm'), `missing documented flag ${flag} in --help`);
  }
});

test('runProcess reports a child that exits without reading its input instead of crashing the hub on EPIPE', async (t) => {
  // 1 MiB of input overflows the pipe buffer, so the write is still pending when the child closes stdin.
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err?.code || String(err));
  process.prependListener('uncaughtException', onUncaught);
  t.after(() => process.removeListener('uncaughtException', onUncaught));
  const result = await runProcess('/bin/sh', ['-c', 'exec 0<&-; sleep 0.2; exit 3'], {
    input: 'x'.repeat(1 << 20),
    timeoutMs: 10_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(uncaught, [], 'the input write error does not escape as an uncaught exception');
  assert.equal(result.exitCode, 3);
  assert.equal(result.outcome, RUN_OUTCOME.FAILURE);
});
