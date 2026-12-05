import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { inventoryChanges, lockArguments, peakFramesPerSecond, summarizeIdleStream, typeErrors, validateWindow } from '../scripts/feature-lock.mjs';
import { inspectSources, routesFrom } from '../scripts/lib/feature-lock-inventory.mjs';
import { measureGuiIdle } from '../scripts/lib/feature-lock-gui.mjs';
import {
  cliPath, jsonRequest, LOCAL_TEST_URL, previewEnv, settings, temporaryState, waitFor, withPreview,
} from '../scripts/lib/feature-lock-preview.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASELINE = path.join(ROOT, 'tests/feature-lock.baseline.json');
const exec = promisify(execFile);
const argv = args => [cliPath(ROOT), ...args];

async function runCli(dir, args, env) {
  return exec(process.execPath, argv(args), { cwd: dir, env: previewEnv(dir, env), timeout: 22000 });
}

test('source inventory preserves the routes and client controls in the baseline', async () => {
  const baseline = JSON.parse(await fs.readFile(BASELINE, 'utf8'));
  await temporaryState(async dir => {
    const { stdout } = await runCli(dir, ['--help']);
    const { inventory, errors } = inspectSources(ROOT, stdout);
    assert.deepEqual(errors, []);
    assert.deepEqual(inventoryChanges(baseline.features, inventory).removed, []);
  });
});

test('the baseline locks the shipped queue and away routes, commands and controls', async () => {
  const { features } = JSON.parse(await fs.readFile(BASELINE, 'utf8'));
  for (const [section, requirements] of Object.entries({
    routes: ['GET /api/away', 'GET /api/leads/:id/queue', 'DELETE /api/leads/:id/queue/:queueId',
      'POST /api/leads/:id/queue/clear'],
    guiIds: ['chat-queue', 'away-panel', 'away-heading'],
    guiDataAttributes: ['data-remove-queue'],
    guiButtonClasses: ['away-dismiss', 'away-event'],
    tuiSlashCommands: ['/queue', '/queue remove', '/queue clear', '/away'],
    tuiSlashDispatch: ['/queue', '/queue remove', '/queue clear', '/away'],
  })) {
    for (const requirement of requirements) {
      assert.ok(features[section]?.includes(requirement), `Missing baseline entry ${section}: ${requirement}`);
    }
  }
});

