// Terminal menus: one layout and one set of movement keys for every menu.
//
// Each menu is a framed box: title row (name left, position or count right), its rows, and a key bar
// pinned to the bottom that always ends with the way out. These checks render every menu at the
// supported terminal sizes and drive the real key handler.
import assert from 'node:assert/strict';
import test from 'node:test';

import { formatDurationSec, parseMaxContinuations, parseTurnTimeoutSec } from '../server/lib/turn-defaults.mjs';
import { loadTui } from './ui-vm.mjs';

const SIZES = [[144, 40], [120, 34], [100, 28], [96, 30], [80, 24], [60, 20], [40, 16]];
const MENUS = ['accounts', 'help', 'palette', 'spawn', 'offload', 'model', 'settings', 'board', 'resume',
  'computers', 'passkey', 'queue', 'needs', 'vault', 'workspace-list', 'cli-limits', 'messages'];
// Menus that always show a selected row with this fixture.
const SELECTABLE = ['accounts', 'palette', 'spawn', 'offload', 'model', 'settings', 'board', 'computers', 'passkey',
  'needs'];

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const key = (name, extra = {}) => ['', { name, ...extra }];
const type = (tui, text) => { for (const ch of text) tui.handleKey(ch, { name: ch }); };

function fixtureState() {
  const at = (minute) => Date.UTC(2026, 11, 4, 2, minute);
  const models = (ids) => ids.map((id) => ({ id, label: id, efforts: ['low', 'medium', 'high'] }));
  return {
    activeLeadId: 'lead-main',
    sideLeadIds: [],
    execMode: 'preview',
    providers: {
      antigravity: { id: 'antigravity', name: 'Antigravity', short: 'AGY', models: models(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen']) },
      codex: { id: 'codex', name: 'Codex CLI', short: 'CDX', models: models(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra']) },
      claude: { id: 'claude', name: 'Claude Code', short: 'CLD', models: models(['claude-opus-5-5', 'claude-sonnet-5-5']) },
    },
    board: [1, 2, 3, 4, 5].map((n) => ({ at: at(n), tag: 'note', author: `lead-${n}`, text: `Board entry number ${n} for the shared cross-lead board.` })),
    leads: [{
      id: 'lead-main', name: 'Main Lead', provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', status: 'idle', branch: 'main',
      workers: [],
      asks: [1, 2, 3].map((n) => ({ id: `ask-${n}`, summary: `Question ${n}`, at: at(n) })),
      messages: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `m${n}`, role: n % 2 ? 'user' : 'assistant', text: `Message number ${n}` })),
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
  tui.ui.view = 'leads';
  tui.ui.server = fixtureState();
  return tui;
}

// The open menu: its frame, the rows inside its border, and the title / key bar rows.
function menuBox(tui, width, height) {
  const frame = tui.buildFrame(width, height);
  const rows = frame.map(tui.stripAnsi);
  let box = null;
  rows.forEach((row, top) => {
    for (let col = row.indexOf('╭'); col >= 0; col = row.indexOf('╭', col + 1)) {
      const right = row.indexOf('╮', col);
      if (right < 0) continue;
      let bottom = top + 1;
      while (bottom < rows.length && rows[bottom][col] === '│') bottom += 1;
      if (bottom < rows.length && rows[bottom][col] === '╰' && (!box || bottom - top > box.bottom - box.top)) box = { top, bottom, col, right };
    }
  });
  assert.ok(box, `a framed menu at ${width}x${height} (${tui.ui.modal})`);
  const inner = rows.slice(box.top + 1, box.bottom).map((row) => row.slice(box.col + 1, box.right));
  const content = inner.filter((row) => row.trim());
  return { frame, rows, box, inner, content, title: content[0] || '', keys: (content[content.length - 1] || '').trim() };
}

const position = (tui) => {
  const match = /(\d+)\/(\d+)/.exec(menuBox(tui, 144, 40).title);
  assert.ok(match, `position tag in the title of ${tui.ui.modal}`);
  return [Number(match[1]), Number(match[2])];
};

test('every menu is framed, fits the terminal, shows its selection and ends with a way out at every size', () => {
  const tui = makeTui();
  for (const menu of MENUS) {
    for (const [width, height] of SIZES) {
      for (const index of [0, 3, 9999]) {
        tui.ui.modal = menu;
        tui.ui.modalIdx = index;
        tui.ui.settingsIdx = index;
        tui.ui.modalQuery = '';
        const where = `${menu} at ${width}x${height}, row ${index}`;
        const { frame, box, inner, title, keys } = menuBox(tui, width, height);
        assert.equal(frame.length, height, where);
        assert.ok(frame.every((line) => tui.cellLen(line) === width), `${where}: every row is exactly ${width} cells`);
        assert.ok(box.top >= 0 && box.bottom < height && box.right < width, `${where}: box inside the frame`);
        assert.match(keys, /\bEsc\b/, `${where}: key bar names the way out`);
        assert.ok(!keys.endsWith('…'), `${where}: key bar is never cut (${keys})`);
        if (width >= 60) assert.ok(!title.trimEnd().endsWith('…'), `${where}: title is whole (${title.trim()})`);
        if (SELECTABLE.includes(menu)) assert.ok(inner.some((row) => /^ {1,2}▸ /.test(row)), `${where}: selected row is on screen`);
      }
    }
  }
});

test('the key bar drops whole hints, never part of one, and keeps the way out last', () => {
  const tui = makeTui();
  for (const menu of ['accounts', 'palette', 'model', 'settings', 'passkey', 'computers', 'help']) {
    tui.ui.modal = menu;
    tui.ui.modalIdx = 0;
    const wide = menuBox(tui, 144, 40).content.slice(-2).join(' · ');
    const wideHints = new Set(wide.split(' · ').map((hint) => hint.trim()).filter(Boolean));
    for (const [width, height] of [[80, 24], [60, 20], [40, 16]]) {
      const { keys } = menuBox(tui, width, height);
      const hints = keys.split(' · ').map((hint) => hint.trim());
      assert.match(hints[hints.length - 1], /^Esc /, `${menu} ${width}x${height}: Esc is the last hint`);
      for (const hint of hints) assert.ok(wideHints.has(hint), `${menu} ${width}x${height}: "${hint}" is a whole hint`);
    }
  }
});

test('Home, End, PgUp, PgDn, arrows and the wheel move the same way in every list menu', async () => {
  const openers = {
    palette: (tui) => tui.handleKey(...key('p', { ctrl: true })),
    model: (tui) => tui.handleKey(...key('m', { meta: true })),
    accounts: (tui) => tui.handleKey(...key('a', { meta: true })),
    settings: (tui) => tui.handleKey(',', { name: ',', meta: true, sequence: '\x1b,' }),
    board: (tui) => tui.handleSlashCommand('/board'),
    needs: (tui) => tui.handleSlashCommand('/needs'),
    messages: (tui) => tui.handleSlashCommand('/messages'),
  };
  for (const [menu, open] of Object.entries(openers)) {
    const tui = makeTui();
    await open(tui);
    await settle();
    assert.equal(tui.ui.modal, menu, `${menu} opens`);
    const count = position(tui)[1];
    assert.ok(count >= 3, `${menu}: fixture has several rows (${count})`);
    const press = (name) => { tui.handleKey(...key(name)); return position(tui)[0]; };
    assert.equal(press('end'), count, `${menu}: End goes to the last row`);
    assert.equal(press('down'), 1, `${menu}: Down wraps from the last row to the first`);
    assert.equal(press('up'), count, `${menu}: Up wraps from the first row to the last`);
    assert.equal(press('home'), 1, `${menu}: Home goes to the first row`);
    const paged = press('pagedown');
    assert.ok(paged > 1 && paged <= count, `${menu}: PgDn moves down and stays in range (${paged}/${count})`);
    for (let i = 0; i < count; i += 1) press('pagedown');
    assert.equal(position(tui)[0], count, `${menu}: PgDn stops at the last row`);
    for (let i = 0; i < count; i += 1) press('pageup');
    assert.equal(position(tui)[0], 1, `${menu}: PgUp stops at the first row`);
    for (let i = 0; i < count + 5; i += 1) press('scroll-down');
    assert.equal(position(tui)[0], count, `${menu}: the wheel stops at the last row`);
    for (let i = 0; i < count + 5; i += 1) press('scroll-up');
    assert.equal(position(tui)[0], 1, `${menu}: the wheel stops at the first row`);
    tui.handleKey(...key('escape'));
    assert.equal(tui.ui.modal, null, `${menu}: Esc closes`);
  }
});

test('the key that opens a menu also closes it', () => {
  const toggles = {
    palette: key('p', { ctrl: true }),
    spawn: key('n', { meta: true }),
    model: key('m', { meta: true }),
    accounts: key('a', { meta: true }),
    settings: [',', { name: ',', meta: true, sequence: '\x1b,' }],
    help: key('f1'),
  };
  for (const [menu, press] of Object.entries(toggles)) {
    const tui = makeTui();
    tui.handleKey(...press);
    assert.equal(tui.ui.modal, menu, `${menu} opens`);
    tui.handleKey(...press);
    assert.equal(tui.ui.modal, null, `${menu} closes on the same key`);
  }
});

test('Help lists every shortcut group, scrolls, and filters as you type', () => {
  const tui = makeTui();
  tui.handleKey(...key('f1'));
  assert.equal(tui.ui.modal, 'help');
  const range = () => /(\d+)–(\d+) of (\d+)/.exec(menuBox(tui, 80, 24).title).slice(1).map(Number);
  const [first, last, total] = range();
  assert.equal(first, 1);
  assert.ok(last < total, 'Help is longer than an 80x24 terminal, so it scrolls');
  tui.handleKey(...key('pagedown'));
  assert.ok(range()[0] > 1, 'PgDn scrolls Help');
  tui.handleKey(...key('end'));
  assert.equal(range()[1], total, 'End shows the last shortcut');
  assert.match(menuBox(tui, 80, 24).inner.join('\n'), /Exit TEHarness/);
  tui.handleKey(...key('home'));
  assert.equal(range()[0], 1, 'Home returns to the top');

  const whole = menuBox(tui, 144, 60).inner.join('\n');
  for (const group of ['CHAT', 'LEADS & PANES', 'VIEWS', 'MENUS', 'COPY & SELECT', 'ENGINE', 'WORKERS TAB', 'DIFFS TAB', 'SYSTEM TAB', 'EXIT']) {
    assert.ok(whole.includes(group), `Help has the ${group} group`);
  }
  assert.ok(whole.includes('Ctrl+\\ '), 'the side-chat shortcut shows one backslash');

  type(tui, 'side');
  assert.equal(tui.ui.modalQuery, 'side');
  const filtered = menuBox(tui, 100, 28);
  assert.match(filtered.title, /matched/);
  assert.match(filtered.inner.join('\n'), /Show \/ hide side chat/);
  assert.doesNotMatch(filtered.inner.join('\n'), /Command palette/);
  assert.match(filtered.keys, /Esc clear filter$/);
  tui.handleKey(...key('escape'));
  assert.equal(tui.ui.modal, 'help', 'Esc clears the filter first');
  assert.equal(tui.ui.modalQuery, '');
  type(tui, 'q');
  assert.equal(tui.ui.modal, 'help', 'letters type into the filter');
  assert.equal(tui.ui.modalQuery, 'q');
  tui.handleKey(' ', { name: 'space' });
  assert.equal(tui.ui.modal, 'help', 'Space inside a filter types a space');
  assert.equal(tui.ui.modalQuery, 'q ');
  tui.handleKey(...key('escape'));
  tui.handleKey(...key('escape'));
  assert.equal(tui.ui.modal, null, 'Esc closes Help');
  for (const press of [[' ', { name: 'space' }], key('return'), ['?', { name: '?', meta: true, sequence: '\x1b?' }]]) {
    tui.handleKey(...key('f1'));
    assert.equal(tui.ui.modal, 'help');
    tui.handleKey(...press);
    assert.equal(tui.ui.modal, null, `${press[1].name} closes Help when nothing is typed`);
  }
});

test('the palette lists each command with its shortcut in a right-hand column and filters on either', () => {
  const tui = makeTui();
  tui.handleKey(...key('p', { ctrl: true }));
  const row = menuBox(tui, 100, 28).inner.find((line) => line.includes('Spawn New Direct Lead'));
  assert.ok(row, 'Spawn command is listed');
  assert.match(row.trimEnd(), /Spawn New Direct Lead {2,}\/spawn · Alt\+N$/);
  type(tui, 'alt+n');
  const filtered = menuBox(tui, 100, 28);
  assert.match(filtered.inner.join('\n'), /Spawn New Direct Lead/);
  assert.match(filtered.title, /matched/);
});

test('Settings shows whole choices at every width and names what Enter does', () => {
  const tui = makeTui();
  tui.handleKey(',', { name: ',', meta: true, sequence: '\x1b,' });
  const choices = (width, height, label) => {
    const row = menuBox(tui, width, height).inner.find((line) => line.includes(label));
    assert.ok(row, `${label} row at ${width}x${height}`);
    return row.slice(row.indexOf(label) + label.length).trim().split(/\s+/).filter(Boolean);
  };
  for (const label of ['Exec Mode', 'ACT Perm', 'Time Limit']) {
    const all = new Set([...choices(144, 40, label), '‹', '›']);
    for (const [width, height] of [[80, 24], [60, 20], [40, 16]]) {
      for (const choice of choices(width, height, label)) assert.ok(all.has(choice), `${label} at ${width}x${height}: "${choice}" is a whole choice`);
    }
  }
  assert.match(menuBox(tui, 100, 28).keys, /Enter next choice/);
  for (let i = 0; i < 6; i += 1) tui.handleKey(...key('down'));
  assert.match(menuBox(tui, 100, 28).inner.find((line) => /^ {1,2}▸ /.test(line)), /Computers/);
  assert.match(menuBox(tui, 100, 28).keys, /Enter open computers/);
});

test('Accounts keeps quota, priority and the ON/OFF switch on a narrow terminal', () => {
  const tui = makeTui();
  tui.handleKey(...key('a', { meta: true }));
  for (const [width, height] of [[144, 40], [80, 24], [60, 20], [40, 16]]) {
    const { inner, title } = menuBox(tui, width, height);
    const [, total] = /(\d+)\/(\d+)/.exec(title).slice(1).map(Number);
    const accountRows = inner.filter((line) => /#\d/.test(line));
    assert.ok(accountRows.length >= Math.min(total, 4), `${width}x${height}: accounts are listed (${accountRows.length} of ${total})`);
    for (const line of accountRows) assert.match(line, /#\d+\s+(ON|OFF) /, `${width}x${height}: ${line.trim()}`);
  }
});

test('an open menu owns the wheel and paging keys: the view behind it never moves', () => {
  for (const menu of [...MENUS, 'needs-item', 'vault-login', 'vault-card', 'workspace-files']) {
    const tui = makeTui();
    tui.ui.modal = menu;
    for (const name of ['scroll-up', 'scroll-down', 'pageup', 'pagedown', 'home', 'end']) {
      tui.ui.scrollOffset = 5;
      tui.ui.sideScrollOffset = 5;
      tui.handleKey(...key(name));
      assert.equal(tui.ui.scrollOffset, 5, `${menu}: ${name} leaves the main view where it was`);
      assert.equal(tui.ui.sideScrollOffset, 5, `${menu}: ${name} leaves the side chat where it was`);
      assert.equal(tui.ui.modal, menu, `${menu}: ${name} keeps the menu open`);
    }
  }
});

test('a menu whose data has not arrived still renders a frame and closes with Esc', () => {
  for (const [menu, label] of [['cli-limits', 'LAUNCH LIMITS'], ['vault', 'TEVAULT']]) {
    const tui = makeTui();
    tui.ui.modal = menu;
    const { inner, keys } = menuBox(tui, 80, 24);
    assert.ok(inner.join('\n').includes(label), `${menu} has its title`);
    assert.match(keys, /Esc close/);
    tui.handleKey(...key('escape'));
    assert.equal(tui.ui.modal, null, `${menu} closes`);
  }
});

test('no view, slash popup or top bar runs past the edge of a narrow terminal', () => {
  const tui = makeTui();
  for (const [width, height] of [[80, 24], [60, 20], [40, 16]]) {
    for (const view of ['leads', 'workers', 'diffs', 'offload', 'system', 'hero']) {
      tui.ui.view = view;
      tui.ui.draft = '';
      const frame = tui.buildFrame(width, height);
      assert.equal(frame.length, height, `${view} at ${width}x${height}`);
      assert.ok(frame.every((line) => tui.cellLen(line) === width), `${view} at ${width}x${height}: every row is exactly ${width} cells`);
    }
    tui.ui.view = 'leads';
    tui.ui.draft = '/';
    tui.ui.cursor = 1;
    const frame = tui.buildFrame(width, height);
    assert.ok(frame.every((line) => tui.cellLen(line) === width), `slash popup at ${width}x${height}: every row is exactly ${width} cells`);
    assert.match(frame.map(tui.stripAnsi).join('\n'), /\/spawn/, `slash popup at ${width}x${height} lists commands`);
  }
});

test('Hero follows Instances and Builder while Alt+6 still opens Hero', () => {
  const tui = makeTui();
  const bar = tui.buildFrame(180, 40).slice(0,2).map(tui.stripAnsi).join(' ');
  assert.match(bar, /System.*Instances.*Builder.*Hero/);
  tui.handleKey('6', { name: '6', meta: true });
  assert.equal(tui.ui.view, 'hero');
});

test('numeric tab shortcuts stay assigned to their original views after reordering', () => {
  for (const [key, view] of Object.entries({1:'leads',2:'workers',3:'diffs',4:'offload',5:'system',6:'hero'})) {
    const tui = makeTui();
    tui.handleKey(key, {name:key, meta:true});
    assert.equal(tui.ui.view, view);
  }
});
