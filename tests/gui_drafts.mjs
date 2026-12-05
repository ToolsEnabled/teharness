import { resetPreview } from './gui_reset.mjs';
import assert from 'node:assert/strict';

// The browser supplies the error text. Observe a new visible failure after
// the actual request is lost, then let each caller verify the retained draft.
async function submitWithoutReply(page, input, url) {
  const toast = page.locator('#toast');
  await toast.waitFor({ state: 'hidden' });
  await toast.evaluate(element => {
    const observed = { text: '' };
    observed.observer = new MutationObserver(() => {
      if (!element.classList.contains('hidden')) observed.text = element.textContent.trim();
    });
    observed.observer.observe(element, { attributes: true, childList: true, subtree: true });
    window.failedSendToast = observed;
  });
  try {
    const lost = page.waitForEvent('requestfailed', request => request.url() === url);
    await input.press('Enter');
    await lost;
    await page.waitForFunction(() => window.failedSendToast?.text);
  } finally {
    await page.evaluate(() => {
      window.failedSendToast?.observer.disconnect();
      delete window.failedSendToast;
    });
  }
}

async function verifyBoardRetry(page, url, slash) {
  const text = slash ? 'Recovered slash Board note' : 'Recovered Board form note';
  const input = page.locator(slash ? '#main-input' : '#board-input');
  const value = slash ? '/board ' + text : text;
  await page.locator('#side-tab-board').click();
  let original;
  await page.route('**/api/board', async route => {
    original = route.request().postDataJSON();
    assert.equal((await route.fetch()).status(), 201);
    await route.abort('failed');
  });
  await input.fill(value);
  await submitWithoutReply(page, input, url + '/api/board');
  assert.equal(await input.inputValue(), value);
  await page.unroute('**/api/board');
  await page.reload();
  await page.locator('.lead-item.active').waitFor();
  await page.locator('#side-tab-board').click();
  assert.equal(await input.inputValue(), value);
  const post = () => page.waitForResponse(r => r.url() === url + '/api/board' && r.request().method() === 'POST');
  const retry = post();
  await input.press('Enter');
  const ack = await retry;
  assert.deepEqual(ack.request().postDataJSON(), original);
  assert.equal(ack.status(), 200);
  assert.equal((await ack.json()).replayed, true);
  await page.waitForFunction(selector => document.querySelector(selector).value === '', slash ? '#main-input' : '#board-input');
  await input.fill(value);
  const repeat = post();
  await input.press('Enter');
  const deliberate = await repeat;
  assert.equal(deliberate.status(), 201);
  assert.notEqual(deliberate.request().postDataJSON().requestId, original.requestId);
  const entries = (await (await page.request.get(url + '/api/board')).json()).entries.filter(e => e.text === text);
  assert.equal(new Set(entries.map(e => e.id)).size, 2);
}

function gate() {
  let open;
  const wait = new Promise((resolve) => { open = resolve; });
  return { wait, open };
}

