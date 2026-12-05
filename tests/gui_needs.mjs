import assert from 'node:assert/strict';
import { join } from 'node:path';
import { assertNoOverlap, withGuiFeatureHub } from './gui-feature-fixture.mjs';

export async function verifyGuiNeeds(browser, shotsDir) {
  await withGuiFeatureHub({}, async ({ url, api }) => {
    // Reset creates and persists the normal Preview Ask through the real hub.
    await api('/api/settings', 'POST', { resetDemo: true, execMode: 'preview' });
    const state = await api('/api/state');
    const lead = state.leads.find(row => row.asks?.some(ask => !ask.resolved));
    assert.ok(lead, 'the Preview hub produced a real Ask');
    const ask = lead.asks.find(row => !row.resolved);
    const other = state.leads.find(row => row.id !== lead.id);
    assert.ok(other, 'exercise navigation from another lead');
    const contexts = [];
    let layouts = 0;
    try {
      for (const [width, height] of [[1440, 900], [390, 844]]) {
        for (const theme of ['dark', 'light']) {
          await api('/api/settings', 'POST', { uiTheme: theme, activeLeadId: other.id });
          const context = await browser.newContext({ viewport: { width, height } });
          contexts.push(context);
          const page = await context.newPage();
          await page.goto(url);
          await page.waitForFunction(value => document.documentElement.dataset.teTheme === value, theme);
          const chip = page.locator('#btn-needs');
          await chip.waitFor({ state: 'visible' });
          assert.equal(await page.locator('.lead-item.active').getAttribute('data-lead-id'), other.id);
          assert.equal(await chip.textContent(), 'Needs you · 1');
          assert.equal(await page.title(), '(1) TEHarness');
          assert.equal(await page.locator('link[rel=icon]').getAttribute('href'), '/assets/brand-icon-needs.svg');
          await assertNoOverlap(page, '#btn-needs', ['#btn-toggle-side', '#btn-fork-lead', '.stage-tabs', '#stage-lead-title']);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
          await chip.click();
          await page.locator('#needs-panel').waitFor({ state: 'visible' });
          assert.match(await page.locator('#needs-list button').textContent(), /Worker Ask/);
          if (shotsDir) await page.screenshot({ path: join(shotsDir, `needs-${width}x${height}-${theme}-one.png`) });
          await page.locator('#needs-list button').click();
          await page.locator(`.lead-item.active[data-lead-id="${lead.id}"]`).waitFor({ state: 'attached' });
          assert.equal(await page.locator('#ask-banner').getAttribute('data-ask-id'), ask.id);
          if (width === 1440) {
            const branch = page.locator('#stage-branch');
            assert.equal(await branch.textContent(), 'feat/place-worker-v1');
            assert.ok(await branch.evaluate(element => element.scrollWidth <= element.clientWidth + 1),
              'the Needs you chip must leave room for the branch name');
          }
          // The shortcut is checked separately from the opening click.
          await page.locator('#btn-needs').focus();
          await page.keyboard.press('Alt+n');
          assert.ok(await page.evaluate(() => document.activeElement.closest('#ask-banner')));
          await context.close();
          layouts++;
        }
      }

      const resolver = await browser.newContext();
      contexts.push(resolver);
      const page = await resolver.newPage();
      await page.goto(url);
      const background = await resolver.newPage();
      await background.goto(url);
      await background.waitForFunction(() => document.title === '(1) TEHarness');
      await background.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
      await page.locator('#btn-needs').click();
      await page.locator('#needs-list button').click();
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === `/api/leads/${lead.id}/asks/${ask.id}/resolve`),
        page.locator('#ask-banner button').first().click(),
      ]);
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).ask.resolved, true);
      await page.locator('#btn-needs').waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.title === 'TEHarness — Multi-Lead GUI');
      assert.equal(await page.locator('link[rel=icon]').getAttribute('href'), '/assets/brand-icon.svg');
      await background.waitForFunction(() => document.title === 'TEHarness — Multi-Lead GUI');
      assert.equal(await background.locator('link[rel=icon]').getAttribute('href'), '/assets/brand-icon.svg');

      for (const [width, height] of [[1440, 900], [390, 844]]) {
        for (const theme of ['dark', 'light']) {
          await api('/api/settings', 'POST', { uiTheme: theme });
          const context = await browser.newContext({ viewport: { width, height } });
          contexts.push(context);
          const idle = await context.newPage();
          await idle.goto(url);
          await idle.locator('.lead-item.active').waitFor({ state: 'attached' });
          await idle.waitForFunction(value => document.documentElement.dataset.teTheme === value, theme);
          assert.equal(await idle.title(), 'TEHarness — Multi-Lead GUI');
          assert.equal(await idle.locator('#btn-needs').isHidden(), true);
          assert.equal(await idle.locator('link[rel=icon]').getAttribute('href'), '/assets/brand-icon.svg');
          if (shotsDir) await idle.screenshot({ path: join(shotsDir, `needs-${width}x${height}-${theme}-none.png`) });
          await context.close();
          layouts++;
        }
      }
      console.log(`GUI Needs you: ${layouts} layouts and Ask resolution passed`);
    } finally {
      for (const context of contexts) await context.close();
    }
  });
}
