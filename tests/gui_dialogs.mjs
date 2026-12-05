import assert from 'node:assert/strict';

export async function verifyDialogNavigation(browser, url) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(url);
    await page.locator('.lead-item.active').waitFor();
    const main = page.locator('#main-input');
    const settings = page.locator('#settings-backdrop');
    // On layouts where Option changes the generated character, the shortcut
    // still works from navigation while text fields retain the symbol/dead key.
    const optionKey = (target, key, code) => target.evaluate((el, init) => {
      const event = new KeyboardEvent('keydown', { ...init, altKey: true, bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    }, { key, code });
    const chatTab = page.locator('.tab-btn[data-view="chat"]');
    await chatTab.focus();
    assert.equal(await optionKey(chatTab, '\u221e', 'Digit5'), true, 'Option+5 activates Doctor from navigation');
    assert.equal(await page.locator('.tab-btn[data-view="doctor"]').getAttribute('aria-selected'), 'true');
    await chatTab.click();
    await main.focus();
    assert.equal(await optionKey(main, '\u221e', 'Digit5'), false, 'text fields can enter Option symbols');
    assert.equal(await optionKey(main, 'Dead', 'KeyE'), false, 'text fields can start an accented character');
    assert.equal(await optionKey(main, '[', 'Digit8'), false, 'typing a bracket on an international layout stays in the field');
    assert.equal(await chatTab.getAttribute('aria-selected'), 'true');
    await main.fill('Background draft');
    let reply;
    const delayed = new Promise((resolve) => { reply = resolve; });
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await delayed;
      await route.fulfill({ json: { settings: {
        execMode: 'live-cli', turnTimeoutSec: 1230, actPermission: 'full', offloadMode: 'frontier-only',
      } } });
    });
    const requested = page.waitForRequest((r) => r.method() === 'GET' && r.url() === url + '/api/settings');
    await main.press('Alt+,');
    await requested;
    assert.ok(await settings.evaluate((el) => el.contains(document.activeElement)), 'keyboard focus enters Settings');
    await page.keyboard.type('X');
    assert.equal(await main.inputValue(), 'Background draft');
    await page.locator('#set-turn-timeout').fill('720');
    await page.locator('#set-act-permission').selectOption('ask');
    await page.locator('#set-exec-preview').click();
    reply();
    await page.waitForFunction(() => document.querySelector('#set-offload-policy').value === 'frontier-only');
    assert.equal(await page.locator('#set-turn-timeout').inputValue(), '720');
    assert.equal(await page.locator('#set-act-permission').inputValue(), 'ask');
    assert.equal(await page.locator('#set-exec-preview').getAttribute('aria-selected'), 'true');
    await page.keyboard.press('Escape');
    assert.ok(await main.evaluate((el) => el === document.activeElement), 'Escape returns focus to the opener');

    const help = page.locator('#btn-shortcuts');
    const first = page.locator('#shortcuts-close');
    const last = page.locator('#shortcuts-done');
    await help.click();
    await first.focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await last.evaluate((el) => el === document.activeElement));
    await page.keyboard.press('Tab');
    assert.ok(await first.evaluate((el) => el === document.activeElement));
    await last.click();
    assert.ok(await help.evaluate((el) => el === document.activeElement), 'Done returns focus to the opener');

    await page.unroute('**/api/settings');
    const theme = page.locator('#btn-theme');
    const original = await page.locator('html').getAttribute('data-te-theme');
    const opposite = original === 'light' ? 'dark' : 'light';
    await page.route('**/api/settings', route => route.fulfill({ status: 503, json: { error: 'Could not save settings' } }));
    await theme.click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('Could not save settings'));
    assert.equal(await page.locator('html').getAttribute('data-te-theme'), original);
    assert.equal(await page.evaluate(() => localStorage.getItem('teharness-theme')), original);
    await page.unroute('**/api/settings');

    let release;
    const held = new Promise(resolve => { release = resolve; });
    const writes = [];
    await page.route('**/api/settings', async route => {
      writes.push(route.request().postDataJSON().uiTheme);
      if (writes.length === 1) await held;
      await route.continue();
    });
    const firstClick = page.waitForRequest(r => r.method() === 'POST' && r.url() === url + '/api/settings');
    await theme.click();
    await firstClick;
    await theme.click();
    assert.equal(await page.locator('html').getAttribute('data-te-theme'), original);
    const settled = page.waitForResponse(r => r.request().method() === 'POST' && r.url() === url + '/api/settings'
      && r.request().postDataJSON().uiTheme === original);
    release();
    await settled;
    assert.deepEqual(writes, [opposite, original]);
    assert.equal((await (await context.request.get(url + '/api/state')).json()).uiTheme, original);

    const activeId = await page.locator('.lead-item.active').getAttribute('data-lead-id');
    const send = text => context.request.post(url + '/api/leads/' + activeId + '/message', { data: { text } });
    assert.ok((await send('[Start](/private/start.md) and [Notes](</private/June Notes.md>)')).ok());
    const firstLink = page.locator('#chat-stream [data-copy-path="/private/start.md"]').first();
    const nextLink = page.locator('#chat-stream [data-copy-path="/private/June Notes.md"]').first();
    await firstLink.focus();
    await page.keyboard.press('Tab');
    assert.ok(await nextLink.evaluate(el => el === document.activeElement));
    assert.ok((await send('Another local client added a preview note.')).ok());
    await page.locator('#chat-stream').getByText('Another local client added a preview note.', { exact: true }).first().waitFor();
    assert.ok(await nextLink.evaluate(el => el === document.activeElement), 'a new message preserves the focused Markdown link');
  } finally {
    await context.close();
  }
  await verifyCompactLeadNavigation(browser, url);
}