async function verifySelectionReload(page, peer, url) {
  const original = await page.locator('.lead-item.active').getAttribute('data-lead-id');
  const [earlier, latest] = await page.locator('.lead-item:not(.active)').evaluateAll(rows => rows.map(row => row.dataset.leadId));
  const endpoint = id => url + '/api/leads/' + id + '/select';
  const row = (tab, id) => tab.locator(`.lead-item[data-lead-id="${id}"]`);
  const pick = async id => {
    await page.locator('#btn-toggle-rail').click();
    await row(page, id).focus();
    await page.keyboard.press('Enter');
  };
  const selected = (tab, id) => tab.locator(`.lead-item.active[data-lead-id="${id}"]`).waitFor({ state: 'attached' });
  const input = page.locator('#main-input');
  const arrived = gate(), release = gate();
  let headers;
  await page.route(endpoint(earlier), async route => {
    headers = await route.request().allHeaders();
    arrived.open();
    await release.wait;
    await route.abort().catch(() => {});
  });
  const desktop = page.viewportSize();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await pick(earlier);
    await arrived.wait;
    await pick(latest);
    await input.fill('Draft for my last selection before reload');
    await page.reload();
    await selected(page, latest);
    await page.waitForFunction(async id => (await (await fetch('/api/state')).json()).activeLeadId === id, latest, { polling: 100 });
    assert.equal(await input.inputValue(), 'Draft for my last selection before reload');
    // Deliver the pre-reload POST after its successor. It must yield to the
    // later click, even when both requests reach the hub on different sockets.
    const late = await page.request.post(endpoint(earlier), { headers: {
      'x-teharness-selection-id': headers['x-teharness-selection-id'],
      'x-teharness-selection-order': headers['x-teharness-selection-order'],
    } });
    assert.equal((await late.json()).superseded, true);
    assert.equal((await (await page.request.get(url + '/api/state')).json()).activeLeadId, latest);
  } finally {
    release.open();
    await page.unroute(endpoint(earlier));
  }
  // A lost response leaves delivery uncertain. A peer's later selection must
  // remain authoritative when this window reopens.
  await page.route(endpoint(earlier), async route => {
    headers = await route.request().allHeaders();
    await route.abort('failed');
  });
  const failed = page.waitForEvent('requestfailed', req => req.url() === endpoint(earlier));
  await pick(earlier);
  await failed;
  await selected(page, latest);
  await page.unroute(endpoint(earlier));
  const peerAck = peer.waitForResponse(r => r.url() === endpoint(original));
  await row(peer, original).locator('.lead-name').click();
  assert.ok((await peerAck).ok());
  await selected(page, original);
  await page.reload();
  await selected(page, original);
  await page.waitForFunction(() => !sessionStorage.getItem('teharness-pending-selection'));
  assert.equal(await input.inputValue(), '');
  const afterPeer = await page.request.post(endpoint(earlier), { headers: {
    'x-teharness-selection-id': headers['x-teharness-selection-id'],
    'x-teharness-selection-order': headers['x-teharness-selection-order'],
  } });
  assert.equal((await afterPeer.json()).superseded, true);
  assert.equal((await (await page.request.get(url + '/api/state')).json()).activeLeadId, original);
  await page.setViewportSize(desktop);
}

async function verifyStopOrdering(page, peer, url) {
  const id = await page.locator('.lead-item.active').getAttribute('data-lead-id');
  const messageUrl = url + '/api/leads/' + id + '/message';
  const stopUrl = url + '/api/leads/' + id + '/interrupt';
  const input = page.locator('#main-input');
  const stop = page.locator('#btn-stop-lead');
  const first = 'Stop this submitted preview turn';
  const next = 'My new turn after pressing Stop';
  const messageArrived = gate(), allowMessage = gate(), stopArrived = gate(), allowStop = gate();
  const admittedOrder = [];
  let requestId;
  await page.route(messageUrl, async route => {
    const text = route.request().postDataJSON().text;
    if (text === first) { requestId = route.request().postDataJSON().requestId; messageArrived.open(); await allowMessage.wait; }
    admittedOrder.push(text);
    await route.continue();
  });
  await page.route(stopUrl, async route => {
    assert.equal(route.request().postDataJSON().submittedRequestId, requestId);
    stopArrived.open();
    await allowStop.wait;
    admittedOrder.push('stop');
    await route.continue();
  });
  try {
    const idle = await page.request.post(stopUrl);
    assert.ok(idle.ok());
    await stop.waitFor({ state: 'hidden' });
    await input.fill(first);
    await input.press('Enter');
    await messageArrived.wait;
    assert.equal(await stop.getAttribute('title'), 'Stop the prompt being submitted');
    assert.equal(await peer.locator('#btn-stop-lead').isVisible(), false);
    await stop.click();
    assert.equal(await stop.isDisabled(), true);
    const stopSent = page.waitForRequest(r => r.url() === stopUrl);
    const stopped = page.waitForResponse(r => r.url() === stopUrl);
    const nextMessage = page.waitForResponse(r => r.url() === messageUrl && r.request().postDataJSON().text === next);
    stopped.catch(() => {});
    nextMessage.catch(() => {});
    const composeNext = (async () => {
      await page.waitForFunction(() => document.querySelector('#main-input').value === '');
      await input.fill(next);
      await input.press('Enter');
    })();
    allowMessage.open();
    await Promise.all([stopSent, stopArrived.wait, composeNext]);
    allowStop.open();
    const outcome = await (await stopped).json();
    // The preview may finish naturally while this test deliberately holds
    // Stop. Its receipt must still precede admission of the next user turn.
    assert.equal(outcome.lead.messages.filter(m => m.role === 'user').at(-1).text, first);
    assert.equal(outcome.lead.status, 'ready');
    assert.equal(outcome.lead.messages.at(-1).streaming, false);
    assert.ok((await nextMessage).ok());
    assert.deepEqual(admittedOrder, [first, 'stop', next]);
    const final = await (await page.request.get(url + '/api/leads/' + id)).json();
    assert.equal(final.lead.messages.filter(m => m.role === 'user').at(-1).text, next);
  } finally {
    allowMessage.open();
    allowStop.open();
    await page.unroute(messageUrl);
    await page.unroute(stopUrl);
  }
  assert.ok((await page.request.post(stopUrl)).ok());
}

