import assert from 'node:assert/strict';

// Exercise queue-aware clients even when the host running the screenshot
// suite predates queued admissions. Use its real GUI with bounded FIFO frames.
export async function verifyQueuedPrompts(browser, url) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const snapshot = await (await context.request.get(url + '/api/state')).json();
    const [main, side] = snapshot.leads;
    snapshot.activeLeadId = main.id;
    snapshot.sideLeadIds = [side.id];
    snapshot.sideChatsExplicit = true;
    snapshot.snapshotVersion = { instance: 'gui-queue-fixture', sequence: 1 };
    let seq = 1;
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() { super(); window.fixtureQueueStream = this; }
        close() {}
      };
    });
    await page.route(url + '/api/state', route => route.fulfill({ json: snapshot }));
    await page.goto(url);
    await page.waitForFunction(() => Boolean(window.fixtureQueueStream));
    const mainQueue = page.locator('#chat-queue');
    const sideQueue = page.locator('.side-chat-window .lead-queue');
    assert.equal(await mainQueue.isVisible(), false);
    assert.equal(await sideQueue.isVisible(), false);
    const deliver = async () => {
      snapshot.snapshotVersion.sequence = ++seq;
      await page.evaluate(frame => window.fixtureQueueStream.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(frame) })), snapshot);
    };
    const queued = { ok: true, leadId: side.id, queued: true, queueId: 'queue-a', position: 4 };
    await page.route(url + '/api/leads/' + main.id + '/message', route => route.fulfill({ status: 202, json: queued }));
    const input = page.locator('#main-input');
    await input.fill('First follow-up');
    await input.press('Enter');
    await page.locator('#toast').filter({ hasText: `Queued for ${side.name} · position 4` }).waitFor();
    main.queue = { count: 1, previews: [{ id: 'main-a', preview: 'First main follow-up' }] };
    side.queue = { count: 4, previews: ['First side follow-up', 'Draw <table>', 'Third note'].map((preview, i) =>
      ({ id: 'side-' + i, preview, statusLine: i === 0 ? 'Waiting for CPU capacity' : undefined })) };
    await deliver();
    await mainQueue.locator('li').filter({ hasText: 'First main follow-up' }).waitFor();
    await sideQueue.locator('summary').click();
    assert.deepEqual(await sideQueue.locator('li').allTextContents(), [
      'First side follow-up — Waiting for CPU capacity', 'Draw <table>', 'Third note', '1 more queued',
    ]);
    const sideInput = page.locator('.side-win-input[data-lead-id]');
    await sideInput.fill('My next unsent draft');
    side.queue.previews[0].preview = 'Changed preview, same count';
    await deliver();
    await sideQueue.locator('summary').filter({ hasText: 'Changed preview, same count' }).waitFor();
    assert.equal(await sideInput.inputValue(), 'My next unsent draft');
    assert.ok(await sideInput.evaluate(el => el === document.activeElement));
    main.queue = side.queue = { count: 0, previews: [] };
    await deliver();
    await mainQueue.waitFor({ state: 'hidden' });
    await sideQueue.waitFor({ state: 'hidden' });
    queued.replayed = true;
    await input.fill('Retry an already accepted follow-up');
    await input.press('Enter');
    await page.locator('#toast').filter({ hasText: 'Message already accepted by ' + side.name }).waitFor();
    assert.equal(await sideQueue.isVisible(), false, 'replaying an old receipt never resurrects a drained queue');

    snapshot.targetedLeadStop = true;
    for (const lead of [main, side]) {
      lead.status = 'ready';
      lead.parkedTurns = [{ replyId: 'parked-' + lead.id }];
      lead.queue = { count: 2, previews: [{ preview: 'Waiting turn' }, { preview: 'Independent follow-up' }] };
    }
    await deliver();
    for (const [lead, button, queue] of [
      [main, page.locator('#btn-stop-lead'), mainQueue],
      [side, page.locator(`[data-stop-side="${side.id}"]`), sideQueue],
    ]) {
      const path = url + '/api/leads/' + lead.id + '/interrupt';
      await page.route(path, route => route.fulfill({ json: { ok: true, interrupted: true } }));
      await button.waitFor({ state: 'visible' });
      assert.equal(await button.getAttribute('aria-label'), 'Stop waiting turn');
      const sent = page.waitForRequest(request => request.url() === path);
      await button.click();
      assert.deepEqual((await sent).postDataJSON(), { assistantMessageId: lead.parkedTurns[0].replyId });
      delete lead.parkedTurns;
      lead.queue = { count: 1, previews: [{ preview: 'Independent follow-up' }] };
      await deliver();
      await button.waitFor({ state: 'hidden' });
      const pending = lead === main ? queue.locator('li') : queue.locator('summary');
      await pending.filter({ hasText: 'Independent follow-up' }).waitFor();
    }
  } finally {
    await context.close();
  }
}
