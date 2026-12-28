#!/usr/bin/env node
// Looks at the TEHarness window in a real browser: the TUI appears, takes typing, clicks, the wheel and a new size, and
// nothing in the page fails. Needs Playwright (PLAYWRIGHT_PATH). TEHARNESS_URL is the address of a preview hub, or a sign-in
// address of it (teharness auth login-url); without it a private preview hub is started. TEHARNESS_BROWSER_ENGINE:
// chromium, firefox or webkit. TEHARNESS_SHOTS_DIR: keep pictures there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signedInUrl, temporaryState, withPreview } from '../scripts/lib/feature-lock-preview.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const playwright = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const engine = process.env.TEHARNESS_BROWSER_ENGINE || 'chromium', shots = process.env.TEHARNESS_SHOTS_DIR;

async function verify(address) {
  const browser = await playwright[engine].launch({ headless: true, executablePath: process.env.TEHARNESS_BROWSER || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }), errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    const lines = () => page.evaluate(() => globalThis.teharnessScreen.buf.grid.map((row) => row.map((cell) => cell.ch).join('')));
    const shows = (text) => page.waitForFunction((wanted) => globalThis.teharnessScreen.buf.grid.some((row) => row.map((cell) => cell.ch).join('').includes(wanted)), text, { timeout: 30_000 });
    const at = async (text) => {   // the middle of a text on the screen
      const rows = await lines(), r = rows.findIndex((row) => row.includes(text)), box = await page.locator('canvas').boundingBox();
      return [box.x + (rows[r].indexOf(text) + text.length / 2) * box.width / rows[r].length, box.y + (r + 0.5) * box.height / rows.length];
    };
    const picture = (name) => shots && page.screenshot({ path: path.join(shots, `window-${engine}-${name}.png`) });

    await page.goto(address);
    assert.equal(new URL(page.url()).search, '', 'the sign-in code is gone from the address');
    await page.goto(new URL('/terminal/', address).href);
    await shows('Message "');
    await picture('leads');
    await page.keyboard.type('typed in the window');
    await shows('typed in the window');
    await page.keyboard.press('Control+u');
    await page.mouse.move(700, 400);
    await page.mouse.wheel(0, -300);
    await page.mouse.click(...await at('Workers'));
    await shows('WORKER DAG');
    await picture('workers');
    const { length } = await lines();
    await page.setViewportSize({ width: 900, height: 600 });
    await page.waitForFunction((before) => globalThis.teharnessScreen.buf.grid.length < before, length, { timeout: 10_000 });
    await shows('Workers');
    assert.deepEqual(await page.evaluate(() => [document.documentElement.scrollWidth > innerWidth, document.documentElement.scrollHeight > innerHeight]), [false, false]);
    await picture('small');
    assert.deepEqual(errors, []);
    console.log(`The window works in ${engine} ${browser.version()}`);
  } finally { await browser.close(); }
}

if (shots) fs.mkdirSync(shots, { recursive: true });
if (process.env.TEHARNESS_URL) await verify(process.env.TEHARNESS_URL);
else await temporaryState((dir) => withPreview(ROOT, dir, async (url) => verify(await signedInUrl(url))));
