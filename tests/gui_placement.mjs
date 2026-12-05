import assert from 'node:assert/strict';

export async function verifyPlacementPresentation(browser, url) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const snapshot = await (await context.request.get(url + '/api/state')).json();
    const lead = snapshot.leads.find(item => item.id === snapshot.activeLeadId);
    const placements = ['Preview', 'local', 'remote', 'frontier', 'teci-api', 'teci'];
    lead.workers = placements.map(placement => ({
      id: 'worker-' + placement, name: placement + ' worker', placement, status: 'done',
      computerName: placement === 'remote' ? 'Build computer' : 'This computer', logs: [], checks: [], nodes: 8,
    }));
    snapshot.execMode = 'preview';
    snapshot.teciApiEnabled = false;
    snapshot.telogins.teciApi.enabled = false;
    snapshot.offloadPolicy.mode = 'local-only';
    snapshot.offloadPolicy.metrics.dollarsSavedToday = 0;
    snapshot.snapshotVersion = { instance: 'placement-test', sequence: 1 };
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() { super(); window.placementStream = this; }
        close() {}
      };
    });
    await page.route(url + '/api/state', route => route.fulfill({ json: snapshot }));
    await page.goto(url);
    await page.waitForFunction(() => Boolean(window.placementStream));
    const deliver = async () => {
      snapshot.snapshotVersion.sequence++;
      await page.evaluate(frame => {
        window.placementStream.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(frame) }));
      }, snapshot);
    };

    const workersTab = page.locator('.tab-btn[data-view="workers"]');
    const offloadTab = page.locator('.tab-btn[data-view="offload"]');
    const workers = page.locator('#view-workers');
    const hosted = workers.locator('#btn-dispatch-teci-api');
    const badge = placement => workers.locator('[data-worker-key="worker-' + placement + '"] .worker-badge');
    const inspector = workers.locator('#worker-inspector .worker-badge');
    const offload = page.locator('#view-offload');
    const direct = offload.locator('#btn-dispatch-frontier');
    const hostedOffload = offload.locator('#btn-dispatch-teci');
    const routing = offload.locator('.kpi-card').filter({ hasText: 'Routing & Endpoint' }).locator('.kpi-val');
    await workersTab.click();
    await workers.getByRole('button', { name: '+ Dispatch Local Worker', exact: true }).waitFor();
    assert.equal(await hosted.count(), 0);
    const dispatchPath = url + '/api/leads/' + lead.id + '/dispatch-worker';
    await page.route(dispatchPath, route => route.fulfill({ json: { worker: { preview: true } } }));
    async function dispatch(button) {
      const sent = page.waitForRequest(request => request.url() === dispatchPath && request.method() === 'POST');
      await button.click();
      return (await sent).postDataJSON();
    }
    const local = await dispatch(workers.locator('#btn-dispatch-local'));
    assert.deepEqual(local, {
      kind: 'local',
      computerId: await workers.locator('#worker-computer').inputValue(),
      folder: await workers.locator('#worker-folder').inputValue(),
    });
    const labels = ['Preview only', 'Local', 'Remote', 'Frontier', 'TECI API', 'TECI 8n'];
    for (const [i, placement] of placements.entries()) {
      await badge(placement).click();
      assert.equal(await badge(placement).textContent(), labels[i]);
      assert.equal(await inspector.textContent(), labels[i]);
    }
    await badge('local').click();
    lead.workers[1].placement = 'remote';
    lead.workers[1].computerName = 'Second computer';
    await deliver();
    await inspector.filter({ hasText: /^Remote$/ }).waitFor();
    assert.equal(await badge('local').textContent(), 'Remote');

    await offloadTab.click();
    assert.equal(await routing.innerText(), 'Local Preview');
    assert.equal(await offload.locator('[data-pol]').count(), 0);
    assert.equal(await direct.count(), 0);
    assert.equal(await hostedOffload.count(), 0);
    snapshot.execMode = 'live-cli';
    snapshot.teciApiEnabled = snapshot.telogins.teciApi.enabled = true;
    snapshot.offloadPolicy.mode = 'teci-api';
    for (const [reachable, expected] of [[true, 'TECI API Live'], [false, 'TECI API Offline'], [null, 'TECI API Opt-In']]) {
      snapshot.telemetry.teciApiReachable = reachable;
      await deliver();
      await routing.filter({ hasText: expected }).waitFor();
    }
    assert.deepEqual(await dispatch(direct), { kind: 'frontier' });
    assert.deepEqual(await dispatch(hostedOffload), { kind: 'teci' });
    await workersTab.click();
    await hosted.waitFor();
    assert.deepEqual(await dispatch(hosted), { kind: 'teci-api' });
    snapshot.offloadPolicy.mode = 'frontier-only';
    await deliver();
    await hosted.waitFor({ state: 'detached' });
    await offloadTab.click();
    await direct.waitFor();
    assert.equal(await hostedOffload.count(), 0);

    await page.setViewportSize({ width: 390, height: 844 });
    const toggle = page.locator('#btn-toggle-side');
    if (await page.locator('#side-dock').evaluate(dock => dock.inert)) await toggle.click();
    const close = page.getByRole('button', { name: 'Close Side Chat and Board' });
    assert.equal(await close.innerText(), '×');
    await close.press('Enter');
    assert.ok(await toggle.evaluate(button => button === document.activeElement));
    assert.ok(await page.locator('#side-dock').evaluate(dock => dock.inert));
  } finally {
    await context.close();
  }
}
