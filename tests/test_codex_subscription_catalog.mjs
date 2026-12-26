import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalTeloginsStore } from '../server/lib/telogins-local.mjs';
import { builtinCatalog, codexSubscriptionOptions, effectiveEffort } from '../server/lib/model-catalog.mjs';
import { buildDriverLaunchSpec } from '../server/lib/engine-drivers.mjs';

const model = 'gpt-6.3-astra';
const option = { id: model, label: 'GPT-6.3-Astra', efforts: ['low', 'persistent'], defaultEffort: 'low', speeds: ['fast'] };

test('new native Codex releases reach both selectors, route only to an entitled seat, and expire', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createLocalTeloginsStore({stateDir: dir, deferCliDiscovery: true});
  const now = Date.now();
  for (const [seat, list] of [['without-model', []], ['with-model', [option]]]) {
    const data = store.applyMutation({action:'upsert', id: seat, provider:'codex', authKind:'local-cli', enabled:true,
      catalog:{status:'ready', codexOptions:list, models:list.map(row => row.id), codexOptionsAt:new Date(now).toISOString()}});
    assert.equal(data.ok, true);
  }
  const eligible = new Set(['without-model', 'with-model']);
  assert.equal(store.offeredCodexOptions(now)[0].id, model);
  assert.equal(store.pickCliAccount('codex', null, 'local', {model, allowedAccountIds:eligible, nowMs:now}).account.id, 'with-model');
  assert.equal(store.pickCliAccount('codex', 'without-model', 'local', {model, nowMs:now}).account, null);
  for (const role of ['lead','worker']) {
    assert.deepEqual(store.presentAvailableModels({role, nowMs:now}).find(row => row.model === model).seatIds, ['with-model']);
  }
  assert.deepEqual(store.offeredCodexOptions(now + 3_600_001), []);
  assert.equal(store.pickCliAccount('codex', null, 'local', {model, allowedAccountIds:eligible, nowMs:now+3_600_001}).account, null);
  assert.deepEqual(codexSubscriptionOptions([{id:'gpt-private'}, {id:model, efforts:['invalid']}, option]).map(row=>row.id), [model]);
  const selected = store.offeredCodexOptions(now)[0];
  assert.equal(effectiveEffort(selected,'persistent'), 'persistent');
  assert.equal(buildDriverLaunchSpec('codex',{effort:'persistent'}).effort, 'persistent');
  assert.equal(builtinCatalog().codex[0].id, 'gpt-6.2-sol');
});

test('a new vendor effort or speed cannot hide a released model from the selector', () => {
  const [reported] = codexSubscriptionOptions([{ ...option, id:'gpt-6.4-astra',
    efforts:['high','future-effort'], defaultEffort:'future-effort', speeds:['fast','future-speed'] }]);
  assert.equal(reported.id, 'gpt-6.4-astra');
  assert.deepEqual(reported.efforts, ['high']);
  assert.deepEqual(reported.speeds, ['fast']);
  assert.equal(reported.defaultEffort, 'high');
});
