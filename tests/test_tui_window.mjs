// The TUI in a browser window: server/lib/tui-window.mjs, tui/lib/window-terminal.mjs and the screen of web/window.js.
// The page is played by a web socket and the same VTScreen the page uses. tests/verify_window.mjs looks at a real browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { jsonRequest, operatorHeaders, request, temporaryState, waitFor, withPreview } from '../scripts/lib/feature-lock-preview.mjs';
import { createTuiWindows, currentTuiScript, PAGE_BUILD } from '../server/lib/tui-window.mjs';
import { openWindowHost } from '../server/lib/window-host.mjs';
import { VTScreen } from '../tui/lib/vt-screen.mjs';
import { openPage } from './helpers/window-page.mjs';
import { functionSource, readSource } from './ui-vm.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tui = readSource('tui/teharness-tui.mjs');

test('the window and the TUI give every character the same number of columns', () => {
  const [inTui, inWindow] = [tui, readSource('tui/lib/vt-screen.mjs')].map((source) => new Function(`${functionSource(source, 'charWidth')}; return charWidth;`)());
  for (let code = 32; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code < 0xe000) continue;
    if (inTui(code) !== inWindow(code)) assert.fail(`U+${code.toString(16)}: ${inTui(code)} in the TUI, ${inWindow(code)} in the window`);
  }
});

test('the TUI takes only the state folder from the hub program, which a window replaces by a small file', () => {
  const imports = [...tui.matchAll(/^import (.+) from '\.\.\/server\/teharness-server\.mjs';$/gm)].map((found) => found[1]);
  assert.deepEqual(imports, ['{ resolveHarnessStateDir }'], 'tui/lib/window-terminal.mjs sends this import to server/lib/state-folder.mjs');
});