async function verifyRapidSelection(page, url) {
  const row = id => page.locator(`.lead-item[data-lead-id="${id}"] .lead-name`);
  const selectionUrl = id => `${url}/api/leads/${id}/select`;
  const original = await page.locator('.lead-item.active').getAttribute('data-lead-id');
  const [earlier, latest] = await page.locator('.lead-item:not(.active)').evaluateAll(rows => rows.map(el => el.dataset.leadId));
  const arrived = gate(), release = gate();
  await page.route(selectionUrl(earlier), async route => {
    arrived.open();
    await release.wait;
    await route.continue();
  });
  try {
    const first = page.waitForResponse(r => r.url() === selectionUrl(earlier));
    await row(earlier).click();
    await arrived.wait;
    const sent = page.waitForResponse(r => r.url() === selectionUrl(latest));
    await row(latest).click();
    const input = page.locator('#main-input');
    const draft = 'Draft for my final recipient';
    await input.fill(draft);
    assert.equal(await input.getAttribute('data-draft-key'), 'lead:' + latest);
    release.open();
    assert.ok((await first).ok());
    assert.ok((await sent).ok());
    const state = await (await page.request.get(url + '/api/state')).json();
    assert.equal(state.activeLeadId, latest, 'a delayed outgoing request cannot revert a later click');
    await page.reload();
    await page.locator(`.lead-item.active[data-lead-id="${latest}"]`).waitFor();
    assert.equal(await input.inputValue(), draft);
    const reply = page.waitForResponse(r => r.url() === `${url}/api/leads/${latest}/message`);
    await input.press('Enter');
    assert.ok((await reply).ok());
  } finally {
    release.open();
    await page.unroute(selectionUrl(earlier));
  }
  const restored = page.waitForResponse(r => r.url() === selectionUrl(original));
  await row(original).click();
  assert.ok((await restored).ok());
}

async function pressAtCenter(page, control) {
  await control.hover();
  await page.mouse.down();
}

async function verifyLiveLeadClick(page, url) {
  const original = await page.locator('.lead-item.active').getAttribute('data-lead-id');
  const target = await page.locator('.lead-item:not(.active)').first().getAttribute('data-lead-id');
  const label = id => page.locator(`.lead-item[data-lead-id="${id}"] .lead-name`);
  const name = await label(original).textContent();
  const rename = async value => {
    const ack = await page.request.patch(url + '/api/leads/' + original, { data: { name: value } });
    assert.ok(ack.ok());
    await page.waitForFunction(text => document.querySelector('#stage-lead-title').textContent === text, value);
  };
  // A second client changes a lead while the first client is pressing a row.
  // Releasing outside the row cancels. Releasing on it selects exactly once.
  const selections = [];
  const collect = req => {
    if (req.method() === 'POST' && req.url().endsWith('/select')) selections.push(req.url());
  };
  page.on('request', collect);
  try {
    await pressAtCenter(page, label(target));
    await rename(name + ' (updated)');
    await page.mouse.move(0, 0);
    await page.mouse.up();
    await label(original).filter({ hasText: name + ' (updated)' }).waitFor();
    assert.equal(await page.locator('.lead-item.active').getAttribute('data-lead-id'), original);
    await pressAtCenter(page, label(target));
    await rename(name);
    const selectedUrl = url + '/api/leads/' + target + '/select';
    const [ack] = await Promise.all([page.waitForResponse(r => r.url() === selectedUrl), page.mouse.up()]);
    assert.ok(ack.ok());
    await page.locator(`.lead-item.active[data-lead-id="${target}"]`).waitFor();
    assert.equal((await (await page.request.get(url + '/api/state')).json()).activeLeadId, target);
    assert.deepEqual(selections, [selectedUrl]);
  } finally {
    page.off('request', collect);
  }
  const restored = page.waitForResponse(r => r.url() === url + '/api/leads/' + original + '/select');
  await label(original).click();
  assert.ok((await restored).ok());
}

