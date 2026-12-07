import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { resolveWorkspaceVault } from '../server/lib/workspace-vault.mjs';
import { workspaceForLead, workspaceGroups, workspaceMembers, workerComputers } from '../web/workspaces.js';

const require = createRequire(import.meta.url);
const exec = promisify(execFile);

test('both clients resolve explicit IDs, legacy folders and empty grants consistently', () => {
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

test('workspace editors, rail and placement through browser and terminal', async t => {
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
    for (const [id, name] of [['scope-a', 'Initial'], ['scope-t', 'Terminal']]) {
      const r = await fetch(url + '/api/workspaces', {method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({id, name, computers: [{computerId: 'local', allowWorkers: true}]})});
      assert.equal(r.status, 200, await r.text());
    }
    let playwright = null; try { playwright = require(process.env.TEHARNESS_PLAYWRIGHT || 'playwright-core'); } catch { t.skip('Playwright not installed in node_modules'); return; }
    const browser = await playwright.chromium.launch({headless: true,
      executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--password-store=basic']});
    try {
      const page = await browser.newPage({viewport: {width: 1400, height: 950}});
      page.setDefaultTimeout(6000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      const snapshot = () => fetch(url + '/api/state').then(r => r.json());
      const save = async () => {
        const [r] = await Promise.all([
          page.waitForResponse(r => r.url().endsWith('/api/workspaces') && r.request().method() === 'POST'),
          page.locator('#btn-save-workspace').click(),
        ]);
        assert.equal(r.status(), 200, await r.text());
      };
      await page.goto(url, {waitUntil: 'domcontentloaded'});
      await page.locator('[data-edit-ws="scope-a"]').click();
      assert.equal(await page.locator('#ws-vault-scope').inputValue(), 'user');
      await page.selectOption('#ws-vault-scope', 'workspace');
      await page.selectOption('#ws-knowledge-mode', 'host');
      for (const isolationMode of ['encrypted-folder', 'microvm-luks2']) {
        await page.selectOption('#ws-isolation-mode', isolationMode);
        assert.ok(await page.locator('#ws-vault-scope').isDisabled());
        assert.equal(await page.locator('#ws-vault-scope').inputValue(), 'workspace');
        assert.ok(await page.locator('#ws-knowledge-mode').isDisabled());
        assert.equal(await page.locator('#ws-knowledge-mode').inputValue(), 'isolated');
      }
      await page.selectOption('#ws-isolation-mode', 'standard');
      assert.ok(await page.locator('#ws-vault-scope').isEnabled());
      assert.equal(await page.locator('#ws-vault-scope').inputValue(), 'workspace');
      assert.equal(await page.locator('#ws-knowledge-mode').inputValue(), 'host');
      await page.locator('#ws-name').fill('Read only');
      await page.selectOption('#ws-folder-mode', 'existing');
      await page.locator('#ws-path').fill(dir);
      const a = await page.locator('#ws-id').inputValue();
      await page.locator('[data-attach][value="pair-test"]').check();
      await page.locator('[data-workers][value="pair-test"]').uncheck();
      await page.locator('[data-workers][value="local"]').uncheck();
      await save();
      const firstSave = (await snapshot()).workspaces;
      assert.equal(firstSave.find(w => w.id === a).knowledgeMode, 'host');
      assert.equal(resolveWorkspaceVault({stateDir: dir, workspaces: firstSave, workspaceId: a}).vaultScope, `workspace:${a}`);
      assert.equal(resolveWorkspaceVault({stateDir: dir, workspaces: firstSave, workspaceId: 'scope-t'}).vaultScope, 'user');
      assert.deepEqual(firstSave.find(w => w.id === a).computers,
        [{computerId: 'local', allowWorkers: false}, {computerId: 'pair-test', allowWorkers: false}]);
      await page.locator('[data-spawn-ws-id="' + a + '"]').click();
      assert.ok(await page.locator('#spawn-form [type=submit]').isDisabled());
      await page.keyboard.press('Escape');
      const createInventory = page.waitForResponse(r => r.url().endsWith('/api/connected-computers'));
      await page.locator('#btn-new-workspace').click();
      assert.equal((await createInventory).status(), 200);
      await page.locator('[data-attach][value="pair-test"]').check();
      await page.locator('[data-workers][value="pair-test"]').uncheck();
      await page.locator('#ws-name').fill('Build');
      const newFolder = join(dir, 'Build');
      await page.selectOption('#ws-folder-mode', 'new');
      await page.locator('#ws-path').fill(newFolder);
      const b = await page.locator('#ws-id').inputValue();
      assert.notEqual(a, b);
      await save();
      assert.deepEqual((await snapshot()).workspaces.find(w => w.id === b).computers,
        [{computerId:'local', allowWorkers:true}, {computerId:'pair-test', allowWorkers:false}]);
      await page.locator('[data-spawn-ws-id="' + b + '"]').click();
      await page.locator('#spawn-name').fill('Workspace UI lead');
      assert.ok((await stat(newFolder)).isDirectory());
      await page.locator('#spawn-workspace').fill(newFolder);
      const sent = page.waitForRequest(r => r.url().endsWith('/api/leads') && r.method() === 'POST');
      await page.locator('#spawn-form [type=submit]').click();
      assert.equal((await sent).postDataJSON().workspaceId, b);
      await page.waitForFunction(() => document.querySelector('#modal-backdrop').classList.contains('hidden'));
      const spawned = (await snapshot()).leads.find(l => l.name === 'Workspace UI lead');
      assert.equal(spawned.workspaceId, b);
      assert.equal(spawned.workspace, newFolder);
      await page.locator('[data-edit-ws="' + b + '"]').click();
      await writeFile(join(newFolder,'retained.txt'), 'original');
      await page.selectOption('#ws-folder-mode', 'existing');
      await page.locator('#ws-path').fill(dir);
      await page.locator('#ws-name').fill('Renamed');
      await save();
      const renamed = (await snapshot()).workspaces.find(w => w.name === 'Renamed');
      assert.equal(renamed.id, b);
      assert.equal(await readFile(join(newFolder,'retained.txt'), 'utf8'), 'original');
      assert.deepEqual(renamed.folders.map(f => f.path), [newFolder, dir]);
      await page.locator('[data-edit-ws="' + a + '"]').click();
      assert.equal(await page.locator('#ws-vault-scope').inputValue(), 'workspace');
      await page.selectOption('#ws-vault-scope', 'user');
      await page.locator('[data-attach][value="pair-test"]').uncheck();
      await page.locator('[data-attach][value="local"]').uncheck();
      await save();
      const finalSave = (await snapshot()).workspaces;
      assert.equal(resolveWorkspaceVault({stateDir: dir, workspaces: finalSave, workspaceId: a}).vaultScope, 'user');
      assert.ok((await stat(join(dir, 'vault', 'workspaces', a))).isDirectory());
      assert.deepEqual(finalSave.find(w => w.id === a).computers, []);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
    await exec('python3', [fileURLToPath(new URL('./workspace_editor_pty.py', import.meta.url)), url], {timeout: 25000});
  } finally {
    await instance.close();
    await new Promise(resolve => broker.close(resolve));
  }
});