test('source inventory catches method changes, removed controls and missing client routes', async () => {
  await temporaryState(async dir => {
    const { stdout } = await runCli(dir, ['--help']);
    const { inventory: original } = inspectSources(ROOT, stdout);
    await fs.cp(path.join(ROOT, 'bin'), path.join(dir, 'bin'), { recursive: true });
    await fs.cp(path.join(ROOT, 'server'), path.join(dir, 'server'), { recursive: true });
    await fs.cp(path.join(ROOT, 'web'), path.join(dir, 'web'), { recursive: true });
    await fs.cp(path.join(ROOT, 'tui'), path.join(dir, 'tui'), { recursive: true });
    async function cut(file, oldText, newText) {
      const filename = path.join(dir, file);
      const source = await fs.readFile(filename, 'utf8');
      assert.equal(source.split(oldText).length, 2, file);
      await fs.writeFile(filename, source.replace(oldText, newText));
    }
    await cut('server/teharness-server.mjs', "req.method === 'POST' && sub === 'fork'", "req.method === 'PUT' && sub === 'fork'");
    await cut('web/index.html', '<button id="btn-palette"', '<!-- <button id="btn-palette"></button> --><button id="renamed-palette" data-id="btn-palette" data-action="added-action"');
    await cut('web/index.html', 'data-mode="ACT"', 'data-mode="OTHER"');
    await cut('web/app.js', "{ cmd: '/fork', desc:", "{ cmd: '/fork-renamed', desc:");
    await cut('web/app.js', "label: 'Next Active Lead'", "label: 'Renamed Next Action'");
    await cut('web/app.js', "if (k === 'f')", "if (k === 'j')");
    await cut('tui/teharness-tui.mjs', "key.meta && name === 'f'", "key.meta && name === 'j'");
    await cut('tui/teharness-tui.mjs',
      "if (key.meta && name === 'a') { openAccountsModal(); return; }",
      "if (key.meta && name === 'y') { openAccountsModal(); return; }");
    await cut('tui/teharness-tui.mjs', "cmd === '/hero'", "cmd === '/renamed-hero'");
    await cut('bin/teharness.mjs', "command === 'doctor'", "command === 'diagnostic'");
    const { inventory, errors } = inspectSources(dir, stdout.replace('--open ', '--renamed-open '));
    assert.ok(errors.includes('GUI references missing id #btn-palette'));
    assert.ok(errors.includes('GUI requests missing server route POST /api/leads/:id/fork'));
    assert.ok(errors.includes('TUI command /hero has no dispatch branch'));
    const changes = inventoryChanges(original, inventory);
    for (const removed of [
      'routes: POST /api/leads/:id/fork', 'guiIds: btn-palette', 'guiSlashCommands: /fork', 'guiDataValues: data-mode=ACT',
      'guiPalette: Next Active Lead', "tuiKeys: key.meta, name === 'f'", "tuiGlobalKeys: key.meta, name === 'a'",
      "guiKeys: e.altKey && !e.ctrlKey && !e.metaKey: f", 'cliCommands: doctor', 'cliHelpFlags: --open',
    ]) {
      assert.ok(changes.removed.includes(removed), `Expected to detect ${removed}`);
    }
    assert.ok(!changes.removed.includes("tuiKeys: key.meta, name === 'a'"), 'modal copies must not hide a missing global binding');
    assert.ok(changes.added.includes('routes: PUT /api/leads/:id/fork'));
    assert.ok(changes.added.includes('guiDataValues: data-action=added-action'));
  });
});

test('route scanner retains both aliases and ignores removed branches left as comments', () => {
  const source = `// if (req.method === 'GET' && pathname === '/api/commented') {
      const leadMatch = pathname.match(/^\\/api\\/leads\\/([a-zA-Z0-9_-]+)(?:\\/(.*))?$/);
      if (leadMatch) {
        if (req.method === 'POST' && (sub === 'dispatch-worker' || sub === 'workers')) {
          return send();
        }
      }
`;
  assert.deepEqual(routesFrom(source), [
    'POST /api/leads/:id/dispatch-worker', 'POST /api/leads/:id/workers',
  ]);
});

test('route scanner reads each method in a grouped child route guard', () => {
  const source = String.raw`const leadMatch = pathname.match(/^\/api\/leads\/([a-zA-Z0-9_-]+)(?:\/(.*))?$/);
      if (leadMatch) {
        const queueMatch = sub.match(/^queue\/([a-zA-Z0-9_-]+)$/);
        if (queueMatch && (req.method === 'DELETE' || req.method === 'PATCH')) {
          return send();
        }
      }
`;
  assert.deepEqual(routesFrom(source), [
    'DELETE /api/leads/:id/queue/:queueId', 'PATCH /api/leads/:id/queue/:queueId',
  ]);
  assert.deepEqual(routesFrom(source.replace(" || req.method === 'PATCH'", '')), [
    'DELETE /api/leads/:id/queue/:queueId',
  ]);
});

test('type lock is a required subset and distinguishes arrays, objects and null', () => {
  const schema = ['id:string', 'accountId:null', 'accountId:string', 'messages:array'];
  for (const accountId of [null, 'account']) {
    assert.deepEqual(typeErrors('lead', { id: 'demo', accountId, messages: [], extra: true }, schema), []);
  }
  assert.deepEqual(typeErrors('lead', { accountId: {}, messages: {} }, schema), [
    'lead missing id', 'lead.accountId must be null or string, got object', 'lead.messages must be array, got object',
  ]);
  assert.deepEqual(typeErrors('lead', {}, ['isGitRepo:boolean'], { optional: true }), []);
  assert.deepEqual(typeErrors('lead', { isGitRepo: 'true' }, ['isGitRepo:boolean'], { optional: true }), ['lead.isGitRepo must be boolean, got string']);
});

