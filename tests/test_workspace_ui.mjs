import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { bearer, WORKSPACE_ADMIN_TOKEN_HEADER } from '../server/lib/operator-auth.mjs';
import { waitFor } from '../scripts/lib/feature-lock-preview.mjs';
import { openPage } from './helpers/window-page.mjs';
import { workspaceForLead, workspaceGroups, workspaceMembers, workerComputers } from '../web/workspaces.js';

test('leads resolve explicit IDs, legacy folders and empty grants consistently', () => {
  const alpha = { id: 'a', path: '/same', computerId: 'local', computers: [{computerId: 'local', allowWorkers: false}] };
  const beta = { ...alpha, id: 'b', computers: [{computerId: 'local', allowWorkers: true}] };
  const lead = { id: 'lead', workspaceId: 'b', workspace: '/other' };
  const hosts = [{id: 'local'}];
  assert.equal(workspaceForLead([alpha, beta], lead), beta);
  assert.equal(workspaceForLead([alpha, beta], {workspace: '/same'}), undefined);
  assert.equal(workspaceForLead([alpha], {workspace: '/same'}), alpha);
  assert.deepEqual(workspaceGroups([alpha, beta], [lead], true, x => x).map(g => [g.id, g.leads.length]), [['a', 0], ['b', 1]]);
  assert.deepEqual(workerComputers([alpha, beta], {...lead, workspaceId: 'a'}, hosts), []);
  assert.deepEqual(workerComputers([alpha, beta], lead, hosts), hosts);
  assert.deepEqual(workerComputers([alpha, beta], {...lead, workspaceId: 'missing'}, hosts), []);
  assert.deepEqual(workspaceMembers({...beta, computers: []}), []);
});

test('the workspace editor, the lead list and placement in the terminal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'teharness-workspace-ui-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const broker = http.createServer((_req, res) => res.end(JSON.stringify({ok: true, value: {computers: [
    {pairId: 'pair-test', name: 'Connected Laptop', state: 'connected', folder: '/shared', workAllowed: true, allowWorkers: true},
  ]}})));
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  const tokenFile = join(dir, 'broker-token');
  await writeFile(tokenFile, 'test-only', {mode: 0o600});
  const instance = createHarnessServer({port: 0, stateDir: dir, tesiProfile:null, execMode: 'preview',
    connectConfig: {workspaceId: 'personal', workspaceIds: ['scope-a', 'scope-t'], brokerUrl: 'http://127.0.0.1:' + broker.address().port, tokenFile}});
  try {
    const {url} = await instance.listen();
    const adminHeaders = {...bearer(instance.operatorAuth.tokenForInternalUse()),
      [WORKSPACE_ADMIN_TOKEN_HEADER]: instance.operatorAuth.workspaceAdminTokenFor()};
    for (const [id, name] of [['scope-a', 'Initial'], ['scope-t', 'Terminal']]) {
      const r = await fetch(url + '/api/workspaces', {method: 'POST', headers: {'content-type': 'application/json', ...adminHeaders},
        body: JSON.stringify({id, name, computers: [{computerId: 'local', allowWorkers: true}]})});
      assert.equal(r.status, 200, await r.text());
    }
    const state = async () => (await fetch(url + '/api/state')).json();
    const page = openPage(url, {cols: 150, rows: 42, headers: bearer(instance.operatorAuth.tokenForInternalUse())});
    const keys = async (...list) => { for (const key of list) { page.tell({keys: key}); await sleep(120); } };
    await page.shows('Initial');
    await keys('/workspace\r');
    await page.shows('open/edit');
    const index = (await state()).workspaces.findIndex(w => w.id === 'scope-t');
    await keys(...Array(index).fill('\x1b[B'), '\r');
    await page.shows('Connected Laptop');
    await keys('\x15Terminal scope', '\t', '\t', '\t', 'w');   // the row of this computer: it stays, without workers
    await keys('\t', ' ', 'w', 'p', '\t', '\t', '\t');           // the other computer: added, without workers, made the first
    await page.shows('TEVault: Shared user vault');
    await keys('\x1b[C');
    await page.shows('TEVault: Workspace-only vault');
    await keys('\r');
    await page.shows('Apply changes to Terminal?');
    await keys('y');
    let saved;
    await waitFor(async () => (saved = (await state()).workspaces.find(w => w.name === 'Terminal scope')), 'the saved workspace');
    assert.deepEqual([saved.computerId, saved.isolatedVault, saved.knowledgeMode], ['pair-test', true, 'isolated']);
    assert.deepEqual(saved.computers, [{computerId: 'local', allowWorkers: false}, {computerId: 'pair-test', allowWorkers: false}]);
    page.tell({bye: true});
  } finally {
    await instance.close();
    await new Promise(resolve => broker.close(resolve));
  }
});
