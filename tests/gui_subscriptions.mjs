import assert from 'node:assert/strict';

export async function verifySubscriptionSettings(browser, url) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(url);
    await page.locator('#btn-telogins').click();
    const rows = page.locator('#telogins-accounts-list [data-tl-id]');
    await rows.first().waitFor();
    const order = () => rows.evaluateAll(items => items.map(item => item.dataset.tlId));
    const before = await order();
    assert.ok(before.length >= 2);
    const toggle = rows.first().locator('[data-tl-toggle]');
    const enabled = await toggle.isChecked();
    await page.route('**/api/telogins', async route => {
      const request = route.request();
      if (request.method() === 'POST' && ['reorder', 'toggle'].includes(request.postDataJSON()?.action)) {
        return route.fulfill({ status: 503, json: { error: 'account_settings_not_saved', message: 'Test storage unavailable' } });
      }
      return route.continue();
    });
    async function failedAction(action, click) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && r.request().postDataJSON()?.action === action),
        click(),
      ]);
      assert.equal(response.status(), 503);
      const alert = page.locator('#telogins-account-error').filter({ hasText: 'Test storage unavailable' });
      await alert.waitFor({ timeout: 3000 });
      assert.match(await alert.textContent(), action === 'reorder' ? /account priority/ : /subscription/);
    }
    await failedAction('reorder', () => rows.first().locator('[data-dir="down"]').click());
    assert.deepEqual(await order(), before, 'Rejected priority change keeps the saved order');
    await failedAction('toggle', () => rows.first().locator('.switch-wrap').click());
    assert.equal(await toggle.isChecked(), enabled, 'Rejected account change keeps the saved status');

    const snapshot = async () => (await context.request.get(url + '/api/telogins')).json();
    const initial = await snapshot();
    try {
      const local = initial.byoLocal;
      if (local?.enabled) await page.locator('#byo-local-toggle').uncheck({ force: true });
      await page.locator('#byo-local-url').fill('http://127.0.0.1:11434');
      const [saved] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && r.request().postDataJSON()?.action === 'set_byo_local'),
        page.locator('#btn-save-byo-local').click(),
      ]);
      assert.ok(saved.ok());
      const after = (await snapshot()).byoLocal;
      assert.equal(after.url, 'http://127.0.0.1:11434');
      assert.equal(after.enabled, false, 'Saving a URL preserves the disabled switch');
    } finally {
      const restored = await context.request.post(url + '/api/telogins', { data: { action: 'set_byo_local', ...initial.byoLocal } });
      assert.ok(restored.ok());
    }
  } finally {
    await context.close();
  }
}
