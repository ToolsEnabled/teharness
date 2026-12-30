import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import { RUN_TOKEN_HEADER } from '../server/lib/worker-delegation.mjs';
import { createHarnessServer } from '../server/teharness-server.mjs';


async function until(check) {
  const deadline = Date.now() + 7500;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(20);
  }
  assert.fail('Expected fixture event before timeout');
}

async function fixture(t) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-delegation-')));
  const stateDir = path.join(folder, 'state');
  const accountHome = path.join(folder, 'fixture-account');
  fs.mkdirSync(accountHome);
  const attempts = [];
  let hub;
  let url;
  t.after(async () => {
    await hub?.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const spawnImpl = (program, args, { env, cwd }) => {
    assert.equal(path.basename(program).replace(/\.exe$/i, ''), 'claude');
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => {
      attempt.stopRequested = true;
      if (attempt.deferExit || proc.exitCode !== null) return;
      proc.exitCode = 0;
      queueMicrotask(() => {
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
    };
    const id = `fixture-thread-${attempts.length + 1}`;
    const emit = (payload) => proc.stdout.write(JSON.stringify(payload) + '\n');
    const attempt = {
      env, args, cwd, proc,
      delta(text) {
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
      },
      finish(output = 'Fixture acknowledgment', failed = false) {
        emit({ type: 'result', is_error: failed, result: output, usage: { input_tokens: 2, output_tokens: 3 } });
      },
    };
    attempts.push(attempt);
    const consume = (data) => {
      attempt.prompt = JSON.parse(String(data)).message.content[0].text;
      emit({ type: 'system', subtype: 'init', session_id: id });
    };
    proc.stdin.on('data', consume);
    return proc;
  };

  const start = async () => {
    hub = createHarnessServer({
      host: '127.0.0.1', port: 0, stateDir, execMode: 'live-cli',
      localLlmUrl: 'http://127.0.0.1:1',
      readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, cores: 8, load1m: 1 }),
      subscriptionResumeIntervalMs: 40,
      detectCliOnPath: (bin) => ({ bin, installed: bin === 'claude' }),
      spawnImpl,
    });
    ({ url } = await hub.listen());
  };
  const close = async () => {
    await hub.close();
    hub = null;
  };
  const request = async (pathname, body, headers = {}, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(url + pathname, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const addLead = async (extra = {}) => {
    const response = await request('/api/leads', {
      name: 'Fixture lead', provider: 'claude', workspace: folder, parallelism: 'max', mode: 'ACT', ...extra,
    });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.lead.id;
  };
  const chat = async (id, prompt, extra = {}) => {
    const sent = await request(`/api/leads/${id}/message`, { text: prompt, ...extra });
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    return sent.data.assistantMsg.id;
  };
  const command = (id, suffix = '', body, token, headers = {}) =>
    request(`/api/leads/${id}/worker-command${suffix}`, body, { ...(token ? { [RUN_TOKEN_HEADER]: token } : {}), ...headers });
  const getLead = async (id) => (await request('/api/state')).data.leads.find((lead) => lead.id === id);
  const attemptFor = (text) => until(() => attempts.find((attempt) => attempt.prompt?.includes(text)));
  await start();
  const account = await request('/api/telogins', {
    action: 'update', id: 'acc-claude-local', enabled: true, profileDir: accountHome,
  });
  assert.equal(account.status, 200, JSON.stringify(account.data));
  return { start, close, request, addLead, chat, getLead, command, attemptFor, attempts, stateDir, folder, accountHome,
    get url() { return url; } };
}

export { fixture, until };
