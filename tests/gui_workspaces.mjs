import { resetPreview } from './gui_reset.mjs';
import assert from 'node:assert/strict';
import { withGuiFeatureHub } from './gui-feature-fixture.mjs';
import { PROBE_SENTINEL } from '../server/lib/remote-shell.mjs';
import { RUN_OUTCOME } from '../server/lib/safety-guard.mjs';
import { randomUUID } from 'node:crypto';

export function verifyWorkspaceChoices(browser) {
  return withGuiFeatureHub({
    runImpl: async () => ({
      outcome: RUN_OUTCOME.SUCCESS, exitCode: 0, stderr: '',
      stdout: [PROBE_SENTINEL, 'home=/srv/dev', 'cli=codex', 'folder=yes', 'end=' + PROBE_SENTINEL].join('\n'),
    }),
  }, ({ url }) => checkWorkspaceChoices(browser, url));
}

async function checkWorkspaceChoices(browser, url) {
  const tag = randomUUID().slice(0, 8);
  const path = '~/same-folder-' + tag;
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    storageState: { cookies: [], origins: [{ origin: new URL(url).origin, localStorage: [
      { name: 'teharness-ws-collapsed', value: JSON.stringify([path]) },
    ] }] },
  });
  const post = async (endpoint, data) => {
    const response = await context.request.post(url + endpoint, { data });
    assert.ok(response.ok(), endpoint + ' returned ' + response.status() + ': ' + await response.text());
    return response.json();
  };
  let computerId, remote, local, lead;
  try {
    await resetPreview(url, { execMode: 'preview' });
    const added = await post('/api/computers', { action: 'upsert', name: 'Preview-' + tag, sshTarget: '127.0.0.1', probe: true });
    computerId = added.computer.id;
    // Put the remote record first to exercise matching when both paths are equal.
    remote = (await post('/api/workspaces', { name: 'Remote folder', computerId, path, computers: [{ computerId, allowWorkers: true }] })).workspace;
    local = (await post('/api/workspaces', { name: 'Local folder', computerId: 'local', path, computers: [{ computerId: 'local', allowWorkers: true }] })).workspace;
    lead = (await post('/api/leads', { name: 'Local preview', provider: 'codex', mode: 'READ', workspaceId: local.id })).lead;

    const page = await context.newPage();
    const group = (id) => page.locator('.ws-group').filter({ has: page.locator('[data-edit-ws="' + id + '"]') }).locator('[data-toggle-ws]');
    await page.goto(url);
    assert.equal(await group(local.id).getAttribute('aria-expanded'), 'false');
    assert.equal(await group(remote.id).getAttribute('aria-expanded'), 'false');
    await group(local.id).click();
    assert.equal(await group(remote.id).getAttribute('aria-expanded'), 'false', 'opening one path keeps its other host collapsed');
    await page.reload();
    assert.equal(await group(local.id).getAttribute('aria-expanded'), 'true');
    assert.equal(await group(remote.id).getAttribute('aria-expanded'), 'false');

    await page.locator('.lead-item[data-lead-id="' + lead.id + '"]').click();
    await page.locator('.tab-btn[data-view="workers"]').click();
    const select = page.locator('#worker-computer');
    assert.deepEqual(await select.locator('option').evaluateAll((opts) => opts.map((o) => o.value)), ['local']);
    const objective = page.locator('#worker-objective');
    const folder = page.locator('#worker-folder');
    await objective.fill('Unsent worker objective');
    await post('/api/workspaces', { id: local.id, computers: [{ computerId: 'local', allowWorkers: true }, { computerId, allowWorkers: true }] });
    await select.locator('option[value="' + computerId + '"]').waitFor({ state: 'attached' });
    await select.selectOption(computerId);
    await post('/api/workspaces', { id: local.id, computers: [{ computerId: 'local', allowWorkers: true }, { computerId, allowWorkers: false }] });
    await select.locator('option[value="' + computerId + '"]').waitFor({ state: 'detached' });
    assert.equal(await select.inputValue(), 'local');
    assert.equal(await folder.inputValue(), path, 'revoking the selected computer restores the local workspace folder');
    await folder.fill(path + '/draft');

    await objective.focus();
    await objective.evaluate((el) => el.setSelectionRange(2, 6));
    await post('/api/leads/' + lead.id + '/dispatch-worker', { kind: 'frontier', computerId: 'local', objective: 'Preview graph refresh' });
    await page.locator('[data-worker-key]').first().waitFor();
    assert.equal(await folder.inputValue(), path + '/draft');
    assert.deepEqual(await objective.evaluate((el) => [
      el.value, el === document.activeElement, el.selectionStart, el.selectionEnd,
    ]), ['Unsent worker objective', true, 2, 6], 'incoming worker updates preserve text, focus and selection');
  } finally {
    try {
      if (lead) await context.request.delete(url + '/api/leads/' + lead.id);
      for (const ws of [remote, local]) if (ws) await post('/api/workspaces', { action: 'remove', id: ws.id });
      if (computerId) await post('/api/computers', { action: 'remove', id: computerId });
    } finally {
      await context.close();
    }
  }
}

export async function verifyTesiCatalog(browser, url) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const managed = {
    id: 'uws_fixture', name: 'Team studio', managedBy: 'tesi', workspaceUrl: url + '/?space=uws_fixture',
    folders: [{computerId:'shared', path:'/work/Bob'}, {computerId:'shared', path:'/work/Amy'}],
    members: [{accountId:'account-1', displayName:'Taylor'}],
  };
  try {
    let signedIn = true;
    await page.route('**/api/tesi-workspaces', r => r.fulfill({
      status: signedIn ? 200 : 401, contentType: 'application/json',
      body: JSON.stringify(signedIn ? {workspaces:[managed]} : {error:'tesi_sign_in_required', signInUrl:url}),
    }));
    await page.goto(url);
    const entry = page.getByRole('link', {name: managed.name, exact: true});
    await entry.waitFor();
    assert.equal(await entry.getAttribute('href'), managed.workspaceUrl);
    await page.locator('[data-tesi-workspace="uws_fixture"]').click();
    assert.deepEqual(await page.locator('#ws-folders option').allTextContents(), ['/work/Bob · shared', '/work/Amy · shared']);
    assert.equal(await page.locator('#ws-members').textContent(), 'Workspace access: Taylor');
    assert.equal(await page.locator('#ws-open-tesi').getAttribute('href'), managed.workspaceUrl);
    for (const id of ['ws-switch','btn-remove-workspace','btn-save-workspace']) assert.equal(await page.locator('#'+id).isVisible(), false);
    signedIn = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('link', {name:'Sign in to TECI workspaces'}).waitFor();
    assert.equal(await entry.count(), 0);
    assert.equal(await page.locator('#workspace-backdrop').isVisible(), false);
    await page.click('#btn-new-workspace');
    await page.locator('#ws-create-tesi').waitFor();
    await page.click('#ws-create-local');
    assert.equal(await page.locator('#ws-folder-mode').inputValue(), 'keep');
    await page.selectOption('#ws-folder-mode', 'new');
    assert.equal(await page.locator('#btn-save-workspace').isVisible(), true);
  } finally { await context.close(); }
}
