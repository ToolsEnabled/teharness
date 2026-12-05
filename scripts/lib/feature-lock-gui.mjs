// Optional real-browser checks. The core lock needs only Node.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function measureGuiIdle(url, fixtureEnv, { playwrightPath, executablePath }) {
  let entryPath = playwrightPath;
  try {
    const stat = await fs.stat(playwrightPath);
    if (stat.isDirectory()) {
      entryPath = path.join(playwrightPath, 'index.js');
      await fs.access(entryPath);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { unavailable: 'Playwright entry file is missing' };
  }
  const pw = await import(pathToFileURL(entryPath).href);
  const chromium = pw.chromium || pw.default?.chromium;
  if (!chromium) throw new Error(`Playwright module at ${entryPath} did not export chromium`);
  if (executablePath) {
    try {
      await fs.access(executablePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { unavailable: 'Chromium executable is missing' };
    }
  }
  // Chromium's singleton socket needs a short name even in a deeply nested
  // checkout. The procfs alias still points to the private fixture directory.
  const dirHandle = process.platform === 'linux' ? await fs.open(fixtureEnv.TMPDIR, 'r') : null;
  const tmp = dirHandle ? `/proc/${process.pid}/fd/${dirHandle.fd}` : fixtureEnv.TMPDIR;
  const originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  let browser;
  try {
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath,
        args: ['--password-store=basic', '--disable-background-networking'],
        env: { ...fixtureEnv, PATH: process.env.PATH, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
        timeout: 12000,
      });
    } catch (error) {
      // Playwright selects its own headless binary without an override.
      if (!executablePath && /^browserType\.launch: Executable doesn't exist at /.test(error.message)) {
        return { unavailable: 'Playwright Chromium executable is missing' };
      }
      throw error;
    }
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.route('**/*', route => {
      return new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort();
    });
    await page.addInitScript(() => {
      const sample = (globalThis.featureLockIdle = { active: false, paints: 0, intervals: 0, raf: 0, otherRaf: 0 });
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = function (fn) {
        const field = String(new Error().stack).split('\n')[2]?.includes('/collective-field.js:');
        return raf.call(this, time => {
          if (sample.active) {
            sample.raf++;
            if (!field) sample.otherRaf++;
          }
          return fn(time);
        });
      };
      const interval = window.setInterval;
      window.setInterval = function (fn, ...args) {
        if (typeof fn !== 'function') return interval.call(this, fn, ...args);
        return interval.call(this, (...values) => {
          if (sample.active) sample.intervals++;
          return fn(...values);
        }, ...args);
      };
      const clearRect = CanvasRenderingContext2D.prototype.clearRect;
      CanvasRenderingContext2D.prototype.clearRect = function (...args) {
        if (sample.active) sample.paints++;
        return clearRect.apply(this, args);
      };
    });
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/state' && response.ok(), { timeout: 8000 }),
      page.goto(url, { waitUntil: 'load', timeout: 8000 }),
    ]);
    await page.waitForTimeout(4000);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    async function taskDuration() {
      const { metrics } = await cdp.send('Performance.getMetrics');
      const duration = metrics.find(metric => metric.name === 'TaskDuration')?.value;
      if (!Number.isFinite(duration)) throw new Error('Chromium TaskDuration metric unavailable');
      return duration;
    }
    const before = await taskDuration();
    await page.evaluate(() => { globalThis.featureLockIdle.active = true; });
    await page.waitForTimeout(10000);
    const sample = await page.evaluate(() => {
      globalThis.featureLockIdle.active = false;
      return globalThis.featureLockIdle;
    });
    const taskSeconds = (await taskDuration()) - before;
    assert.ok(sample.raf > 0 && sample.paints > 0, 'GUI idle probe must observe the animated field');
    return { taskSeconds, paints: sample.paints, intervals: sample.intervals, otherRaf: sample.otherRaf };
  } finally {
    try {
      await browser?.close();
    } finally {
      if (originalTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmp;
      await dirHandle?.close();
    }
  }
}
