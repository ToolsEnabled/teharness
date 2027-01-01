/**
 * One hub of its own with one lead on a local model, for tests of messages that come in while a turn runs. The model
 * server answers only when the test tells it to, so a test knows exactly at which step a message was sent, at which
 * step it arrived, and what the model had written by then.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';
import { readHarnessState } from './fixture-state-path.mjs';

export async function until(probe, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    await sleep(15);
  }
}

// Last opened, first closed: the hub stops before its model server and its folder go away.
const cleanups = new WeakMap();
export function cleanup(t, fn) {
  if (!cleanups.has(t)) {
    cleanups.set(t, []);
    t.after(async () => { for (const step of cleanups.get(t).reverse()) await step(); });
  }
  cleanups.get(t).push(fn);
}

export function tempDir(t, name) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `teharness-lands-${name}-`)));
  cleanup(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

export const sse = (chunks) => `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
const piece = (delta) => ({ choices: [{ delta, finish_reason: null }] });
const finish = (reason) => ({ choices: [{ delta: {}, finish_reason: reason }] });
export const toolPieces = (id, calls, text) => [
  piece({
    ...(text ? { content: text } : {}),
    tool_calls: calls.map(([name, args], index) => ({ index, id: index ? `${id}_${index}` : id, type: 'function', function: { name, arguments: JSON.stringify(args) } })),
  }),
  finish('tool_calls'),
];
export const toolChunks = (id, command, text) => toolPieces(id, [['run_command', { command }]], text);
export const textChunks = (text) => [piece({ content: text }), finish('stop')];

// A local model. Each request waits in `calls` until the test (or `auto`) answers it, at once or piece by piece.
export async function modelServer(t) {
  const calls = [];
  const model = { calls, models: ['fixture-model'], auto: null, call: (index) => until(() => calls[index], `model request ${index + 1}`) };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!req.url.endsWith('/chat/completions')) return json(200, { object: 'list', data: model.models.map((id) => ({ id, object: 'model' })) });
    const { messages, model: modelId, stream: streamed } = JSON.parse(raw);
    if (streamed === false) return json(200, { choices: [{ finish_reason: 'stop', message: { content: 'A short summary of the earlier steps of this work.' } }] });
    const index = calls.length;
    // writeHead alone does not flush; a comment line sends the headers at
    // once (SSE parsers ignore comment lines).
    const open = () => { if (!res.headersSent) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ping\n\n'); } };
    const stream = (chunks) => { open(); res.end(sse(chunks)); };
    const call = {
      index,
      at: performance.now(),
      modelId,
      headers: req.headers,
      messages,
      users: messages.filter((m) => m.role === 'user').map((m) => String(m.content)),
      runs: (command, text = '') => stream(toolChunks(`call_${index}`, command, text)),
      calls: (list, text = '') => stream(toolPieces(`call_${index}`, list, text)),
      says: (text) => stream(textChunks(text)),
      fails: (status, message) => json(status, { error: { message } }),
      // In pieces, with the answer left open.
      thinks: (text) => { open(); res.write(`data: ${JSON.stringify(piece({ reasoning_content: text }))}\n\n`); },
      writes: (text) => { open(); res.write(`data: ${JSON.stringify(piece({ content: text }))}\n\n`); },
      ends: (reason = 'stop') => { open(); res.end(sse([finish(reason)])); },
      // True once the hub gave up this request before the answer was complete.
      stopped: false,
    };
    res.on('close', () => { call.stopped = !res.writableFinished; call.closedAt = performance.now(); });
    // Headers go out at once, as a real provider sends them, so the client
    // enters the stream reader before the test steers.
    open();
    calls.push(call);
    model.auto?.(call);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  model.url = `http://127.0.0.1:${server.address().port}/v1`;
  return model;
}

export async function openHub(t, stateDir, workspace, extra = {}) {
  const instance = createHarnessServer({
    port: 0,
    host: '127.0.0.1',
    stateDir,
    defaultWorkspace: workspace,
    execMode: 'live-cli',
    quiet: true,
    enableFleetHub: false,
    attachConnectors: false,
    probeVersionsOnStart: false,
    persistPromptAuthRegistry: false,
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
    resourceCheckIntervalMs: 100,
    transientRetryDelaysMs: [5, 5],
    ...extra,
  });
  // The store is handed the hub's own state object with every save.
  let live = null;
  for (const name of ['saveSync', 'enqueueSave']) {
    const save = instance.store[name];
    instance.store[name] = (state, ...rest) => {
      if (state?.leads) live = state;
      return save.call(instance.store, state, ...rest);
    };
  }
  let closed = null;
  const close = () => (closed ??= instance.close());
  cleanup(t, close);
  const { url } = await instance.listen();
  async function api(route, body, { method = body === undefined ? 'GET' : 'POST', headers = {} } = {}) {
    const res = await fetch(url + route, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }
  return { instance, url, api, close, stateDir, live: () => live };
}

export async function addModel(hub, id, baseUrl) {
  const added = await hub.api('/api/telogins', {
    action: 'add_custom_provider', id, kind: 'api-key', label: 'Fixture Local', preset: 'local', protocol: 'openai', baseUrl, model: 'fixture-model',
  });
  assert.ok(added.status < 300, JSON.stringify(added.json));
}

// One hub with one lead on a local model, and short names for what the tests do with it.
export function leadApi(hub, id) {
  return {
    id,
    hub,
    async view() {
      return (await hub.api('/api/state')).json.leads.find((lead) => lead.id === id);
    },
    async send(text, extra = {}, headers = {}) {
      const sent = await hub.api(`/api/leads/${id}/message`, { text, busyAction: 'queue', ...extra }, { headers });
      assert.ok(sent.status < 300, `${sent.status} ${JSON.stringify(sent.json).slice(0, 300)}`);
      return sent.json;
    },
    saved: () => readHarnessState(hub.stateDir).leads.find((lead) => lead.id === id),
    // The conversation from the first message on (a new lead opens with a greeting).
    async rows() {
      const { json } = await hub.api(`/api/leads/${id}/messages?limit=200`);
      const rows = json.messages.filter((m) => m.role === 'user' || m.role === 'assistant');
      return rows.slice(rows.findIndex((m) => m.role === 'user'));
    },
    async idle(label = 'the lead to finish') {
      return until(async () => {
        const lead = await this.view();
        return lead.status !== 'working' && !lead.queue.count ? lead : null;
      }, label);
    },
  };
}

export async function fixture(t, extra = {}, models = ['fixture-model']) {
  const dir = tempDir(t, 'hub');
  const workspace = path.join(dir, 'work');
  fs.mkdirSync(workspace);
  const model = await modelServer(t);
  model.models = models;
  const hub = await openHub(t, path.join(dir, 'state'), workspace, extra);
  await addModel(hub, 'local-fixture', model.url);
  const created = await hub.api('/api/leads', {
    name: 'Local lead', provider: 'custom', customProviderId: 'local-fixture', model: 'fixture-model', mode: 'ACT', workspace,
  });
  assert.ok(created.status < 300, JSON.stringify(created.json));
  return { dir, workspace, model, hub, lead: leadApi(hub, created.json.lead.id) };
}

export const holds = (call, text) => call.users.filter((user) => user.includes(text)).length;
export const userRows = (rows, text) => rows.filter((row) => row.role === 'user' && row.text === text);

// Starts a turn and brings it to its second model request, which is left open.
export async function busyLead(t, { prepare, options, models, command = 'echo one' } = {}) {
  const ctx = await fixture(t, options, models);
  prepare?.(ctx.hub.live());
  await ctx.lead.send('Paint the house.');
  (await ctx.model.call(0)).runs(command, 'I start with the first wall.');
  return { ...ctx, second: await ctx.model.call(1) };
}
