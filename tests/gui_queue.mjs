import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { healthyResources } from './fixture-resources.mjs';
import { assertNoOverlap, withGuiFeatureHub } from './gui-feature-fixture.mjs';

function heldClaude(turns) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.emit('close', 0);
  };
  const say = event => child.stdout.write(JSON.stringify(event) + '\n');
  const think = thinking => say({ type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking } } });
  child.stdin.on('data', () => {
    turns.push({
      tick: () => think('\n**Streaming after the queue changed**'),
      finish: () => say({ type: 'result', is_error: false, result: 'Stub turn complete.' }),
    });
    think('**Checking the fixture**\nWaiting for the test to release the turn.');
    say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'fixture-tool',
      name: 'Bash', input: { command: 'printf fixture' } }] } });
  });
  return child;
}

export async function verifyGuiQueue(browser, shotsDir) {
  let resourceWait = false;
  let checks = 0;
  const turns = [];
  await withGuiFeatureHub({
    // Exercise the live protocol through an in-memory child. No executable or account is opened.
    execMode: 'live-cli', resourceCheckIntervalMs: 150,
    readResources: () => ({ ...healthyResources(), load1m: resourceWait ? 11 : 0.25 }),
    detectCliOnPath: bin => ({ bin, installed: bin === 'claude', location: '/fixture/' + bin }),
    spawnImpl: bin => { assert.equal(bin, 'claude'); return heldClaude(turns); },
  }, async ({ dir, url, api }) => {
    const main = (await api('/api/leads', 'POST', {
      name: 'Queue review', provider: 'claude', mode: 'READ', workspace: dir,
    }, 201)).lead;
    const side = (await api('/api/leads', 'POST', {
      name: 'Pinned review', provider: 'claude', mode: 'READ', workspace: dir, pinToSide: true,
    }, 201)).lead;
    const endpoint = '/api/leads/' + main.id;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(url);
      const input = page.locator('#main-input');
      const queue = page.locator('#chat-queue');
      const last = page.locator('#chat-transcript .msg-card').last();
      const badge = page.locator(`[data-side-lead="${side.id}"] .side-queue-badge`);
      await page.locator(`.lead-item.active[data-lead-id="${main.id}"]`).waitFor();
      async function send(text, status) {
        await input.fill(text);
        const receipt = page.waitForResponse(res => new URL(res.url()).pathname === endpoint + '/message'
          && res.request().method() === 'POST');
        await input.press('Enter');
        const response = await receipt;
        const data = await response.json();
        assert.equal(response.status(), status);
        assert.equal(data.ok, true);
        await page.waitForFunction(() => document.querySelector('#main-input').value === '');
        return data;
      }
      async function rows(previews) {
        await queue.waitFor({ state: 'visible', timeout: 3000 });
        await page.waitForFunction(expected => Array.from(document.querySelectorAll('.chat-queue-text > :first-child'))
          .map(el => el.textContent).join('\n') === expected.join('\n'), previews);
        assert.deepEqual(await queue.locator('.chat-queue-position').allTextContents(), previews.map((_, index) => String(index + 1)));
      }

      await send('Start the sleeping queue fixture', 200);
      await last.locator('[data-toggle-think]').click();
      await last.locator('[data-toggle-tools]').click();
      await page.evaluate(() => { window.fixtureCard = document.querySelector('#chat-transcript .msg-card:last-child'); });
      const first = 'First message <literal>';
      const second = 'Second message 收到';
      await page.locator('#btn-busy-mode').click();
      const one = await send(first, 202);
      await rows([first]);
      const two = await send(second, 202);
      await rows([first, second]);
      assert.equal(one.position, 1);
      assert.equal(two.position, 2);
      assert.equal(await queue.locator('literal').count(), 0);
      await page.locator('#toast').getByText('Queued · position 2 · runs after the current turn', { exact: true }).waitFor();
      const edited = 'Second message 確認';
      await api(endpoint + '/queue/' + two.queueId, 'PATCH', { text: edited });
      await rows([first, edited]);
      assert.ok(await page.evaluate(() => window.fixtureCard.isConnected), 'queue-only state preserves the streaming card');
      turns[0].tick();
      await last.getByText('Streaming after the queue changed', { exact: true }).waitFor();
      await rows([first, edited]);
      checks++;

      resourceWait = true;
      await api('/api/leads/' + side.id + '/message', 'POST', { text: 'Pending on the pinned lead' }, 202);
      await badge.getByText('1 queued', { exact: true }).waitFor();
      const three = await send('Third message', 202);
      const four = await send('Fourth message', 202);
      await queue.getByText('+1 more', { exact: true }).waitFor();
      assert.equal(await queue.locator('.chat-queue-row').count(), 3);
      await page.reload();
      await queue.getByRole('button', { name: 'View all 4 queued messages' }).click();
      const details = page.getByRole('dialog', { name: 'Queued messages' });
      await details.getByText('Fourth message', { exact: true }).waitFor();
      assert.deepEqual(await details.locator('li .queue-detail-text').allTextContents(), [first, edited, 'Third message', 'Fourth message']);
      await details.getByRole('button', { name: 'Close' }).click();
      // Restore the open transcript details after reloading the page.
      if (!(await last.locator('.trace-think-panel').isVisible())) await last.locator('[data-toggle-think]').click();
      if (!(await last.locator('.trace-tool-list').isVisible())) await last.locator('[data-toggle-tools]').click();
      for (const ticket of [four, three]) await api(endpoint + '/queue/' + ticket.queueId, 'DELETE');
      await rows([first, edited]);
      checks++;

      for (const [width, height] of [[1440, 900], [1280, 800], [390, 844]]) {
        for (const theme of ['dark', 'light']) {
          await page.setViewportSize({ width, height });
          await api('/api/settings', 'POST', { uiTheme: theme });
          await page.waitForFunction(value => document.documentElement.dataset.teTheme === value, theme);
          const head = await page.locator('.stage-topbar').evaluate(el => getComputedStyle(el).backgroundColor);
          assert.equal(head, theme === 'light' ? 'rgb(245, 246, 249)' : 'rgb(7, 7, 9)');
          await queue.scrollIntoViewIfNeeded();
          await last.locator('.trace-think-panel').waitFor();
          await last.locator('.trace-tool-list').waitFor();
          await assertNoOverlap(page, '#chat-queue', ['#main-composer', '#chat-transcript .msg-card:last-child',
            '.trace-think-panel', '.trace-tool-list', '#side-dock']);
          if (shotsDir) await page.screenshot({ path: join(shotsDir, `queue-${width}x${height}-${theme}.png`) });
          await input.fill('/stop');
          await page.locator('#slash-popover').waitFor();
          await queue.scrollIntoViewIfNeeded();
          await assertNoOverlap(page, '#chat-queue', ['#slash-popover']);
          await assertNoOverlap(page, '#slash-popover', ['#main-composer']);
          await input.fill('');
          if (width <= 860) {
            await page.locator('#btn-toggle-side').click();
            await badge.waitFor();
            await queue.waitFor({ state: 'hidden' });
            await page.locator('#btn-close-side').click();
            await queue.waitFor();
          }
          checks++;
        }
      }

      const removal = page.waitForResponse(res => new URL(res.url()).pathname === endpoint + '/queue/' + one.queueId
        && res.request().method() === 'DELETE');
      await page.getByRole('button', { name: 'Remove queued message 1', exact: true }).click();
      assert.equal((await removal).status(), 200);
      await rows([edited]);
      assert.equal((await api(endpoint + '/queue')).items[0].id, two.queueId);
      assert.equal((await api('/api/state')).leads.find(lead => lead.id === main.id).status, 'working');
      turns[0].finish();
      await queue.getByText(/Waiting for system load/).waitFor();
      resourceWait = false;
      await page.locator('#chat-transcript .msg-card.is-user').getByText(edited, { exact: true }).waitFor();
      await queue.waitFor({ state: 'hidden' });
      const lead = (await api('/api/state')).leads.find(lead => lead.id === main.id);
      assert.equal(lead.messages.filter(msg => msg.role === 'user' && msg.queueId === two.queueId).length, 1);
      assert.ok(!lead.messages.some(msg => msg.role === 'user' && msg.queueId === one.queueId));
      checks++;
    } finally {
      for (const turn of turns) turn.finish();
      await context.close();
    }
  });
  console.log(`GUI queue: ${checks} passed, 0 failed`);
  return checks;
}
