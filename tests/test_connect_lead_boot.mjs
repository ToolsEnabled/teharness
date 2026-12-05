// A hub whose saved state holds a lead (or a lead's worker) on a Connect computer must start.
// Startup normalises every saved lead before the Fleet bridge and the resources cache exist, and
// resolving a Connect computer's name used to read both too early, so the hub could not start.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

const PAIR = 'pair-33333333333333333333333333333333';
const NAME = 'Second Work Laptop';

function hubOptions(dir) {
  return {
    stateDir: dir, port: 0, execMode: 'preview',
    readResources: healthyResources,
    localLlmUrl: 'http://127.0.0.1:1',
    detectCliOnPath: () => ({ installed: true }),
  };
}

async function json(url, endpoint, body) {
  const res = await fetch(url + endpoint, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  assert.ok(res.ok, `${endpoint} -> ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

test('a saved lead on a Connect computer does not stop the hub from starting', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-connect-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // First run: create an ordinary local lead so the saved state has the hub's own shape.
  const first = createHarnessServer(hubOptions(dir));
  let leadId;
  try {
    const { url } = await first.listen();
    const before = await json(url, '/api/state');
    const created = await json(url, '/api/leads', { name: 'Connect boot fixture', provider: before.leads[0]?.provider || 'claude' });
    leadId = created.lead?.id || created.id;
    assert.ok(leadId, 'the fixture lead was created');
  } finally {
    await first.close();
  }

  // Move the saved lead onto a Connect computer, the way the Automatic computer choice saves it,
  // and give it a saved worker on the same computer whose name is missing.
  const file = path.join(dir, 'harness-state.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const lead = saved.leads.find((l) => l.id === leadId);
  assert.ok(lead, 'the fixture lead was saved');
  lead.computerId = PAIR;
  lead.computerName = NAME;
  lead.workers = [{ id: 'worker-connect-boot', computerId: PAIR, status: 'done', objective: 'fixture' }];
  fs.writeFileSync(file, JSON.stringify(saved));
  fs.rmSync(file + '.bak', { force: true });

  // Second run: construction itself must not throw, and the lead keeps its saved computer name.
  let second;
  assert.doesNotThrow(() => { second = createHarnessServer(hubOptions(dir)); });
  try {
    const { url } = await second.listen();
    const state = await json(url, '/api/state');
    const loaded = state.leads.find((l) => l.id === leadId);
    assert.ok(loaded, 'the Connect lead was loaded');
    assert.equal(loaded.computerId, PAIR);
    assert.equal(loaded.computerName, NAME);
    const health = await json(url, '/health');
    assert.equal(health.ok, true);
  } finally {
    await second.close();
  }
});
