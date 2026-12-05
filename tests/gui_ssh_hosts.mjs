import assert from 'node:assert/strict';

export async function verifySshHostSettings(browser, url) {
  const context = await browser.newContext();
  let release;
  try {
    const page = await context.newPage();
    const state = await (await context.request.get(url + '/api/state')).json();
    state.computersLoadError = 'The saved computer list could not be read.';
    state.computers = [
      { id: 'local', name: 'This computer', local: true },
      { id: 'unchecked', name: 'Unchecked host', status: 'offline', reachable: false, probe: null },
      { id: 'offline', name: 'Offline host', probe: { reachable: false } },
    ];
    await page.route('**/api/state', route => route.fulfill({ json: state }));
    await page.route('**/api/events*', route => route.fulfill({
      contentType: 'text/event-stream', body: 'event: state\ndata: ' + JSON.stringify(state) + '\n\n',
    }));
    let holdSave = false;
    const saved = new Promise(resolve => { release = resolve; });
    await page.route('**/api/computers', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      if (!holdSave) return route.fulfill({ status: 503, json: { error: 'storage_unavailable', message: 'Storage unavailable' } });
      await saved;
      return route.fulfill({ json: { ok: true, probe: null, probeError: {
        error: 'computer_probe_superseded', status: 409, message: 'A newer check has started.',
      } } });
    });
    await page.goto(url);
    await page.locator('#btn-settings').click();
    const hosts = page.locator('#settings-ssh-hosts');
    assert.equal(await hosts.isVisible(), false);
    await page.locator('#settings-open-ssh-hosts').click();
    assert.equal(await page.locator('#paired-computers').isVisible(), false);
    assert.equal(await hosts.locator('#ssh-hosts-load-error').innerText(), state.computersLoadError);
    const pill = id => hosts.locator(`[data-comp-id="${id}"] .cli-status-pill`);
    assert.match(await pill('local').innerText(), /Online/);
    assert.equal(await pill('unchecked').innerText(), 'Not checked');
    assert.match(await pill('offline').innerText(), /Offline/);

    const name = hosts.locator('#comp-name'), host = hosts.locator('#comp-host'), submit = hosts.locator('#btn-add-computer');
    await name.fill('Build fixture');
    await host.fill('build-fixture');
    await submit.click();
    await page.locator('#toast').filter({ hasText: 'Add computer failed: Storage unavailable' }).waitFor();
    assert.equal(await name.inputValue(), 'Build fixture');
    assert.equal(await host.inputValue(), 'build-fixture');
    await hosts.locator('[data-remove-comp="unchecked"]').click();
    await page.locator('#toast').filter({ hasText: 'Could not remove computer: Storage unavailable' }).waitFor();
    assert.equal(await hosts.locator('[data-comp-id="unchecked"]').count(), 1);

    holdSave = true;
    await submit.click();
    assert.equal(await submit.isDisabled(), true);
    await name.fill('Next host');
    await host.fill('next-fixture');
    release();
    await page.locator('#toast').filter({ hasText: 'Its connection check could not be completed. A newer check has started.' }).waitFor();
    assert.equal(await submit.isEnabled(), true);
    assert.equal(await name.inputValue(), 'Next host');
    assert.equal(await host.inputValue(), 'next-fixture');
  } finally {
    release?.();
    await context.close();
  }
}