test('links and computer cards open where the person looks; a page from the website gets no address of this network', async () => {
  const lanUrl = 'http://' + [192, 168, 1, 4].join('.') + '/';
  const program = `
    import { spawn } from 'node:child_process';
    const end = (child, text) => new Promise((done) => { child.once('exit', done); child.stdin?.end(text); });
    const codes = [];
    for (const url of ['https://example.com/a?b=1', ${JSON.stringify(lanUrl)}, 'http://nas.local:8080/']) codes.push(await end(spawn('xdg-open', [url], { stdio: 'ignore' })));
    codes.push(await end(spawn(process.execPath, ['/somewhere/viewer.mjs', 'card'], { stdio: ['pipe', 'ignore', 'ignore'] }), JSON.stringify({ viewerUrl: 'http://127.0.0.1:45280/computer/v/ticket' })));
    process.send({ codes }, () => process.exit());`;
  const run = async (away) => {
    const terminal = new URL('../tui/lib/window-terminal.mjs', import.meta.url).href, said = [];
    const child = spawn(process.execPath, ['--import', terminal, '--input-type=module', '-e', program], {
      env: { PATH: process.env.PATH, TEHARNESS_WINDOW: JSON.stringify({ size: [80, 24], away }) }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    child.on('message', (message) => said.push(message.window ?? message));
    await once(child, 'close');
    return said;
  };
  assert.deepEqual(await run(true), [{ open: 'https://example.com/a?b=1' }, { open: lanUrl }, { open: 'http://nas.local:8080/' }, { open: 'computer/v/ticket' }, { codes: [0, 0, 0, 0] }]);
  const online = await run('online');
  assert.deepEqual(online.at(-1), { codes: [0, 1, 1, 0] }, 'the TUI copies an address that did not open, and says so');
  assert.deepEqual(online.filter((message) => message.open), [{ open: 'https://example.com/a?b=1' }]);
  assert.ok(online.some((message) => message.notice), 'why a computer card does not open is said');
});

test('a window needs the sign-in and its own origin, and keeps its TUI and unsent text over reconnects, slow pages and a restart of the hub', async () => {
  await temporaryState(async (dir) => {
    let id;
    await withPreview(ROOT, dir, async (url) => {
      for (const headers of [{}, { ...operatorHeaders(url), origin: 'https://other-origin.invalid' }]) {
        const refused = openPage(url, { headers });
        await refused.closed;
        assert.equal(refused.bytes, 0);
      }
      assert.equal((await request(url, '/api/window', { headers: { authorization: 'Bearer none' } })).status, 401);
      assert.deepEqual((await jsonRequest(url, '/api/window')).json, { ok: true, page: PAGE_BUILD });
      assert.equal((await request(url, '/terminal/window.js')).status, 200);
      assert.equal((await jsonRequest(url, '/api/state')).json.uiBuildId, PAGE_BUILD, 'a browser that still shows the former GUI reloads itself when this changes');

      const first = openPage(url);
      ({ id } = first);
      await first.shows('Message "');
      const { leads } = (await jsonRequest(url, '/api/state')).json;
      assert.ok(first.lines().some((line) => line.includes(leads[0].name)), 'the screen shows the leads');
      assert.ok(first.lines().every((line) => [...line].length <= 140));
      first.tell({ keys: 'not sent yet' });
      await first.shows('not sent yet');
      first.socket.terminate();   // the connection is lost, without a goodbye

      const second = openPage(url, { id, cols: 100, rows: 30 });
      await second.shows('not sent yet');
      assert.equal(second.lines().length, 30);
      for (const name of ['build', 'title', 'mouse', 'extended']) assert.ok(second.said.some((message) => name in message), name);

      second.acknowledge = false;
      for (let step = 0; step < 50; step++) { second.tell({ keys: `\x1b[<${64 + (step % 2)};50;12M` }); await sleep(20); }
      second.tell({ keys: ' and more' });
      await sleep(300);
      assert.ok(second.bytes < 400 * 1024, `a page that does not keep up was sent ${second.bytes} bytes`);
      second.acknowledge = true;
      second.tell({ seen: second.bytes });
      await second.shows('not sent yet and more');
    });
    await withPreview(ROOT, dir, async (url) => {
      const back = openPage(url, { id });
      await back.shows('not sent yet and more');
      back.tell({ keys: '\x15/quit\r' });
      await back.closed;
      assert.equal(back.said.at(-1).quit, true);
    });
  });
});

/** A page of `windows` that needs no web socket, only the same methods and events. */
function sit(windows) {
  const screen = new VTScreen(100, 30), page = new EventEmitter();
  let seen = 0;
  page.tell = (message) => page.emit('message', JSON.stringify(message));
  page.shows = (text) => waitFor(() => screen.buf.grid.some((row) => row.map((cell) => cell.ch).join('').includes(text)), `"${text}" on the screen`, 20_000);
  page.send = (data) => { if (typeof data === 'string') return; screen.write(data); page.tell({ seen: seen += data.length }); };
  page.close = page.terminate = () => {};
  windows.connect(page, new URLSearchParams({ id: 'a'.repeat(32), cols: 100, rows: 30 }));
  return page;
}

test('a TUI is started early, waits long for a lost page and shortly for a closed one, whose unsent text is kept', async (t) => {
  await temporaryState(async (dir) => {
    let started = 0;
    const windows = createTuiWindows({ folder: dir, tui: () => { started++; return { args: ['--url', 'http://127.0.0.1:9'], away: false }; } });
    const leave = (page, code, ms) => {   // the page goes, and `ms` pass
      t.mock.timers.enable({ apis: ['setTimeout'] });
      page.emit('close', code);
      t.mock.timers.tick(ms);
      t.mock.timers.reset();
    };
    windows.prepare();
    windows.prepare();
    const first = sit(windows);
    first.tell({ keys: 'not sent yet' });
    await first.shows('not sent yet');
    assert.equal(started, 1, 'the window took the TUI that was started for it');
    leave(first, 1006, 9 * 60_000);
    const second = sit(windows);
    await second.shows('not sent yet');
    assert.equal(started, 1, 'the same TUI, although the connection was gone for nine minutes');
    leave(second, 1001, 10_000);
    await waitFor(() => !windows.size, 'the end of the TUI', 10_000);
    const third = sit(windows);
    await third.shows('not sent yet');
    assert.equal(started, 2, 'a new TUI with the text that was kept');
    await windows.close();
  });
});

test('an open window goes on, with its unsent text, when the followed link names a release that had no windows yet', async () => {
  await temporaryState(async (dir) => {
    const former = path.join(dir, 'former'), link = path.join(dir, 'current'), before = process.env.TEHARNESS_TUI_FOLLOW, started = [];
    const missing = ['tui/teharness-tui.mjs', 'tui/lib/window-terminal.mjs', 'server/lib/tui-window.mjs', 'server/lib/window-host.mjs', 'server/lib/state-folder.mjs'];
    const mirror = (folder = '.') => {   // links to all files of this release but those
      fs.mkdirSync(path.join(former, folder));
      for (const name of fs.readdirSync(path.join(ROOT, folder))) {
        const file = path.join(folder, name);
        if (missing.some((other) => other.startsWith(file + path.sep))) mirror(file);
        else if (!missing.includes(file)) fs.symlinkSync(path.join(ROOT, file), path.join(former, file));
      }
    };
    mirror();
    fs.copyFileSync(path.join(ROOT, missing[0]), path.join(former, missing[0]));
    fs.symlinkSync(ROOT, link);
    process.env.TEHARNESS_TUI_FOLLOW = link;
    const windows = createTuiWindows({ folder: path.join(dir, 'windows'), tui: () => { started.push(currentTuiScript()); return { script: started.at(-1), args: ['--url', 'http://127.0.0.1:9'], away: false }; } });
    try {
      const page = sit(windows);
      page.tell({ keys: 'not sent yet' });
      await page.shows('not sent yet');
      fs.unlinkSync(link);
      fs.symlinkSync(former, link);
      await waitFor(() => started.length === 2, 'the TUI of the other release', 20_000);
      assert.equal(started[1], path.join(fs.realpathSync(former), 'tui/teharness-tui.mjs'));
      page.tell({ keys: ' and more' });
      await page.shows('not sent yet and more');
      assert.equal(windows.size, 1);
    } finally {
      if (before === undefined) delete process.env.TEHARNESS_TUI_FOLLOW; else process.env.TEHARNESS_TUI_FOLLOW = before;
      await windows.close();
    }
  });
});

test('after an update an open window of a hub on another computer gets the page of the new release, with its unsent text', async () => {
  await temporaryState(async (dir) => {
    const before = { ...process.env }, link = path.join(dir, 'current'), newer = path.join(dir, 'newer');
    const copy = (folder, changed) => {   // links to all files of this release but one, which differs
      fs.mkdirSync(path.join(newer, folder), { recursive: true });
      for (const name of fs.readdirSync(path.join(ROOT, folder))) {
        const file = path.join(folder, name);
        if (changed.startsWith(file + path.sep) || ['server', 'server/lib', 'tui', 'tui/lib', 'web'].includes(file)) copy(file, changed);
        else if (file === changed) fs.writeFileSync(path.join(newer, file), `${fs.readFileSync(path.join(ROOT, file), 'utf8')}\n/* newer */\n`);
        else if (/\.mjs$/.test(name)) fs.copyFileSync(path.join(ROOT, file), path.join(newer, file)); else fs.symlinkSync(path.join(ROOT, file), path.join(newer, file));
      }
    };
    copy('.', 'web/window.css');
    fs.symlinkSync(ROOT, link);
    await withPreview(ROOT, dir, async (address) => {
      Object.assign(process.env, { TEHARNESS_STATE_DIR: dir, TEHARNESS_TUI_FOLLOW: link, TEHARNESS_WINDOW_FOLLOW_MS: '200' });
      try {
        const { url, token } = await openWindowHost({ transport: 'url', url: address }), headers = { authorization: `Bearer ${token}` };
        await waitFor(async () => (await (await fetch(`${url}/api/window`, { headers })).json()).ok, 'the connection', 10_000);
        const page = openPage(url, { headers });
        await page.shows('Message "');
        page.tell({ keys: 'not sent yet' });
        await page.shows('not sent yet');
        const build = page.said.find((message) => message.build).build;
        fs.unlinkSync(link);
        fs.symlinkSync(newer, link);
        await page.closed;
        await waitFor(() => fetch(`${url}/terminal/window.css`).then(async (reply) => (await reply.text()).includes('newer'), () => false), 'the new page at the same address', 20_000);
        const again = openPage(url, { id: page.id, headers });
        await again.shows('not sent yet');
        assert.notEqual(again.said.find((message) => message.build).build, build, 'so the page loads itself anew');
        again.tell({ keys: '\x15/quit\r' });
        await again.closed;
      } finally {
        for (const name of ['TEHARNESS_STATE_DIR', 'TEHARNESS_TUI_FOLLOW', 'TEHARNESS_WINDOW_FOLLOW_MS']) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
      }
    });
  });
});

test('the window of a hub on another computer opens at once, says in one line why it waits, and shows the TUI when that hub answers', async () => {
  await temporaryState(async (dir) => {
    const spare = http.createServer().listen(0, '127.0.0.1');
    await once(spare, 'listening');
    const { port } = spare.address(), hub = { transport: 'url', url: `http://127.0.0.1:${port}` }, folder = process.env.TEHARNESS_STATE_DIR;
    spare.close();
    Object.assign(process.env, { TEHARNESS_STATE_DIR: dir, TEHARNESS_WINDOW_UNUSED_MS: '4500' });
    try {
      await assert.rejects(openWindowHost(hub, { wait: true }), /Could not reach TEHarness/);
      const { url, token } = await openWindowHost(hub), headers = { authorization: `Bearer ${token}` };
      const state = async () => (await fetch(`${url}/api/window`, { headers })).json();
      await waitFor(async () => (await state()).message?.startsWith(`No connection to 127.0.0.1:${port}. Trying again… Could not reach`), 'the reason in one line', 5000);
      const early = openPage(url, { headers });
      await early.closed;
      assert.equal(early.bytes, 0);
      assert.deepEqual(await openWindowHost(hub), { url, token }, 'a second command finds the same window');
      await withPreview(ROOT, dir, async () => {
        await waitFor(async () => (await state()).ok, 'the connection', 10_000);
        const page = openPage(url, { headers });
        await page.shows('Message "');
        page.tell({ keys: '\x15/quit\r' });
        await page.closed;
        await waitFor(() => fetch(url).then(() => false, () => true), 'the end of the window host', 15_000);
      }, { args: ['--port', String(port)] });
    } finally {
      delete process.env.TEHARNESS_WINDOW_UNUSED_MS;
      if (folder === undefined) delete process.env.TEHARNESS_STATE_DIR; else process.env.TEHARNESS_STATE_DIR = folder;
    }
  });
});