async function verifyRemovedLeadControls(page, url) {
  const original = await page.locator('.lead-item.active').getAttribute('data-lead-id');
  const folders = url + '/api/workspaces';
  const created = await page.request.post(folders, { data: { name: 'Peer folder', path: '~/fixture/pressed-folder' } });
  assert.ok(created.ok());
  const workspaceId = (await created.json()).workspace.id;
  const spawned = await page.request.post(url + '/api/leads', { data: { name: 'Peer lead', workspaceId } });
  assert.ok(spawned.ok());
  const leadId = (await spawned.json()).lead.id;
  assert.ok((await page.request.post(url + '/api/leads/' + original + '/select')).ok());
  await page.locator(`.lead-item.active[data-lead-id="${original}"]`).waitFor();

  const lead = page.locator(`.lead-item[data-lead-id="${leadId}"] .lead-name`);
  await pressAtCenter(page, lead);
  assert.ok((await page.request.delete(url + '/api/leads/' + leadId)).ok());
  await lead.waitFor({ state: 'detached' });
  await page.mouse.up();
  assert.equal(await page.locator('.lead-item.active').getAttribute('data-lead-id'), original);

  const edit = page.locator(`[data-edit-ws="${workspaceId}"]`);
  await pressAtCenter(page, edit);
  assert.ok((await page.request.post(folders, { data: { action: 'remove', id: workspaceId } })).ok());
  await edit.waitFor({ state: 'detached' });
  await page.mouse.up();
  assert.equal(await page.locator('#workspace-backdrop').isVisible(), false, 'releasing a removed editor must not open Add Workspace');
}

