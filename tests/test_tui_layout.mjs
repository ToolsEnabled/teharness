// Terminal layout finish: what every view and menu owes the reader at every terminal size.
//
//  - On the dark theme every cell outside the Hero screen carries its own background, so a terminal whose own
//    background differs from the theme shows no stray bands or patches.
//  - Names and figures show whole. When a row runs out of room it drops whole parts (a key list, a branch, a
//    folder) before it shortens a name, and a text that is cut ends with … so a cut is never read as the whole.
//  - Columns line up: a column is as wide as its longest entry, measured over all rows first.
//
// The Hero screen itself is locked and is not touched by any of this (scripts/hero-lock.mjs is its gate); the
// checks here only make sure drawing other views or a menu does not change what the Hero draws afterwards.
import assert from 'node:assert/strict';
import test from 'node:test';

import { formatDurationSec, parseMaxContinuations, parseTurnTimeoutSec } from '../server/lib/turn-defaults.mjs';
import { loadTui } from './ui-vm.mjs';

const SIZES = [[144, 40], [120, 34], [100, 28], [96, 30], [80, 24], [60, 20], [40, 16]];
const VIEWS = ['leads', 'workers', 'diffs', 'offload', 'system', 'hero'];
const TABS = ['Leads', 'Workers', 'Changes', 'Offload', 'System', 'Hero', 'Instances', 'Builder'];

const LEAD_NAME = 'Release Bridge Lead';
const SIDE_NAME = 'Contract Core Lead';
const BRANCH = 'feat/placement-router-v1';
const UNIT_NAMES = ['Gate Router', 'Verifier Pool (16n)', 'Bridge Lead (stream json)', 'Worker Pool', 'Parallel Sweepers',
  'Lead Review Coordinator 4n'];
const UNIT_SAVED = ['0K', '-640K', '-920K', '-1.2M', '-870K', '-1.5M'];

