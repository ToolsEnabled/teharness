#!/usr/bin/env node
/**
 * What a running GPU serves, how many slots it has, how many are busy and how many conversations it keeps comes from
 * the server itself. TESolo and the terminal Instance Manager check the same table.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { MODEL_SERVERS, answersOf, modelServer } from './fixture-model-server.mjs';
import { askModelServer, createModelServers, describeModelServer, serverAddress, slotsText } from '../server/lib/model-server.mjs';

for (const server of MODEL_SERVERS) {
  test(`reads ${server.title}`, () => {
    const reading = describeModelServer(server.answers);
    for (const [field, value] of Object.entries(server.reads)) assert.equal(reading[field], value, field);
    if (server.models) assert.deepEqual(reading.models.map((model) => model.name), server.models);
    assert.equal(slotsText({ slots: reading.slots, used: reading.busy, waiting: reading.waiting, cached: reading.cached }), server.line);
  });
}

test('one server has one address', () => {
  for (const same of ['http://localhost:8080', 'http://127.0.0.1:8080/', 'http://[::1]:8080/v1', ' http://0.0.0.0:8080/v1/ ']) {
    assert.equal(serverAddress(same), 'http://127.0.0.1:8080', same);
  }
  assert.equal(serverAddress('https://gpu.example/api/v1'), 'https://gpu.example/api');
  for (const no of ['', null, 'gpu', 'file:///etc/passwd', 'http://me:secret' + '@' + 'gpu.example/v1']) assert.equal(serverAddress(no), null, String(no));
});

test('asks only what a server of its kind can answer', async (t) => {
  for (const [id, paths] of [['glimmer', []], ['ollama', ['/api/ps']], ['lmstudio', ['/api/v0/models']], ['llamacpp', ['/props', '/slots']]]) {
    const server = await modelServer(id);
    t.after(server.close);
    const answers = await askModelServer(server.url);
    assert.deepEqual(server.asked.toSorted(), ['/health', '/v1/models', ...paths].toSorted(), id);
    assert.equal(describeModelServer(answers).name, MODEL_SERVERS.find((row) => row.id === id).reads.name);
  }
});

test('callers share one request, and a reading is good for a few seconds', async (t) => {
  const server = await modelServer('glimmer');
  t.after(server.close);
  let clock = 0;
  const servers = createModelServers({ now: () => clock });
  assert.equal(servers.last(server.url), null);
  const [one, two] = await Promise.all([servers.read(server.url), servers.read(server.address)]);
  assert.equal(one, two);
  assert.equal(one.name, 'Muse-Glimmer-1.5-30B');
  assert.equal(server.asked.length, 2);
  clock = 2000;
  await servers.read(server.url);
  assert.equal(server.asked.length, 2, 'a fresh reading is not asked for again');
  clock = 4000;
  await servers.read(server.url);
  assert.equal(server.asked.length, 4);
});

test('the name is there while a busy server still thinks about the rest', async (t) => {
  const server = await modelServer('glimmer');
  t.after(server.close);
  server.slowMs['/health'] = 600;
  const servers = createModelServers();
  const early = await servers.read(server.url, { waitMs: 200 });
  assert.equal(early.name, 'Muse-Glimmer-1.5-30B');
  assert.equal(early.answers, true);
  assert.equal(early.slots, null);
  const later = await servers.read(server.url, { waitMs: 2000 });
  assert.equal(later.slots, 8);
  assert.equal(server.asked.length, 2, 'the slow answer was waited for, not asked for again');
});

test('a server that serves another model is named by the new one', async (t) => {
  const server = await modelServer('qwen');
  t.after(server.close);
  const servers = createModelServers();
  assert.equal((await servers.read(server.url)).name, 'Qwen4-35B-Community');
  server.answers = answersOf('glimmer');
  const reading = await servers.read(server.url, { maxAgeMs: 0 });
  assert.equal(reading.name, 'Muse-Glimmer-1.5-30B');
  assert.equal(reading.family, 'muse-glimmer-1.5');
  assert.equal(reading.slots, 8);
});

test('a server that stops answering keeps its name, and nothing is called busy', async () => {
  const server = await modelServer('glimmer-cached');
  const servers = createModelServers();
  await servers.read(server.url);
  await server.close();
  const reading = await servers.read(server.url, { maxAgeMs: 0 });
  assert.equal(reading.answers, false);
  assert.equal(reading.name, 'Muse-Glimmer-1.5-30B');
  assert.equal(reading.slots, 8);
  assert.deepEqual([reading.busy, reading.waiting, reading.cached], [null, null, null]);
});

test('a server that restarts, has too much to do or wants another key is still the same one', async (t) => {
  const server = await modelServer('glimmer');
  t.after(server.close);
  const servers = createModelServers();
  const now = () => servers.read(server.url, { maxAgeMs: 0 });
  await now();
  for (const [id, state] of [['away', [false, false, false]], ['llamacpp-loading', [true, true, false]], ['locked', [true, false, true]]]) {
    server.answers = answersOf(id);
    const reading = await now();
    assert.deepEqual([reading.answers, reading.loading, reading.locked], state, id);
    assert.deepEqual([reading.name, reading.contextLength], ['Muse-Glimmer-1.5-30B', 131072], id);
  }
  server.answers = answersOf('silent');
  assert.equal((await now()).name, null, 'another program answers there now');
});

test('tells when a server was started with something else, and not how much it has to do', async (t) => {
  const server = await modelServer('glimmer');
  t.after(server.close);
  const heard = [];
  const servers = createModelServers({ onChange: (reading) => heard.push([reading.address, reading.name, reading.slots]) });
  const now = () => servers.read(server.url, { maxAgeMs: 0 });
  await now();
  assert.deepEqual(heard.at(-1), [server.address, 'Muse-Glimmer-1.5-30B', 8]);
  const first = heard.length;
  server.answers['/health'].body.scheduler.active_count = 1;
  assert.equal((await now()).busy, 1);
  server.answers = answersOf('away');
  await now();
  assert.equal(heard.length, first);
  server.answers = answersOf('qwen');
  await now();
  assert.deepEqual(heard.at(-1), [server.address, 'Qwen4-35B-Community', 4]);
});

test('a server without an answer holds nobody up', async (t) => {
  const server = await modelServer('glimmer');
  t.after(server.close);
  server.slowMs = { '/health': 1500, '/v1/models': 1500 };
  const servers = createModelServers();
  const started = Date.now();
  const reading = await servers.read(server.url, { waitMs: 100 });
  assert.ok(Date.now() - started < 1000);
  assert.equal(reading.answers, false);
  assert.equal(reading.name, null);
  await servers.read(server.url, { waitMs: 3000 });
});

test('a key goes only with the request, and a redirect is not followed', async (t) => {
  const server = await modelServer('glimmer', { key: 'local-key' });
  t.after(server.close);
  const servers = createModelServers();
  const locked = await servers.read(server.url);
  assert.equal(locked.locked, true);
  assert.equal(locked.name, null);
  const open = await servers.read(server.url, { maxAgeMs: 0, apiKey: 'local-key' });
  assert.equal(open.name, 'Muse-Glimmer-1.5-30B');
  assert.equal(JSON.stringify(open).includes('local-key'), false);
  const seen = [];
  await askModelServer(server.url, { fetchImpl: async (url, options) => { seen.push(options.redirect); throw new Error('no'); } });
  assert.deepEqual([...new Set(seen)], ['error']);
});
