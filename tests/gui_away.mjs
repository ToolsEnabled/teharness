import assert from 'node:assert/strict';
import { join } from 'node:path';
import { assertNoOverlap, withGuiFeatureHub } from './gui-feature-fixture.mjs';

const isAway = request => new URL(request.url()).pathname === '/api/away';

async function countState(page, selector, state) {
  await page.locator(selector).first().waitFor({ state });
}

export async function verifyGuiAway(browser, shotsDir) {
  const now = Date.now();
  const since = new Date(now - 3 * 3600000).toISOString();
  let passed = 0;
  const contexts = [];
  async function pageFor({ theme = 'dark', width = 1440, height = 900, cutoff = since } = {}) {
    const context = await browser.newContext({ viewport: { width, height } });
    contexts.push(context);
    await context.addInitScript(({ theme, cutoff }) => {
      localStorage.setItem('teharness-theme', theme);
      if (cutoff && !sessionStorage.getItem('awayFixtureSeeded')) {
        localStorage.setItem('teharness.away.lastSeen', cutoff);
        sessionStorage.setItem('awayFixtureSeeded', '1');
      }
    }, { theme, cutoff });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    return page;
  }

  async function check(name, verify) {
    await verify();
    passed++;
    console.log(`GUI away: ${name} passed`);
  }

  await withGuiFeatureHub({}, async ({ hub, url, api }) => {
    const state = () => api('/api/state');
    try {
      const initial = await state();
      for (const lead of initial.leads) {
        for (const ask of (lead.asks || []).filter(ask => !ask.resolved)) {
          await api(`/api/leads/${lead.id}/asks/${ask.id}/resolve`, 'POST', { answer: ask.options[0] });
        }
      }
      const [first, second] = initial.leads;
      const injected = 'Release <img src=x onerror=alert(1)>';
      async function rename(id, name) {
        await api(`/api/leads/${id}`, 'PATCH', { name });
      }
      await rename(first.id, 'Build and checks');
      await rename(second.id, 'Release review');

      const events = [
        ['lead_turn_finished', first.id, 'finished'],
        ['lead_turn_finished', first.id, 'finished'],
        ['lead_turn_finished', second.id, 'finished'],
        ['lead_turn_finished', first.id, 'failed'],
        ['lead_model_failover', second.id],
        ['lead_stall_stopped', first.id],
        ['worker_stopped', 'deleted-lead'],
        ['account_limited', second.id],
        ['lead_turn_finished', second.id, 'finished'],
      ];
      for (const [index, [type, leadId, status]] of events.entries()) {
        assert.equal(await hub.store.appendEvent({
          at: new Date(now - (15 - index) * 60000).toISOString(), type, leadId,
          ...(status ? { status } : {}),
        }), true);
      }
      for (const [width, height] of [[1440, 900], [1280, 800], [390, 844]]) {
        for (const theme of ['dark', 'light']) {
          await api('/api/settings', 'POST', { uiTheme: theme });
          const page = await pageFor({ theme, width, height });
          await page.goto(url);
          await countState(page, '#away-panel', 'visible');
          assert.equal(await page.locator('html').getAttribute('data-te-theme'), theme);
          if (shotsDir) await page.screenshot({ path: join(shotsDir, `away-${width}x${height}-${theme}.png`), animations: 'disabled' });
          await check(`layout at ${width}x${height} in ${theme}`, async () => {
            await assertNoOverlap(page, '#away-panel', ['#main-composer', '#side-dock', '.side-chat-window', '.stage-views']);
            await page.locator('#main-input').fill('/');
            await countState(page, '#slash-popover', 'visible');
            await assertNoOverlap(page, '#away-panel', ['#slash-popover']);
            await page.locator('#main-input').press('Escape');
            for (const tab of ['workers', 'offload', 'doctor']) {
              await page.locator(`[data-view="${tab}"]`).click();
              await assertNoOverlap(page, '#away-panel', [`#view-${tab}.active`]);
            }
            if (width < 860) {
              await page.locator('#btn-toggle-side').click();
              await countState(page, '#side-dock', 'visible');
              await countState(page, '#away-panel', 'hidden');
              await page.locator('#btn-close-side').click();
              await countState(page, '#away-panel', 'visible');
            }
          });
          await page.context().close();
        }
      }
      const page = await pageFor();
      await rename(second.id, injected);
      await check('load uses last seen and renders ordered counts, names and at most five events', async () => {
        const called = page.waitForRequest(isAway);
        await page.goto(url);
        assert.equal(new URL((await called).url()).searchParams.get('since'), since);
        await countState(page, '#away-panel', 'visible');
        assert.match(await page.locator('#away-heading').innerText(), /While you were away · 3h/);
        assert.deepEqual(await page.locator('.away-totals li').allTextContents(),
          ['1 turn failed', '1 limit hit', '1 stall stopped', '1 failover', '1 worker stopped', '4 turns finished']);
        assert.equal(await page.locator('.away-leads li').count(), 3);
        assert.match(await page.locator('.away-leads').textContent(), /Build and checks/);
        assert.match(await page.locator('.away-leads').textContent(), /\(removed lead\)/);
        assert.ok((await page.locator('.away-leads').textContent()).includes(injected));
        assert.equal(await page.locator('#away-panel img').count(), 0);
        assert.equal(await page.locator('.away-recent li').count(), 5);
      });
      await check('event opens the matching lead in Chat', async () => {
        await page.locator('[data-view="workers"]').click();
        const confirmation = page.waitForResponse(response => response.url().endsWith(`/api/leads/${second.id}/select`));
        await page.locator('.away-event').first().click();
        assert.equal((await confirmation).status(), 200);
        assert.equal((await state()).activeLeadId, second.id);
        assert.equal(await page.locator('[data-view=chat]').getAttribute('aria-selected'), 'true');
      });
      await check('dismissal suppresses the same window across reload', async () => {
        await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
        await countState(page, '#away-panel', 'hidden');
        await page.addInitScript(cutoff => localStorage.setItem('teharness.away.lastSeen', cutoff), since);
        const response = page.waitForResponse(reply => isAway(reply.request()));
        await page.reload();
        assert.equal((await (await response).json()).totals.turnsFinished, 0);
        await countState(page, '#away-panel', 'hidden');
      });
      await page.context().close();
      await rename(second.id, 'Release review');
      await check('an empty digest does not create a card', async () => {
        const fresh = await pageFor({ cutoff: new Date(now - 1_000).toISOString() });
        const response = fresh.waitForResponse(reply => isAway(reply.request()));
        await fresh.goto(url);
        assert.equal((await (await response).json()).totals.turnsFinished, 0);
        await countState(fresh, '#away-panel', 'hidden');
        await fresh.context().close();
      });
      await check('visible heartbeat, hidden checkpoint and ten-minute return', async () => {
        const fresh = await pageFor({ cutoff: null });
        await fresh.clock.install({ time: new Date(now - 36 * 60_000) });
        await fresh.addInitScript(() => {
          let hidden = false;
          Object.defineProperty(document, 'hidden', { get: () => hidden });
          window.fixtureVisibility = (next) => {
            hidden = next;
            document.dispatchEvent(new Event('visibilitychange'));
          };
        });
        let requests = 0;
        fresh.on('request', request => { if (isAway(request)) requests++; });
        await fresh.goto(url);
        const saved = () => fresh.evaluate(() => Date.parse(localStorage.getItem('teharness.away.lastSeen')));
        const started = await saved();
        await fresh.clock.fastForward(61_000);
        assert.ok(await saved() >= started + 60_000);
        await fresh.evaluate(() => window.fixtureVisibility(true));
        const hidden = await saved();
        await fresh.clock.fastForward(9 * 60_000);
        assert.equal(await saved(), hidden);
        await fresh.evaluate(() => window.fixtureVisibility(false));
        assert.equal(requests, 0);
        await fresh.evaluate(() => window.fixtureVisibility(true));
        const longHidden = await saved();
        await fresh.clock.fastForward(11 * 60_000);
        const request = fresh.waitForRequest(isAway);
        await fresh.evaluate(() => window.fixtureVisibility(false));
        assert.equal(Date.parse(new URL((await request).url()).searchParams.get('since')), longHidden);
        await countState(fresh, '#away-panel', 'visible');
        await fresh.clock.fastForward(1_500);
        const previous = await saved();
        await fresh.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
        assert.ok(await saved() > previous);
        await fresh.context().close();
      });
      await check('a pending or rejected digest never blocks GUI rendering', async () => {
        const fresh = await pageFor();
        let unblock;
        const held = new Promise(resolve => { unblock = resolve; });
        let requested;
        const arrived = new Promise(resolve => { requested = resolve; });
        await fresh.route('**/api/away?*', async route => {
          requested();
          await held;
          await route.fulfill({ status: 400, json: { error: 'invalid_since' } });
        });
        await fresh.goto(url);
        await arrived;
        await countState(fresh, '#main-composer', 'visible');
        await fresh.locator('#main-input').fill('The composer keeps working');
        await countState(fresh, '#away-panel', 'hidden');
        const response = fresh.waitForResponse(reply => isAway(reply.request()));
        unblock();
        assert.equal((await response).status(), 400);
        await countState(fresh, '#away-panel', 'hidden');
        assert.equal(await fresh.locator('#main-input').inputValue(), 'The composer keeps working');
        await fresh.context().close();
      });
    } finally {
      await Promise.all(contexts.map(context => context.close()));
    }
  });
  console.log(`GUI away: ${passed} passed, 0 failed`);
  return passed;
}