function fixtureState() {
  const at = (minute) => Date.UTC(2026, 11, 4, 2, minute);
  const models = (ids) => ids.map((id) => ({ id, label: id, short: id, efforts: ['low', 'medium', 'high'] }));
  const longCode = "    return { offloaded: false, failClosed: true, reason: 'POLICY_DEFAULT', detail: describePlacement(plan) };";
  const diff = (file, added, removed) => ({
    file, added, removed, status: 'modified',
    hunk: ['@@ -84,6 +84,9 @@ export function classifyTaskPlacement(promptText, opts) {', '   const plan = preflight(promptText);',
      '-    return { offloaded: false };', `+${longCode}`, '+    // keep going', '   }'].join('\n'),
  });
  return {
    activeLeadId: 'lead-main',
    sideLeadIds: ['lead-side'],
    execMode: 'preview',
    providers: {
      antigravity: { id: 'antigravity', name: 'Antigravity', short: 'AGY', models: models(['gemini-4-neon', 'gemini-4-carbon']) },
      codex: { id: 'codex', name: 'Codex CLI', short: 'CDX', models: models(['gpt-6.2-sol', 'gpt-6.2-astra']) },
      claude: { id: 'claude', name: 'Claude Code', short: 'CLD', models: models(['claude-opus-5-5', 'claude-sonnet-5-5']) },
    },
    telogins: {
      accounts: [
        { id: 'acc-agy', provider: 'antigravity', short: 'AGY', label: 'Antigravity (agy)', authKind: 'local-cli', cliBin: 'agy', cliDetected: true, enabled: true, priority: 1, quotaRemainingPct: 76, note: 'Local CLI through its native protocol and headless subagents (no token reads)' },
        { id: 'acc-cdx', provider: 'codex', short: 'CDX', label: 'Codex CLI (codex)', authKind: 'local-cli', cliBin: 'codex', cliDetected: true, enabled: true, priority: 2, quotaRemainingPct: 68 },
        { id: 'acc-cld', provider: 'claude', short: 'CLD', label: 'Claude Code (claude)', authKind: 'local-cli', cliBin: 'claude', cliDetected: false, enabled: true, priority: 3, quotaRemainingPct: 54 },
      ],
    },
    board: [1, 2, 3].map((n) => ({ id: `b-${n}`, at: at(n), tag: n === 2 ? 'VERIFICATION' : 'NOTE', author: `lead-${n}`,
      text: `Board entry number ${n} for the shared cross-lead board, long enough to need the whole row and then some more.` })),
    activationLayer: {
      preset: 'auto', riskContext: 'standard',
      units: UNIT_NAMES.map((name, i) => ({
        id: `unit-${i}`, name, a_u: [0.96, 0.88, 0.81, 0.58, 0.52, 0.24][i], t_wake: [0.25, 0.54, 0.64, 0.71, 0.7, 0.82][i],
        t_sleep: [0.17, 0.46, 0.56, 0.63, 0.62, 0.74][i], state: i < 3 ? 'AWAKE' : 'SLEEP', wakeRatePct: [98, 42, 31, 24, 18, 5][i],
        sleepSavedK: [0, 640, 920, 1200, 870, 1500][i], d_escalate: 0,
      })),
    },
    offloadPolicy: {
      metrics: { offloadPct: 0, dollarsSavedToday: 0 },
      taskClasses: [
        { id: 'verify', label: 'Verification & Test Drafts', route: 'teci-api', lcb95: 0.94, n: 0, avgLatencyMs: null, status: 'qualified' },
        { id: 'deploy', label: 'Deploy / Auth / Billing / Secrets', route: 'frontier', lcb95: null, n: 0, avgLatencyMs: null, status: 'fail-closed' },
      ],
    },
    leads: [{
      id: 'lead-main', name: LEAD_NAME, provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', status: 'idle', mode: 'ACT',
      branch: BRANCH, workspace: '~/workspace/product', offloadPct: 0, tokensSavedK: 0, tokensUsed: 0,
      workers: [
        { id: 'w-1', name: 'contract-verifier', placement: 'teci', nodes: 16, status: 'done', elapsedSec: 0.84, checks: ['preflight-0-open', 'no-secrets'], computerId: 'local', computerName: 'This computer', folder: '~/workspace/product' },
        { id: 'w-2', name: 'relay-check', placement: 'frontier', nodes: 1, status: 'done', elapsedSec: 19.2, checks: ['handshake-test', 'no-token-read'], computerId: 'local', computerName: 'This computer', folder: '~/workspace/product' },
        { id: 'w-3', name: 'schema-guard-check', placement: 'teci', nodes: 4, status: 'done', elapsedSec: 0.31, checks: ['json-strict', 'anti-repeat'], computerId: 'local', computerName: 'This computer', folder: '~/workspace/product' },
      ],
      diffs: [diff('server/lib/fx-contract.mjs', 142, 11), diff('server/lib/telogins-local.mjs', 68, 0), diff('server/lib/placement-router.mjs', 12, 3)],
      asks: [{ id: 'ask-1', worker: 'worker-offload-client', at: at(1), summary: 'Enable the optional hosted preview for checkable micro-contracts?', options: ['Keep local only', 'Enable'], resolved: false }],
      messages: [1, 2, 3, 4].map((n) => ({ id: `m${n}`, role: n % 2 ? 'user' : 'assistant', text: `Message number ${n} with enough words to wrap on a narrow terminal.` })),
    }, {
      id: 'lead-side', name: SIDE_NAME, provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', status: 'idle', mode: 'ACT',
      branch: 'feat/contract-core', workspace: '~/workspace/product', offloadPct: 0, tokensSavedK: 0, tokensUsed: 0,
      workers: [], diffs: [], asks: [],
      messages: [{ id: 's1', role: 'user', text: 'Keep the default path direct.' }, { id: 's2', role: 'assistant', text: 'Done. The default path is direct.' }],
    }],
  };
}

function makeTui() {
  const tui = loadTui({
    fetch: async () => Response.json({ ok: true, items: [] }),
    createAwayView: () => ({ banner: null, dismiss() { return false; }, scroll() { return false; }, saveExit() {} }),
    globals: {
      setInterval: () => ({ unref() {} }), setTimeout: () => ({ unref() {} }), clearTimeout() {},
      formatDurationSec, parseMaxContinuations, parseTurnTimeoutSec,
    },
  });
  tui.ui.connected = true;
  tui.ui.theme = 'dark';
  tui.ui.themeExplicit = true;
  tui.ui.server = fixtureState();
  return tui;
}

function draw(tui, view, width, height, { modal = null, draft = '' } = {}) {
  tui.ui.view = view;
  tui.ui.modal = modal;
  tui.ui.modalIdx = 0;
  tui.ui.draft = draft;
  tui.ui.cursor = draft.length;
  const frame = tui.buildFrame(width, height);
  return { frame, rows: frame.map(tui.stripAnsi) };
}