export async function verifyCompactLeadNavigation(browser, url) {
  const portrait = { width: 390, height: 844 };
  const landscape = { width: 568, height: 320 };
  const desktop = { width: 1100, height: 780 };
  const context = await browser.newContext({ viewport: portrait });
  try {
    const page = await context.newPage();
    await page.goto(url);
    const main = page.locator('#main-input');
    const rail = page.locator('#left-rail');
    const toggle = page.locator('#btn-toggle-rail');
    const search = page.locator('#lead-search');
    const focusIs = locator => locator.evaluate(el => el === document.activeElement);
    const selection = locator => locator.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd));
    const openPicker = async () => {
      await toggle.focus();
      await page.keyboard.press('Enter');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    };

    const original = await page.locator('.lead-item.active').getAttribute('data-lead-id');
    await main.fill('Private portrait draft');
    await main.press('Shift+Home');
    const selected = await selection(main);
    assert.equal(selected, 'Private portrait draft');
    await page.setViewportSize(landscape);
    assert.ok(await focusIs(main));
    assert.equal(await selection(main), selected);
    await page.setViewportSize(portrait);
    await openPicker();
    assert.ok(await rail.evaluate(el => el.contains(document.activeElement)));
    await page.keyboard.press('Tab');
    assert.ok(await rail.evaluate(el => el.contains(document.activeElement)), 'Tab stays in the open lead picker');

    await search.fill('filter without matching leads');
    await page.keyboard.press('Escape');
    assert.ok(await focusIs(toggle));
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await openPicker();
    assert.equal(await search.inputValue(), 'filter without matching leads');
    await page.locator('#lead-search-clear').click();

    const peer = await context.newPage();
    await peer.setViewportSize(desktop);
    await peer.goto(url);
    try {
      const gear = page.locator('[data-edit-ws]:not([data-edit-ws=""])').first();
      const workspaceId = await gear.getAttribute('data-edit-ws');
      const selector = '[data-edit-ws="' + workspaceId + '"]';
      const group = page.locator('.ws-group').filter({ has: page.locator(selector) });
      const groupName = group.locator('.ws-group-name');
      const originalName = await groupName.textContent();
      const renameFromPeer = async name => {
        await peer.locator(selector).click();
        await peer.locator('#ws-name').fill(name);
        await peer.locator('#btn-save-workspace').click();
        await groupName.getByText(name, { exact: true }).waitFor({ state: 'attached' });
      };
      const recipient = page.locator('.lead-item:not(.active)').first();
      await recipient.focus();
      await renameFromPeer(originalName + ' (edited in another window)');
      assert.ok(await focusIs(recipient), 'a live workspace update preserves the focused lead');

      const workspaceToggle = group.locator('[data-toggle-ws]');
      const expanded = await workspaceToggle.getAttribute('aria-expanded');
      await workspaceToggle.focus();
      await page.keyboard.press('Enter');
      assert.notEqual(await workspaceToggle.getAttribute('aria-expanded'), expanded);
      assert.ok(await focusIs(workspaceToggle));
      await page.keyboard.press('Enter');
      assert.equal(await workspaceToggle.getAttribute('aria-expanded'), expanded);

      await gear.focus();
      await page.keyboard.press('Enter');
      await page.locator('#ws-name').fill('My local edit');
      await renameFromPeer(originalName);
      assert.equal(await page.locator('#ws-name').inputValue(), 'My local edit');
      await page.keyboard.press('Escape');
      assert.ok(await focusIs(gear), 'closing a dialog finds its opener after a peer rebuilds the list');
    } finally {
      await peer.close();
    }

    const spawn = page.locator('#btn-new-lead');
    await spawn.focus();
    await page.keyboard.press('Enter');
    const name = page.locator('#spawn-name');
    await name.fill('Private wizard edit');
    await name.press('Shift+Home');
    await page.setViewportSize(landscape);
    assert.ok(await focusIs(name));
    assert.equal(await selection(name), 'Private wizard edit');
    await page.keyboard.press('Escape');
    assert.ok(await focusIs(spawn), 'closing the wizard returns to its visible button');

    const other = page.locator('.lead-item:not(.active)').first();
    const nextId = await other.getAttribute('data-lead-id');
    // Real hit-testing in short landscape catches a zero-height lead list.
    await other.click();
    await page.waitForFunction(id => document.querySelector('#main-input').dataset.draftKey === 'lead:' + id, nextId);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await openPicker();
    await page.locator('.lead-item[data-lead-id="' + original + '"]').focus();
    await page.keyboard.press('Enter');
    assert.ok(await focusIs(main));
    assert.equal(await main.inputValue(), 'Private portrait draft');
    await page.keyboard.type(' continues');
    assert.equal(await main.inputValue(), 'Private portrait draft continues');
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#main-input').value === 'Private portrait draft continues');

    await page.setViewportSize(desktop);
    await search.fill('landscape filter');
    await search.press('Shift+Home');
    await page.setViewportSize(portrait);
    await rail.waitFor();
    assert.ok(await focusIs(search));
    assert.equal(await selection(search), 'landscape filter');
    await page.locator('#lead-search-clear').click();
    await page.locator('#btn-close-rail').click();
    assert.ok(await focusIs(toggle));

    await page.setViewportSize(desktop);
    // The fresh desktop context has its side pane open. Wait for the media
    // change to restore that preference before interacting with the Board.
    await page.locator('#btn-toggle-side[aria-expanded="true"]').waitFor();
    await page.locator('#side-tab-board').click();
    const board = page.locator('#board-input');
    await board.fill('Side draft through rotation');
    await board.press('Shift+Home');
    await page.setViewportSize(portrait);
    await board.waitFor();
    assert.ok(await focusIs(board));
    assert.equal(await selection(board), 'Side draft through rotation');
    await page.setViewportSize(desktop);
    assert.ok(await focusIs(board));
    assert.equal(await selection(board), 'Side draft through rotation');
  } finally {
    await context.close();
  }
}
