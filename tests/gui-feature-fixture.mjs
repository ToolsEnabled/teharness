import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarnessServer } from '../server/teharness-server.mjs';
import { healthyResources } from './fixture-resources.mjs';

export async function withGuiFeatureHub(options, verify) {
  const dir = await mkdtemp(join(tmpdir(), 'teh-gui-feature-'));
  let hub;
  try {
    hub = createHarnessServer({
      host: '127.0.0.1', stateDir: dir, defaultWorkspace: dir,
      execMode: 'preview', teciApiEnabled: false, probeVersionsOnStart: false,
      apiUrl: 'http://127.0.0.1:9', localLlmUrl: 'http://127.0.0.1:9',
      detectCliOnPath: bin => ({ bin, installed: false }),
      readResources: healthyResources, ...options, port: 0,
    });
    const { url } = await hub.listen();
    async function api(route, method = 'GET', body, expect = 200) {
      const response = await fetch(url + route, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, expect, `${method} ${route}: ${JSON.stringify(data)}`);
      return data;
    }
    return await verify({ hub, dir, url, api });
  } finally {
    await hub?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function assertNoOverlap(page, subject, selectors) {
  const box = await page.locator(subject).boundingBox();
  assert.ok(box, `${subject} must be visible`);
  for (const selector of selectors) {
    for (const element of await page.locator(selector).all()) {
      if (!await element.isVisible()) continue;
      const other = await element.boundingBox();
      assert.ok(!other || Math.min(box.x + box.width, other.x + other.width) <= Math.max(box.x, other.x) + 0.2
        || Math.min(box.y + box.height, other.y + other.height) <= Math.max(box.y, other.y) + 0.2,
      `${subject} overlaps ${selector}`);
    }
  }
}