// Cells drawn without a background colour of their own (they would show the terminal's default background).
function bareCells(tui, row) {
  let filled = false;
  let bare = 0;
  for (const part of row.split(/(\x1b\[[0-9;]*m)/)) {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(part);
    if (!sgr) {
      if (!filled) bare += tui.cellLen(part);
      continue;
    }
    const codes = sgr[1] === '' ? [0] : sgr[1].split(';').map(Number);
    for (let i = 0; i < codes.length; i += 1) {
      if (codes[i] === 0 || codes[i] === 49) filled = false;
      else if (codes[i] === 48) { filled = true; i += codes[i + 1] === 2 ? 4 : 2; }
      else if (codes[i] === 38) i += codes[i + 1] === 2 ? 4 : 2;
    }
  }
  return bare;
}
const bareInFrame = (tui, frame) => frame.reduce((sum, row) => sum + bareCells(tui, row), 0);

// Rows of the card whose title row contains `title`: the text between the card's side borders.
function cardRows(tui, rows, title) {
  const top = rows.findIndex((row) => row.includes(title));
  assert.ok(top > 0, `card "${title}"`);
  // The card's own borders: the nearest │ on each side of the title (a rail or a side column may add more).
  const left = rows[top].lastIndexOf('│', rows[top].indexOf(title));
  const right = rows[top].indexOf('│', rows[top].indexOf(title));
  const out = [];
  for (let i = top; i < rows.length && '│├'.includes(rows[i][left]); i += 1) {
    if (rows[i][left] === '│') out.push(rows[i].slice(left + 1, right));
  }
  return out;
}
const endCol = (row, pattern) => {
  const match = pattern.exec(row);
  assert.ok(match, `${pattern} in "${row.trim()}"`);
  return match.index + match[0].length;
};

test('dark theme: every cell of every view, menu and command list carries its own background', () => {
  const tui = makeTui();
  for (const [width, height] of SIZES) {
    for (const view of VIEWS) {
      const { frame } = draw(tui, view, width, height);
      assert.equal(frame.length, height, `${view} at ${width}x${height}: frame height`);
      assert.equal(bareInFrame(tui, frame), 0, `${view} at ${width}x${height}: cells without a background`);
    }
  }
  for (const [width, height] of [[120, 34], [80, 24], [60, 20]]) {
    for (const menu of ['accounts', 'palette', 'help', 'settings', 'model']) {
      for (const view of ['leads', 'hero']) {
        const { frame } = draw(tui, view, width, height, { modal: menu });
        assert.equal(bareInFrame(tui, frame), 0, `${menu} menu over ${view} at ${width}x${height}: cells without a background`);
      }
    }
    const { frame } = draw(tui, 'leads', width, height, { draft: '/' });
    assert.equal(bareInFrame(tui, frame), 0, `command list at ${width}x${height}: cells without a background`);
  }
});

test('the Hero screen draws the same whatever was drawn before it', () => {
  const tui = makeTui();
  for (const theme of ['dark', 'light']) {
    tui.ui.theme = theme;
    for (const [width, height] of [[144, 40], [120, 34], [100, 28], [96, 30], [80, 24]]) {
      const first = draw(tui, 'hero', width, height).frame;
      for (const view of VIEWS) draw(tui, view, width, height);
      draw(tui, 'hero', width, height, { modal: 'accounts' });
      draw(tui, 'leads', width, height, { draft: '/' });
      const again = draw(tui, 'hero', width, height).frame;
      assert.deepEqual(again, first, `${theme} Hero at ${width}x${height} after other views and a menu`);
    }
  }
});

test('the tab bar shows whole tab names at every width and underlines the open tab', () => {
  const tui = makeTui();
  for (const width of [144, 100, 80, 66, 64, 60, 56, 50, 44, 40]) {
    for (const view of VIEWS) {
      const { rows } = draw(tui, view, width, 24);
      const open = TABS[VIEWS.indexOf(view)];
      const where = `${view} at ${width} columns`;
      assert.equal(tui.cellLen(rows[0]), width, `${where}: tab row width`);
      assert.equal(tui.cellLen(rows[1]), width, `${where}: underline row width`);
      const shown = TABS.filter((tab) => new RegExp(`(^|[ ‹])${tab}( |›|$)`).test(rows[0]));
      assert.ok(shown.includes(open), `${where}: the open tab shows whole in "${rows[0].trim()}"`);
      if (width >= 60) assert.deepEqual(shown, TABS, `${where}: every tab shows whole in "${rows[0].trim()}"`);
      else assert.match(rows[0], /[‹›]/, `${where}: tabs off the edge are marked`);
      // No partly shown tab: every word on the row is the wordmark, a whole tab or a pill of the right-hand side.
      for (const tab of TABS) {
        if (shown.includes(tab)) continue;
        for (let cut = 1; cut < tab.length; cut += 1) {
          assert.doesNotMatch(rows[0], new RegExp(` ${tab.slice(0, cut)}$`), `${where}: "${tab}" is not cut at the edge`);
        }
      }
      const lit = /━+/.exec(rows[1]);
      assert.ok(lit, `${where}: lit underline`);
      assert.equal(rows[0].slice(lit.index, lit.index + lit[0].length), ` ${open} `, `${where}: the underline sits under the open tab`);
    }
  }
});

test('Workers view: names show whole, columns line up, and a lead with nothing saved reads 0 tok', () => {
  const tui = makeTui();
  tui.ui.workerFold = 'lead-main:done';
  for (const [width, height] of [[144, 40], [120, 34], [100, 30], [80, 30], [60, 30]]) {
    const { rows } = draw(tui, 'workers', width, height);
    const where = `workers at ${width}x${height}`;
    const dag = cardRows(tui, rows, 'WORKER DAG');
    assert.ok(dag[0].includes(LEAD_NAME.toUpperCase()), `${where}: whole lead name in the card title "${dag[0].trim()}"`);
    assert.match(dag[0], /Dispatch (Local Worker )?\(d\)/, `${where}: dispatch button in the card title`);
    const head = dag.find((row) => row.includes('╭─'));
    assert.ok(head.includes(LEAD_NAME), `${where}: whole lead name in the head row "${head.trim()}"`);
    assert.match(head, /Target: @\S+/, `${where}: labelled target in the head row`);
    assert.doesNotMatch(head, /\S…\S/, `${where}: head row has no text cut inside a word`);
    const workerRows = dag.filter((row) => /[├╰]── ✓/.test(row));
    assert.equal(workerRows.length, 3, `${where}: three worker rows`);
    for (const name of ['contract-verifier', 'relay-check', 'schema-guard-check']) {
      assert.ok(workerRows.some((row) => row.includes(` ${name} `)), `${where}: whole worker name ${name}`);
    }
    const timeEnds = workerRows.map((row) => endCol(row, /\d+(\.\d+)?s(?= |$)/));
    assert.equal(new Set(timeEnds).size, 1, `${where}: worker times end in one column (${timeEnds.join(', ')})`);
    const tagStarts = workerRows.map((row) => row.search(/(TECI|AGY) /));
    assert.equal(new Set(tagStarts).size, 1, `${where}: route tags start in one column (${tagStarts.join(', ')})`);
    for (const row of workerRows) {
      const checks = row.slice(endCol(row, /\d+(\.\d+)?s(?= |$)/)).trim();
      if (checks) assert.match(checks, /^((✓[a-z0-9-]+ ?)+…?|✓\d+ checks?)$/, `${where}: the check list stops at a whole check ("${checks}")`);
    }
    const inspector = cardRows(tui, rows, 'INSPECTOR');
    assert.match(inspector[1], /completed .*TECI 16n .*· 0\.84s/, `${where}: inspector state, route and time show whole`);
  }
  const { rows } = draw(tui, 'workers', 144, 40);
  const summary = cardRows(tui, rows, 'FLEET SUMMARY').filter((row) => /\d+ (working|waiting)/.test(row));
  assert.equal(summary.length, 2, 'fleet summary rows');
  for (const row of summary) {
    assert.match(row, / 0 tok/, `nothing saved reads "0 tok" in "${row.trim()}"`);
    assert.doesNotMatch(row, /-0K/, 'no minus sign on nothing saved');
  }
  assert.ok(summary[0].includes(LEAD_NAME) && summary[0].includes(BRANCH), 'fleet summary shows the whole lead name and branch at 144 columns');
});

test('Offload view: unit names and saved figures show whole and the figures sit on the card edge', () => {
  const tui = makeTui();
  for (const [width, height] of [[144, 40], [120, 34], [100, 28], [80, 24], [60, 20]]) {
    const { rows } = draw(tui, 'offload', width, height);
    const where = `offload at ${width}x${height}`;
    const units = cardRows(tui, rows, 'WAKE / SLEEP').filter((row) => /^ {2}(AWAKE|SLEEP) {2}/.test(row));
    assert.equal(units.length, UNIT_NAMES.length, `${where}: unit rows`);
    units.forEach((row, i) => {
      assert.ok(row.endsWith(`${UNIT_SAVED[i]} `), `${where}: saved figure ${UNIT_SAVED[i]} shows whole at the card edge in "${row.trim()}"`);
      if (width >= 80) assert.ok(row.includes(` ${UNIT_NAMES[i]} `), `${where}: whole unit name "${UNIT_NAMES[i]}" in "${row.trim()}"`);
    });
    const legend = cardRows(tui, rows, 'WAKE / SLEEP').find((row) => row.includes('hysteresis'));
    if (legend) assert.doesNotMatch(legend, /…/, `${where}: the legend uses a wording that fits ("${legend.trim()}")`);
  }
  const title = cardRows(tui, draw(tui, 'offload', 144, 40).rows, 'WAKE / SLEEP')[0];
  assert.match(title, /-5\.1M saved/, 'the header total uses the same number format as the rows');
});

test('Diffs view: file pills show whole around the open file and a cut code line ends with …', () => {
  const tui = makeTui();
  tui.ui.changesLeadId = tui.ui.server.activeLeadId;
  tui.ui.changesSubTab = 'diffs';
  tui.ui.selectedDiffIdx = 0;
  let { rows } = draw(tui, 'diffs', 60, 24);
  let strip = cardRows(tui, rows, 'DIFFS (3)').find((row) => row.includes('[1]'));
  assert.match(strip, / \[1\] fx-contract\.mjs \+142 -11 /, 'the open file pill shows whole');
  assert.match(strip, /›\s*$/, 'files off the right edge are marked');
  assert.doesNotMatch(strip, /\[2\] telogins-local\.mjs \+\d+ ?$|\[2\] tel\S*$/, 'the next pill is not cut');
  tui.ui.selectedDiffIdx = 2;
  ({ rows } = draw(tui, 'diffs', 60, 24));
  strip = cardRows(tui, rows, 'DIFFS (3)').find((row) => row.includes('[3]'));
  assert.match(strip, /^ ?‹ /, 'files off the left edge are marked');
  assert.match(strip, / \[3\] placement-router\.mjs \+12 -3 /, 'the open file pill shows whole after moving right');
  for (const width of [60, 80, 100]) {
    tui.ui.selectedDiffIdx = 0;
    ({ rows } = draw(tui, 'diffs', width, 30));
    const code = cardRows(tui, rows, 'server/lib/fx-contract.mjs');
    const long = code.find((row) => row.includes('+    return { offloaded: false, fail'));
    assert.ok(long, `diffs at ${width}: the long added line is shown`);
    assert.match(long, /…\s*$/, `diffs at ${width}: the cut code line ends with … ("${long.trim()}")`);
    const short = code.find((row) => row.includes('// keep going'));
    assert.doesNotMatch(short, /…/, `diffs at ${width}: a line that fits has no …`);
  }
});

test('Leads view: the ask banner keeps its Approve button and the side chat bar names its lead whole', () => {
  const tui = makeTui();
  for (const width of [144, 100, 80, 60, 40]) {
    const { rows } = draw(tui, 'leads', width, 30);
    const ask = rows.find((row) => row.includes('▲ ASK'));
    assert.ok(ask, `ask banner at ${width} columns`);
    assert.match(ask, /✓ Approve/, `leads at ${width}: Approve stays on the ask banner ("${ask.trim()}")`);
    assert.ok(tui.cellLen(ask) <= width, `leads at ${width}: ask banner fits the terminal`);
  }
  const { rows } = draw(tui, 'leads', 144, 40);
  const bar = rows.find((row) => row.includes('chat w/') || row.includes('Tab →'));
  assert.ok(bar, 'side chat bar');
  assert.ok(bar.includes(SIDE_NAME), `the side chat bar names its lead whole ("${bar.trim().slice(-48)}")`);
});

test('Accounts menu: provider names show whole when the row has room and no row is cut without a mark', () => {
  const tui = makeTui();
  const menuRows = (width, height) => {
    const { rows } = draw(tui, 'leads', width, height, { modal: 'accounts' });
    const top = rows.findIndex((row) => row.includes('LOCAL TELOGINS'));
    const left = rows[top].lastIndexOf('│', rows[top].indexOf('LOCAL TELOGINS'));
    const right = rows[top].indexOf('│', rows[top].indexOf('LOCAL TELOGINS'));
    return rows.filter((row) => row[left] === '│' && row[right] === '│').map((row) => row.slice(left + 1, right));
  };
  for (const [width, height] of [[144, 40], [100, 28], [80, 24]]) {
    const inner = menuRows(width, height);
    for (const name of ['Antigravity (agy)', 'Codex CLI (codex)', 'Claude Code (claude)']) {
      assert.ok(inner.some((row) => row.includes(` ${name} `)), `accounts at ${width}x${height}: whole provider name ${name}`);
    }
  }
  for (const [width, height] of [[80, 24], [60, 20]]) {
    for (const row of menuRows(width, height)) {
      // A row that reaches the last text cell either ends a whole word there or carries the … mark.
      if (/\S $/.test(row) && !/[…─│]\s$/.test(row)) {
        assert.doesNotMatch(row, / (TE|TECI_API_K|optio|Ollam)\s$/, `accounts at ${width}x${height}: row cut without a mark ("${row.trim()}")`);
      }
    }
    const byo = menuRows(width, height).find((row) => row.includes('BYO Local:'));
    if (byo) assert.match(byo, /(TECI Off|…) *$/, `accounts at ${width}x${height}: the BYO row ends at a whole fact ("${byo.trim()}")`);
    const key = menuRows(width, height).find((row) => row.includes('API Key:'));
    if (key) assert.match(key, /(\(x clear\)|toolsenabled\.ai\/account\/#teci-api|set key|Key required) *$/, `accounts at ${width}x${height}: the API key row uses a wording that fits ("${key.trim()}")`);
  }
});

test('narrow terminals: rows shed whole parts instead of ending mid-figure', () => {
  const tui = makeTui();
  for (const width of [60, 48, 40]) {
    const { rows } = draw(tui, 'offload', width, 40);
    const where = `offload at ${width} columns`;
    const gate = cardRows(tui, rows, 'WAKE / SLEEP');
    const units = gate.filter((row) => /^ {2}(AWAKE|SLEEP) {2}/.test(row));
    assert.equal(units.length, UNIT_NAMES.length, `${where}: unit rows`);
    units.forEach((row, i) => {
      assert.ok(row.endsWith(`${UNIT_SAVED[i]} `), `${where}: saved figure ${UNIT_SAVED[i]} shows whole in "${row.trim()}"`);
    });
    const preset = gate.find((row) => row.includes('● Auto'));
    assert.match(preset, /◎ Standard/, `${where}: the risk setting shows whole beside the preset ("${preset.trim()}")`);
    assert.doesNotMatch(preset, /…/, `${where}: the preset row is not cut`);
    const engine = cardRows(tui, rows, 'QUOTA SAVER & OFFLOAD');
    const route = engine.find((row) => row.includes('Route:'));
    assert.match(route, /Local Preview( \(simulation\))?( · 0n \(API off( · saved \d+n)?\))? *$/,
      `${where}: the route row ends at a whole fact ("${route.trim()}")`);
    const saved = engine.find((row) => row.includes('Saved:'));
    assert.match(saved, /0% · \$0\.00 today( · 0 tok)?( …)? *$/, `${where}: the saved row ends at a whole fact ("${saved.trim()}")`);
    for (const row of cardRows(tui, rows, 'LCB PLACEMENT ROUTER').slice(1)) {
      assert.doesNotMatch(row, /(LCB9?5?( 0\.?\d?)?|Front\w*( o\w*)?|n= *\d*)…/, `${where}: no placement figure is cut ("${row.trim()}")`);
    }
  }
  for (const width of [60, 48, 40]) {
    const footer = draw(tui, 'leads', width, 24).rows.at(-1);
    assert.match(footer, /^╰─ Enter( · [^·…─]+)*? · \/ Menu ─+ \/quit ─╯$/, `leads at ${width}: the key row shows whole hints ("${footer}")`);
  }
  tui.ui.changesLeadId = tui.ui.server.activeLeadId;
  tui.ui.changesSubTab = 'diffs';
  const keys = cardRows(tui, draw(tui, 'diffs', 44, 30).rows, 'DIFFS (3)').find((row) => row.includes('File'));
  assert.match(keys, /^ ↑\/↓ File( · (y Copy diff|w Worktree|p PR))*( …)? *$/, `diffs at 44: the key row shows whole hints ("${keys}")`);
});