test('baseline updates require explicit nonempty reasons and an invalid attempt preserves the bytes', async () => {
  assert.deepEqual(lockArguments([]), { update: false });
  assert.deepEqual(lockArguments(['--update', '--reason', '  intentional change  ']), {
    update: true, reason: 'intentional change',
  });
  for (const invalid of [['--update'], ['--update', '--reason', ' '], ['--reason', 'only a reason']]) assert.throws(() => lockArguments(invalid), /Usage/);
  const before = await fs.readFile(BASELINE);
  await temporaryState(async dir => {
    await assert.rejects(exec(process.execPath, [path.join(ROOT, 'scripts/feature-lock.mjs'), '--update'], {
      cwd: dir, env: previewEnv(dir), timeout: 22000,
    }), { code: 2, stderr: /Usage/ });
  });
  assert.deepEqual(await fs.readFile(BASELINE), before);
});

test('burst accounting considers a rolling second across clock boundaries', () => {
  assert.equal(peakFramesPerSecond([998, 999, 1000, 1001, 1002, 1003, 2003].map(at => ({ at }))), 6);
  assert.equal(peakFramesPerSecond([0, 250, 500, 750, 1000, 1250].map(at => ({ at }))), 4);
  assert.equal(peakFramesPerSecond([]), 0);
});

test('idle stream accounting ends at its own deadline even when another probe is still running', () => {
  const chunks = [
    { at: 99, bytes: 400 },
    { at: 100, bytes: 225 },
    { at: 15_500, bytes: 8 },
    { at: 20_099, bytes: 180 },
    { at: 20_100, bytes: 8192 },
  ];
  const frames = chunks.map(({ at }) => ({ at, event: at === 15_500 ? 'comment' : 'patch' }));
  assert.deepEqual(summarizeIdleStream({ frames, chunks }, 100, 20_100), { events: 2, bytes: 413 });
});

test('GUI performance probe skips absent dependencies before opening a browser', async () => {
  await temporaryState(async dir => {
    const playwrightPath = path.join(dir, 'playwright.mjs');
    const executablePath = path.join(dir, 'missing-chromium');
    const options = { playwrightPath, executablePath };
    const check = () => measureGuiIdle(LOCAL_TEST_URL, previewEnv(dir), options);
    assert.deepEqual(await check(), { unavailable: 'Playwright entry file is missing' });
    await fs.writeFile(playwrightPath, `export const chromium = {
      launch({ executablePath }) {
        if (executablePath) throw new Error('unexpected launch of explicit executable');
        throw new Error("browserType.launch: Executable doesn't exist at /fixture/headless-shell");
      },
    };`);
    assert.deepEqual(await check(), { unavailable: 'Chromium executable is missing' });
    assert.deepEqual(await measureGuiIdle(LOCAL_TEST_URL, previewEnv(dir), { playwrightPath }),
      { unavailable: 'Playwright Chromium executable is missing' });
  });
});

// Identify only the detached process owned by this invocation, using its unique
// working directory, exact CLI and the stdout file the app attached.
async function ownedAppPids(dir) {
  const log = path.join(dir, 'app-hub.log');
  const pids = [];
  for (const entry of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const proc = `/proc/${entry}`;
    if (await fs.readlink(`${proc}/cwd`).catch(() => null) !== dir) continue;
    if (await fs.readlink(`${proc}/fd/1`).catch(() => null) !== log) continue;
    const command = await fs.readFile(`${proc}/cmdline`, 'utf8').catch(() => '');
    const [, script, commandName] = command.split('\0');
    if (script === cliPath(ROOT) && commandName === 'serve') pids.push(Number(entry));
  }
  return pids;
}

