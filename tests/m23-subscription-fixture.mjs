import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarnessServer } from '../server/teharness-server.mjs';

const CLI_VENDORS = ['codex', 'claude', 'grok', 'antigravity'];

const fixtures = new Map();

function fixtureFolder(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-subscription-'));
  fixtures.set(folder, []);
  t.after(async () => {
    try {
      for (const close of fixtures.get(folder).reverse()) await close();
    } finally {
      fixtures.delete(folder);
      fs.rmSync(folder, { force: true, recursive: true });
    }
  });
  return folder;
}

async function eventually(read, predicate, timeoutMs = 8000) {
  const deadline = performance.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(30);
  } while (performance.now() < deadline);
  assert.fail('The expected state was not published before the timeout: ' + JSON.stringify({ messages: value?.messages, workers: value?.workers, parked: value?.parkedTurns }).slice(-6000));
}

function fakeNativeCli({ attempts, response, models = [], holdThread = () => false }) {
  return (bin, args, { env }) => {
    const provider = path.basename(bin).replace(/\.(exe|cmd)$/i, '');
    assert.ok(['codex', 'claude'].includes(provider), `unexpected CLI: ${bin}`);
    const profile = provider === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.kill = () => {
      if (proc.exitCode !== null) return;
      proc.exitCode = 0;
      queueMicrotask(() => {
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
    };
    const attempt = { provider, profile, args, opened: null, prompt: null };
    const id = `thread-${attempts.push(attempt)}`;
    const send = (msg) => proc.stdout.write(JSON.stringify(msg) + '\n');
    const finish = (text) => {
      attempt.prompt = text;
      const verdict = response(attempt);
      const answer = verdict?.text || 'Verified fixture reply';
      if (provider === 'codex') send({ method: 'turn/started', params: { threadId: attempt.threadId, turn: { id: `${id}-turn` } } });
      if (provider === 'claude') {
        send({ type: 'system', subtype: 'init', session_id: args.includes('--resume') ? args[args.indexOf('--resume') + 1] : id });
        if (verdict?.hold) return;
        if (verdict?.limit) {
          send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: verdict.reset }, message: answer });
          send({ type: 'result', is_error: true, result: answer });
        } else {
          send({ type: 'result', is_error: false, result: answer, usage: { input_tokens: 5, output_tokens: 2 } });
        }
        return;
      }

      if (verdict?.partial) {
        send({ method: 'item/agentMessage/delta', params: { itemId: 'partial', delta: verdict.partial } });
      }
      if (verdict?.hold) return;
      if (verdict?.notice) send({ method: 'error', params: {
        willRetry: false, threadId: attempt.threadId, turnId: `${id}-turn`, error: { message: verdict.notice },
      } });
      if (verdict?.reset) {
        send({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, resetsAt: verdict.reset } } } });
      }
      const error = verdict?.limit ? { message: answer, codexErrorInfo: 'usageLimitExceeded' } : verdict?.error;
      if (!error) send({ method: 'item/agentMessage/delta', params: { itemId: 'reply', delta: answer } });
      send({ method: 'turn/completed', params: { turn: { id: `${id}-turn`, status: error ? 'failed' : 'completed', error } } });
    };

    proc.stdin.on('data', (chunk) => {
      const msg = JSON.parse(String(chunk));
      if (provider === 'claude') {
        queueMicrotask(() => finish(msg.message.content[0].text));
      } else if (msg.method === 'initialize') {
        send({ id: msg.id, result: { userAgent: 'recorded fixture' } });
      } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        attempt.opened = msg.method;
        attempt.threadId = msg.params.threadId || id;
        attempt.model = msg.params.model;
        if (holdThread(attempt)) return;
        send({ id: msg.id, result: { thread: { id: msg.params.threadId || id } } });
      } else if (msg.method === 'model/list') {
        send({ id: msg.id, result: { data: models.map((model) => ({ id: model, model })), nextCursor: null } });
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: `${id}-turn` } } });
        queueMicrotask(() => finish(msg.params.input[0].text));
      }
    });
    return proc;
  };
}

async function boot(stateDir, script) {
  const harness = createHarnessServer({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    localLlmUrl: 'http://127.0.0.1:1',
    readResources: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, cores: 8, load1m: 1 }),
    execMode: 'live-cli',
    subscriptionResumeIntervalMs: 25,
    spawnImpl: fakeNativeCli(script),
    detectCliOnPath: (bin) => ({ bin, installed: CLI_VENDORS.includes(bin) || bin === 'agy' }),
  });
  fixtures.get(path.dirname(stateDir)).push(() => harness.close());
  let url;
  try {
    ({ url } = await harness.listen());
  } catch (err) {
    await harness.close();
    throw err;
  }
  const request = async (endpoint, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(url + endpoint, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const getLead = async (id) => (await request('/api/state')).data.leads.find((lead) => lead.id === id);
  return {
    harness, request, getLead,
    async mutate(body) {
      const result = await request('/api/telogins', body);
      assert.equal(result.status, 200, JSON.stringify(result.data));
      return result.data;
    },
    async addLead(workspace, options = {}) {
      const result = await request('/api/leads', { name: 'Fixture lead', provider: 'codex', workspace, mode: 'READ', ...options });
      assert.equal(result.status, 201, JSON.stringify(result.data));
      return result.data.lead;
    },
  };
}

async function configureAccounts(hub, folder, { claudeEnabled = true, secondCodex = false } = {}) {
  const profiles = {};
  for (const name of ['codex', 'codexBackup', 'claude']) {
    profiles[name] = fs.mkdirSync(path.join(folder, name), { recursive: true }) || path.join(folder, name);
  }
  for (const provider of CLI_VENDORS) {
    await hub.mutate({
      action: 'update', id: `acc-${provider}-local`,
      enabled: provider === 'codex' || (provider === 'claude' && claudeEnabled),
      ...(profiles[provider] ? { profileDir: profiles[provider] } : {}),
    });
  }
  if (secondCodex) await hub.mutate({ action: 'add', provider: 'codex', id: 'cx-backup', label: 'Codex backup', profileDir: profiles.codexBackup });
  return profiles;
}

function worker(lead, id) {
  return lead.workers.find((row) => row.id === id);
}

export { fixtureFolder, boot, configureAccounts, eventually, worker };