async function waitForPreviewIdle(request, url, leadId) {
  const deadline = Date.now() + 8000;
  while (true) {
    const snapshot = await request.get(url + '/api/state');
    assert.equal(snapshot.status(), 200);
    const { leads } = await snapshot.json();
    const targets = leadId ? leads.filter(lead => lead.id === leadId) : leads;
    assert.ok(targets.length, 'preview lead is present');
    if (targets.every(lead => lead.status !== 'working'
      && !lead.queue?.count && !lead.messages.some(message => message.streaming))) return;
    assert.ok(Date.now() < deadline, 'preview work did not settle before the next action');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function verifyLostMessageReply(page, main, url) {
  const messageRoute = '**/api/leads/*/message';
  const leadId = await page.locator('.lead-item.active').getAttribute('data-lead-id');
  const path = '/api/leads/' + leadId + '/message';
  const acceptedReceipt = async response => {
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(response.status(), body.queued ? 202 : 200);
    const ticket = body.queued ? body.queueId : body.userMsg?.id;
    assert.ok(ticket);
    return { ticket, body, status: response.status() };
  };
  const loseReply = async text => {
    await waitForPreviewIdle(page.request, url, leadId);
    let accepted;
    await page.route(messageRoute, async route => {
      accepted = { id: route.request().postDataJSON().requestId, ...await acceptedReceipt(await route.fetch()) };
      await route.abort('failed');
    });
    await main.fill(text);
    await submitWithoutReply(page, main, url + path);
    assert.equal(await main.inputValue(), text, 'the unacknowledged draft is retained');
    await page.unroute(messageRoute);
    assert.ok(accepted, 'the server accepted the request before the reply was lost');
    return accepted;
  };
  const retry = async () => {
    const sent = page.waitForResponse(response => response.url() === url + path && response.request().method() === 'POST');
    await main.press('Enter');
    const ack = await sent;
    return { id: ack.request().postDataJSON().requestId, ...await acceptedReceipt(ack) };
  };
  const text = 'A browser send with a lost acknowledgement';
  const originalReceipt = await loseReply(text);
  await page.reload();
  await page.locator('.lead-item.active').waitFor();
  assert.equal(await main.inputValue(), text);
  const same = await retry();
  assert.equal(same.id, originalReceipt.id);
  assert.equal(same.ticket, originalReceipt.ticket);
  assert.equal(same.status, originalReceipt.status);
  assert.equal(same.body.replayed, true);
  await page.waitForFunction(() => document.querySelector('#main-input').value === '');
  await main.waitFor({ state: 'visible' });
  const original = 'An accepted draft before editing';
  const beforeEdit = await loseReply(original);
  const edited = original + ' with new text';
  await main.fill(edited);
  await waitForPreviewIdle(page.request, url, leadId);
  const newSend = await retry();
  assert.notEqual(newSend.id, beforeEdit.id);
  assert.notEqual(newSend.ticket, beforeEdit.ticket);
  await page.waitForFunction(() => document.querySelector('#main-input').value === '');
  const expected = [text, original, edited];
  const readState = () => page.request.get(url + '/api/state').then(r => r.json());
  const authoredText = state => state.leads.flatMap(l => l.messages.filter(m => m.role === 'user').map(m => m.text));
  const queueCounts = state => state.leads.map(l => [l.id, l.queue?.count || 0]);
  const deadline = Date.now() + 8000;
  let state = await readState();
  // State contains a queue summary. Fetch full text and repeat the sample if
  // a turn drains between the two reads.
  while (true) {
    const before = state;
    const queues = await Promise.all(before.leads.filter(l => l.queue?.count).map(async l => {
      const response = await page.request.get(url + '/api/leads/' + encodeURIComponent(l.id) + '/queue');
      assert.equal(response.status(), 200);
      return (await response.json()).items.map(item => item.text);
    }));
    state = await readState();
    if (JSON.stringify(queueCounts(state)) === JSON.stringify(queueCounts(before))
        && JSON.stringify(authoredText(state)) === JSON.stringify(authoredText(before))) {
      const presentNow = [...authoredText(state), ...queues.flat()];
      for (const value of expected) assert.equal(presentNow.filter(s => s === value).length, 1);
      break;
    }
    assert.ok(Date.now() < deadline, 'the preview queue sample must settle');
  }
  while (Date.now() < deadline) {
    const lead = state.leads.find(l => l.id === leadId);
    const authoredNow = authoredText(state);
    const drained = lead?.queue?.count === 0 && lead?.status === 'ready'
      && expected.every(value => authoredNow.includes(value));
    if (drained) break;
    await page.waitForTimeout(100);
    state = await readState();
  }
  const lead = state.leads.find(l => l.id === leadId);
  assert.equal(lead?.queue?.count, 0, 'queued follow-ups must drain cleanly');
  const authored = authoredText(state);
  for (const value of expected) assert.equal(authored.filter(s => s === value).length, 1);
}

async function verifyRapidPins(page, peer, url) {
  const side = page.locator('.side-win-input[data-lead-id]').first();
  const picker = page.locator('#pin-lead-select');
  const initial = await side.getAttribute('data-lead-id');
  const originalMain = await page.locator('.lead-item.active').getAttribute('data-lead-id');
  const [earlier, latest] = await picker.locator('option').evaluateAll(options => options.map(o => o.value).filter(Boolean));
  const path = url + '/api/settings';
  const pin = req => req.method() === 'POST' && req.postDataJSON()?.sideLeadIds;
  const accepted = id => page.waitForResponse(r => r.url() === path && pin(r.request())?.[0] === id && r.ok());
  const arrived = gate(), release = gate();
  await page.route(path, async route => {
    if (pin(route.request())?.[0] === earlier) { arrived.open(); await release.wait; }
    await route.continue();
  });
  try {
    const first = accepted(earlier);
    await picker.selectOption(earlier);
    await arrived.wait;
    const last = accepted(latest);
    await picker.selectOption(latest);
    await side.fill('Draft for my latest side pin');
    await peer.locator(`.lead-item[data-lead-id="${initial}"] .lead-name`).click();
    await page.locator(`.lead-item.active[data-lead-id="${initial}"]`).waitFor();
    assert.equal(await side.getAttribute('data-lead-id'), latest, 'a peer can change the main lead while a side pin is pending');
    release.open();
    await Promise.all([first, last]);
    assert.deepEqual((await (await page.request.get(url + '/api/state')).json()).sideLeadIds, [latest]);
    await page.reload();
    await page.locator(`.side-win-input[data-lead-id="${latest}"]`).waitFor();
    assert.equal(await side.inputValue(), 'Draft for my latest side pin');
  } finally {
    release.open();
    await page.unroute(path);
  }
  await page.route(path, route => route.fulfill({ status: 503, json: { error: 'Could not save this pin' } }));
  await page.locator(`[data-unpin-side="${latest}"]`).click();
  await page.locator('#toast:text-is("Could not save this pin")').waitFor();
  assert.equal(await side.getAttribute('data-lead-id'), latest, 'a rejected unpin restores the last saved pane');
  assert.equal(await side.inputValue(), 'Draft for my latest side pin');
  await page.unroute(path);
  await page.request.post(path, { data: { activeLeadId: originalMain, sideLeadIds: [initial] } });
  await page.locator(`.side-win-input[data-lead-id="${initial}"]`).waitFor();
}

// Exercise unsent edits in two browser tabs on the existing preview test hub.
export async function verifyComposerDrafts(browser, url) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await resetPreview(url, { execMode: 'preview' });
    const page = await context.newPage();
    const peer = await context.newPage();
    for (const tab of [page, peer]) {
      await tab.goto(url);
      await tab.locator('.lead-item.active').waitFor();
    }

    const main = page.locator('#main-input');
    const side = page.locator('.side-win-input[data-lead-id]').first();
    await verifySelectionReload(page, peer, url);
    await verifyStopOrdering(page, peer, url);
    await verifyRapidSelection(page, url);
    await waitForPreviewIdle(page.request, url);
    await verifyLiveLeadClick(page, url);
    await verifyRemovedLeadControls(page, url);
    await verifyRapidPins(page, peer, url);
    await verifyLostMessageReply(page, main, url);
    // Confirming an IME candidate leaves the draft or menu open. A subsequent
    // ordinary Enter can send the finished text to the preview hub.
    const imeKey = (target, init) => target.evaluate((el, options) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...options });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    }, init);
    await main.fill('Candidate input');
    for (const init of [{ key: 'Enter', isComposing: true }, { key: 'Enter', keyCode: 229 }]) {
      assert.equal(await imeKey(main, init), false, 'IME confirmation must not send chat');
      assert.equal(await main.inputValue(), 'Candidate input');
    }
    const sent = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/message') && r.ok());
    await main.press('Enter');
    await sent;
    await page.locator('#chat-stream').getByText('Candidate input', { exact: true }).first().waitFor();

    await main.fill('/side');
    assert.equal(await imeKey(main, { key: 'Tab', isComposing: true }), false, 'IME can navigate candidates above a slash draft');
    assert.equal(await main.inputValue(), '/side');
    await main.fill('');
    await page.locator('#btn-palette').click();
    const palette = page.locator('#palette-input');
    await palette.fill('Doctor');
    assert.equal(await imeKey(palette, { key: 'Enter', isComposing: true }), false, 'candidate selection leaves palette open');
    await imeKey(palette, { key: 'Escape', isComposing: true });
    assert.equal(await palette.isVisible(), true, 'cancelling composition leaves the palette open');
    await palette.press('Escape');
    assert.equal(await palette.isVisible(), false);
    const original = await page.locator('.lead-item.active').getAttribute('data-lead-id');
    const sideId = await side.getAttribute('data-lead-id');
    await main.fill('Main-only draft');
    await side.fill('Side-only draft');
    await page.locator('[data-collapse-side]').first().click();
    await page.locator('[data-collapse-side]').first().click();
    assert.equal(await side.inputValue(), 'Side-only draft', 'collapsing and expanding the pane');

    // Hold the earlier swap acknowledgement, and then hold the next selection
    // before it reaches the hub. Exercise both crossed HTTP and SSE responses.
    const swappedAtHub = gate();
    const swapReply = gate();
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'POST' || route.request().postDataJSON()?.activeLeadId !== sideId) {
        return route.continue();
      }
      const response = await route.fetch();
      swappedAtHub.open();
      await swapReply.wait;
      await route.fulfill({ response });
    });
    await page.locator('[data-swap-main]').first().click();
    await swappedAtHub.wait;
    await page.locator('.lead-item.active[data-lead-id="' + sideId + '"]').waitFor();
    assert.equal(await main.inputValue(), 'Side-only draft', 'side draft follows its recipient');
    assert.equal(await side.inputValue(), 'Main-only draft', 'old main draft moves to side');
    const selectionRequest = gate();
    const selectUrl = url + '/api/leads/' + original + '/select';
    await page.route(selectUrl, async (route) => {
      await selectionRequest.wait;
      await route.continue();
    });
    await page.locator('.lead-item[data-lead-id="' + original + '"]').click();
    await page.locator('.lead-item.active[data-lead-id="' + original + '"]').waitFor();
    const post = await context.request.post(url + '/api/board', { data: { text: 'Board updated during lead switch' } });
    assert.equal(post.status(), 201);
    await page.locator('.board-item').filter({ hasText: 'Board updated during lead switch' }).first().waitFor({ state: 'attached' });
    assert.equal(await main.inputValue(), 'Main-only draft', 'an unrelated update cannot reverse a pending selection');
    const selected = page.waitForResponse((r) => r.url() === selectUrl && r.ok());
    selectionRequest.open();
    await (await selected).finished();
    const olderReply = page.waitForResponse((r) => r.request().method() === 'POST' && r.url() === url + '/api/settings');
    swapReply.open();
    await (await olderReply).finished();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator('.lead-item.active').getAttribute('data-lead-id'), original, 'older acknowledgement cannot change the recipient');
    assert.equal(await main.inputValue(), 'Main-only draft', 'rail selection restores the right draft');
    await page.unroute('**/api/settings');
    await page.unroute(selectUrl);

    await page.route('**/api/leads/*/message', (route) => route.fulfill({ status: 503, json: { error: 'Preview unavailable' } }));
    await main.press('Enter');
    await page.locator('#toast:text-is("Preview unavailable")').waitFor();
    assert.equal(await main.inputValue(), 'Main-only draft', 'failed message retains the draft');
    await page.unroute('**/api/leads/*/message');

    for (const tab of [page, peer]) await tab.locator('#side-tab-board').click();
    const board = page.locator('#board-input');
    await board.fill('Unsent board note');
    await board.evaluate((input) => input.setSelectionRange(3, 8));
    await peer.locator('#board-input').fill('Other tab posted');
    await peer.locator('#board-input').press('Enter');
    await page.locator('.board-item').filter({ hasText: 'Other tab posted' }).first().waitFor();
    assert.deepEqual(await board.evaluate((input) => [
      input.value, input === document.activeElement, input.selectionStart, input.selectionEnd,
    ]), ['Unsent board note', true, 3, 8], 'incoming board update preserves the editor');

    await page.reload();
    await page.locator('.lead-item.active[data-lead-id="' + original + '"]').waitFor();
    assert.equal(await main.inputValue(), 'Main-only draft', 'reload preserves the selected conversation draft');
    await page.locator('#side-tab-board').click();
    assert.equal(await board.inputValue(), 'Unsent board note', 'reload preserves the board draft');
    assert.equal(await peer.locator('#board-input').inputValue(), '', 'the acknowledged peer draft is clear');

    let reply;
    const inFlight = new Promise((resolve) => { reply = resolve; });
    let received;
    const firstRequest = new Promise((resolve) => { received = resolve; });
    let posts = 0;
    await page.route('**/api/board', async (route) => {
      posts++;
      received();
      await inFlight;
      await route.fulfill({ status: 200, json: { ok: true } });
    });
    await board.press('Enter');
    await firstRequest;
    await board.press('Enter');
    await board.fill('New draft written while sending');
    const acknowledged = page.waitForResponse((res) => res.url() === url + '/api/board' && res.status() === 200);
    reply();
    await acknowledged;
    await page.unroute('**/api/board');
    assert.equal(posts, 1, 'repeated Enter produces one pending post');
    assert.equal(await board.inputValue(), 'New draft written while sending', 'an earlier acknowledgement preserves newer typing');

    await page.route('**/api/board', (route) => route.fulfill({ status: 503, json: { error: 'Board unavailable' } }));
    await board.press('Enter');
    await page.locator('#toast:text-is("Board unavailable")').waitFor();
    assert.equal(await board.inputValue(), 'New draft written while sending', 'a rejected board post remains editable');
    await page.unroute('**/api/board');
    await board.press('Enter');
    await peer.locator('.board-item').filter({ hasText: 'New draft written while sending' }).first().waitFor();
    await verifyBoardRetry(page, url, false);
    await verifyBoardRetry(page, url, true);
    await page.waitForFunction(() => document.querySelector('#board-input').value === '');
  } finally {
    await context.close();
  }
}
