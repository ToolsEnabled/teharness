import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHarnessServer } from '../server/teharness-server.mjs';

test('unnamed spawns get distinct display names and a rename survives reopening the hub', async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'teharness-lead-names-'));
  const options = { host: '127.0.0.1', port: 0, stateDir, execMode: 'preview' };
  let hub = createHarnessServer(options);
  t.after(async () => {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  let { url } = await hub.listen();

  async function write(route, method, fields) {
    const response = await fetch(url + route, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(fields),
    });
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data.lead;
  }
  const spawn = fields => write('/api/leads', 'POST', { provider: 'codex', workspace: stateDir, ...fields });
  const count = (await (await fetch(url + '/api/state')).json()).leads.length;
  const custom = await spawn({ name: 'agent' + (count + 2) });
  assert.equal(custom.name, 'agent' + (count + 2));
  const created = await Promise.all([spawn({}), spawn({ name: '' }), spawn({ name: '  ' })]);
  const names = [custom, ...created].map(lead => lead.name.toLowerCase());
  assert.equal(new Set(names).size, names.length, names.join(', '));
  for (const lead of created) assert.match(lead.name, /^Agent[1-9]\d*$/);

  const original = created[0];
  const renamed = await write('/api/leads/' + original.id, 'PATCH', { name: '  Release review  ' });
  assert.equal(renamed.name, 'Release review');
  await hub.close();
  hub = createHarnessServer(options);
  ({ url } = await hub.listen());
  const { leads } = await (await fetch(url + '/api/state')).json();
  const restored = leads.find(lead => lead.id === original.id);
  assert.equal(restored.name, renamed.name);
  assert.equal(restored.branch, original.branch);
  assert.deepEqual(restored.messages, original.messages);
  for (const lead of [custom, ...created.slice(1)]) {
    assert.equal(leads.find(row => row.id === lead.id).name, lead.name);
  }
});