async function headlessApp(dir, args, env) {
  await assert.rejects(runCli(dir, ['app', ...args], env), error => {
    assert.equal(error.code, 2, 'headless app must return the normal no-window status');
    assert.match(error.stderr, /no desktop display/);
    assert.doesNotMatch(error.stderr, /STATE_DIR is not defined/);
    return true;
  });
}

test('app starts a real private hub without a display and --url reuses it', {
  skip: process.platform !== 'linux' && 'Linux headless launcher and procfs ownership check',
}, async t => {
  await temporaryState(async dir => {
    try {
      let url;
      await assert.rejects(runCli(dir, ['app', '--port', '0']), error => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /no desktop display/);
        assert.doesNotMatch(error.stderr, /STATE_DIR is not defined/);
        url = error.stdout.match(/Started the TEHarness hub at (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
        assert.ok(url, 'app reported the started hub');
        return true;
      });
      const owned = await ownedAppPids(dir);
      assert.equal(owned.length, 1, 'app starts one detached process in the private state directory');
      t.diagnostic(`Owned app preview PID ${owned[0]} at ${url}`);
      assert.equal((await jsonRequest(url, '/health')).json.execMode, 'preview');
      assert.ok((await fs.stat(path.join(dir, 'app-hub.log'))).isFile());
      await headlessApp(dir, ['--url', url]);
      assert.deepEqual(await ownedAppPids(dir), owned, 'connecting to an existing hub must not start a second hub');
    } finally {
      const owned = await ownedAppPids(dir);
      for (const pid of owned) process.kill(pid, 'SIGTERM');
      try {
        await waitFor(async () => (await ownedAppPids(dir)).length === 0, 'owned app hub exit');
      } catch (error) {
        for (const pid of await ownedAppPids(dir)) process.kill(pid, 'SIGKILL');
        await waitFor(async () => (await ownedAppPids(dir)).length === 0, 'owned app hub forced exit');
        throw error;
      }
    }
  });
});

async function previewState(url) {
  const state = await jsonRequest(url, '/api/state');
  assert.equal(state.status, 200);
  return state.json;
}

function assertApiSettings(state, apiUrl) {
  assert.equal(state.teciApiEnabled, true);
  assert.equal(state.telogins.teciApi.url, apiUrl);
}

test('CLI deployment uses the private state directory, configured API URL and execution mode', async t => {
  await temporaryState(async dir => {
    const apiUrl = `${LOCAL_TEST_URL}/api/v1/teci`;
    const stateFile = path.join(dir, 'harness-state.json');
    const env = {
      TEHARNESS_TURN_TIMEOUT_SEC: '1973', TEHARNESS_ACT_PERMISSION: 'full',
      TECI_API_URL: `${LOCAL_TEST_URL}/unused-env-default`,
    };
    const cfg = {
      args: ['--teci-api', '--api-url', apiUrl], env,
      onPid: (pid, url) => t.diagnostic(`Private deployment hub PID ${pid} at ${url}`),
    };
    const first = await withPreview(ROOT, dir, async url => {
      const state = await previewState(url);
      assertApiSettings(state, apiUrl);
      assert.equal(state.execMode, 'preview');
      await waitFor(async () => (await fs.stat(stateFile).catch(() => null))?.isFile(), 'initial persisted state');
      return { timeout: state.turnTimeoutSec, permission: state.actPermission };
    }, cfg);
    await withPreview(ROOT, dir, async url => {
      const state = await previewState(url);
      assertApiSettings(state, apiUrl);
      assert.equal(state.execMode, 'preview');
      assert.equal(state.turnTimeoutSec, first.timeout);
      assert.equal(state.actPermission, first.permission);
      assert.equal((await settings(url, { turnTimeoutSec: 1200, actPermission: 'ask' })).status, 200);
      await waitFor(async () => {
        const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        return saved.turnTimeoutSec === 1200 && saved.actPermission === 'ask';
      }, 'saved settings override');
    }, { ...cfg, env: { ...env, TEHARNESS_TURN_TIMEOUT_SEC: '2400', TEHARNESS_ACT_PERMISSION: 'accept-edits' } });
    await withPreview(ROOT, dir, async url => {
      const state = await previewState(url);
      assertApiSettings(state, apiUrl);
      assert.equal(state.execMode, 'live-cli');
      assert.equal(state.turnTimeoutSec, 1200);
      assert.equal(state.actPermission, 'ask');
      // No turn is dispatched. PATH and HOME are private, with no provider CLIs or credentials.
      assert.deepEqual((await jsonRequest(url, '/health')).json.activeChildPids, []);
    }, { ...cfg, env: { ...env, TEHARNESS_EXEC_MODE: 'live' } });

    await t.test('fresh state honors the deployment turn timeout', () => {
      assert.equal(first.timeout, 1973);
    });
    await t.test('fresh state honors the deployment ACT permission', () => {
      assert.equal(first.permission, 'full');
    });
  });
});

