#!/usr/bin/env node
// The message box of the window in a real browser, with a proportional font: the text fills the box before it scrolls, a click
// lands on the letter under the pointer, dragging past an edge scrolls, and what is copied is the text of the draft. Needs
// Playwright (PLAYWRIGHT_PATH) and a Chromium (TEHARNESS_BROWSER). A private preview hub is started for it.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { signedInUrl, temporaryState, withPreview } from '../scripts/lib/feature-lock-preview.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const text = Array.from({ length: 60 }, (_, i) => `w${i}li`).join(' ');   // every word is told apart
await temporaryState((dir) => withPreview(root, dir, async (url) => {
  const browser = await pw.chromium.launch({ headless: true, executablePath: process.env.TEHARNESS_BROWSER || undefined });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.stack); process.exitCode = 1; });
  await page.addInitScript(() => { globalThis.sent = []; const s = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { if (String(d).includes('keys')) sent.push(d); return s.call(this, d); }; });
  await page.goto(await signedInUrl(url));
  await page.goto(new URL('/terminal/', url).href);
  await page.waitForFunction(() => globalThis.teharnessScreen?.buf.grid.some((r) => r.map((c) => c.ch).join('').includes('Message "')), null, { timeout: 30000 });
  const box = () => page.evaluate(() => globalThis.teharnessField());
  const wait = () => page.waitForTimeout(250);
  await page.keyboard.type(text); await wait();
  let f = await box(); const total = text.length;
  const draft = (b) => b.start + b.caret;   // the caret in the draft
  assert.equal(draft(f), total); assert.ok(Math.abs(f.caretX - f.right) < 6, `caret at the edge: ${f.caretX} ${f.right}`);
  // clicks: everywhere in the box, the caret lands at the letter under the pointer
  for (const share of [0.02, 0.2, 0.41, 0.63, 0.85, 0.97]) {
    f = await box(); const x = f.left + share * (f.right - f.left), y = f.y;
    await page.mouse.click(x, y); await wait();
    const g = await box();
    console.log(share, 'caret', draft(g), 'px off', (g.caretX - x).toFixed(1), 'moved', (g.turn - f.turn).toFixed(1));
    assert.ok(Math.abs(g.caretX - x) < 14, `click at ${share}: ${g.caretX} vs ${x}`); assert.ok(Math.abs(g.turn - f.turn) < 14, 'the text stays in place');
  }
  // drag from the middle to the left edge and beyond: it scrolls and the copied text is the draft's
  f = await box(); const mid = f.left + 0.5 * (f.right - f.left);
  await page.mouse.click(mid, f.y); await wait(); f = await box(); const at = draft(f);
  await page.mouse.move(mid, f.y); await page.mouse.down(); await page.mouse.move(f.left + 40, f.y, { steps: 4 }); await page.mouse.move(f.left - 12, f.y - 30, { steps: 2 }); await page.waitForTimeout(6000);
  await page.mouse.up(); await wait();
  let clip = await page.evaluate(() => navigator.clipboard.readText()); f = await box();
  console.log('drag left copied', clip.length, JSON.stringify(clip.slice(0, 24)), 'turn', f.turn);
  assert.ok(text.startsWith(clip) && Math.abs(clip.length - at) <= 1, `from the start to ${at}: ${clip.length}`);
  assert.ok(f.turn < 1);
  await page.keyboard.press('End'); await wait(); f = await box(); assert.equal(draft(f), total); assert.ok(Math.abs(f.caretX - f.right) < 6);
  // arrows: the text moves only when the caret would leave the box
  for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowLeft'); await wait();
  let g = await box(); console.log('30 left: caret', draft(g), 'turn moved', g.turn - f.turn); assert.equal(draft(g), total - 30); assert.ok(Math.abs(g.turn - f.turn) < 2);
  await page.keyboard.press('Home'); await wait(); g = await box(); assert.equal(draft(g), 0); assert.ok(g.turn < 1);
  // drag to the right past the edge
  await page.mouse.move(g.left + 60, g.y); await page.mouse.down(); await page.mouse.move(g.right + 15, g.y, { steps: 5 }); await page.waitForTimeout(5000); await page.mouse.up(); await wait();
  clip = await page.evaluate(() => navigator.clipboard.readText()); console.log('drag right copied', clip.length); assert.ok(text.endsWith(clip) && clip.length > total - 14);
  // a dialog above it, several lines, clearing it
  await page.screenshot({ path: '../shots/box-marked.png' });
  await page.keyboard.press('End'); await page.keyboard.press('Control+K'); await wait(); await page.keyboard.press('Escape'); await wait(); console.log('after dialog', Boolean(await box()));
  await page.evaluate((t) => { const d = new DataTransfer(); d.setData('text/plain', t); dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true })); }, '\nline two 漢字 😀 12345\nthree');
  await wait(); g = await box(); console.log('lines', g?.text.slice(-34), 'caretX', g?.caretX.toFixed(0), g?.right.toFixed(0)); assert.ok(Math.abs(g.caretX - g.right) < 6);
  await page.screenshot({ path: '../shots/box-lines.png' });
  // a much longer one: 20,000 letters
  await page.evaluate((t) => { const d = new DataTransfer(); d.setData('text/plain', t); dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true })); }, 'lorem ipsum '.repeat(1700));
  await page.waitForTimeout(600); g = await box(); console.log('huge: sent letters', g?.letters, 'caretX', g?.caretX.toFixed(0)); assert.ok(g.letters < 2000);
  await page.setViewportSize({ width: 900, height: 700 }); await page.waitForTimeout(800); g = await box(); assert.ok(Math.abs(g.caretX - g.right) < 6, 'after a new size'); console.log('resized ok');
  await browser.close();
}));