test('real state window returns the last 40 messages with an exact earlier-page count', async t => {
  await temporaryState(async dir => {
    const config = { onPid: pid => t.diagnostic(`Private message window hub PID ${pid}`) };
    await withPreview(ROOT, dir, async url => {
      assert.equal((await jsonRequest(url, '/health')).json.execMode, 'preview');
      await waitFor(async () => (await fs.stat(path.join(dir, 'harness-state.json')).catch(() => null))?.isFile(), 'initial state snapshot');
    }, config);
    const file = path.join(dir, 'harness-state.json');
    const state = JSON.parse(await fs.readFile(file, 'utf8'));
    const persistedLead = state.leads.find(item => item.id === state.activeLeadId) || state.leads[0];
    const leadId = persistedLead.id;
    persistedLead.messages = Array.from({ length: 45 }, (_, i) => ({
      id: `fixture-${i}`, role: 'user', text: `Synthetic message ${i}`,
    }));
    await fs.writeFile(file, JSON.stringify(state));
    await withPreview(ROOT, dir, async url => {
      const lead = (await previewState(url)).leads.find(item => item.id === leadId);
      validateWindow(lead);
      assert.equal(lead.messageCount, 45);
      assert.equal(lead.messagesOmitted, 5);
      assert.equal(lead.messages[0].id, 'fixture-5');
      assert.equal(lead.messages.at(-1).id, 'fixture-44');
      const older = await jsonRequest(url, `/api/leads/${encodeURIComponent(leadId)}/messages?before=5`);
      assert.equal(older.status, 200);
      assert.deepEqual(older.json.messages.map(message => message.id), ['fixture-0', 'fixture-1', 'fixture-2', 'fixture-3', 'fixture-4']);
    }, config);
  });
});

test('a non-modifier guard on the Alt-shortcut gate (an IME isComposing check) is not a removed shortcut', async () => {
  await temporaryState(async dir => {
    const { stdout } = await runCli(dir, ['--help']);
    const { inventory: original } = inspectSources(ROOT, stdout);
    for (const sub of ['bin', 'server', 'web', 'tui']) await fs.cp(path.join(ROOT, sub), path.join(dir, sub), { recursive: true });
    const file = path.join(dir, 'web/app.js');
    const source = await fs.readFile(file, 'utf8');
    const gate = /if \((e\.altKey && !e\.ctrlKey && !e\.metaKey)( && !e\.isComposing)?\) \{/;
    assert.match(source, gate);
    await fs.writeFile(file, source.replace(gate, (_m, mods, ime) => `if (${mods}${ime ? '' : ' && !e.isComposing'}) {`));
    const { inventory } = inspectSources(dir, stdout);
    assert.deepEqual(inventoryChanges(original, inventory).removed.filter(item => item.startsWith('guiKeys:')), []);
    assert.ok(inventory.guiKeys.includes('e.altKey && !e.ctrlKey && !e.metaKey: f'));
  });
});
