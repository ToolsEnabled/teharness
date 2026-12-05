// Live panel scroll (web/app.js): a streaming reply's card is re-rendered on every update; an open Thinking panel or tool list
// keeps the newest steps in view unless the user scrolled it to the middle. Loads the real helpers into a sandbox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
function topLevel(name, kind = 'function') {
  const start = kind === 'function' ? src.indexOf(`\nfunction ${name}(`) : src.indexOf(`\nconst ${name} =`);
  assert.ok(start >= 0, `web/app.js defines ${name}`);
  const end = kind === 'function' ? src.indexOf('\n}\n', start) + 3 : src.indexOf(';\n', start) + 2;
  return src.slice(start, end);
}
const ctx = {};
vm.createContext(ctx);
vm.runInContext([topLevel('LIVE_PANELS', 'const'), topLevel('panelKey'), topLevel('livePanelScroll'), topLevel('restoreLivePanelScroll'),
  'globalThis.api = { LIVE_PANELS, livePanelScroll, restoreLivePanelScroll };'].join('\n'), ctx);
const { livePanelScroll, restoreLivePanelScroll } = ctx.api;

const panel = (msgId, kind, scrollTop, scrollHeight = 600) => ({
  scrollTop, scrollHeight, clientHeight: 220,
  closest: () => ({ dataset: { msgId } }),
  classList: { contains: value => value === 'trace-think-panel' && kind === 'thinking' },
});
const card = (panels) => ({ querySelectorAll: (sel) => { assert.equal(sel, ctx.api.LIVE_PANELS); return panels; } });

test('the thinking panel and the tool list are the live panels', () => {
  assert.equal(ctx.api.LIVE_PANELS, '.trace-think-panel, .trace-tool-list');
});

test('readers keep the first or middle line while panels at the end follow new activity', () => {
  const before = card([panel('a', 'tools', 380), panel('a', 'thinking', 0), panel('b', 'thinking', 150)]);
  const after = [panel('b', 'thinking', 0, 640), panel('a', 'tools', 0, 640), panel('a', 'thinking', 0, 900)];
  restoreLivePanelScroll(card(after), livePanelScroll(before), 'b');
  assert.deepEqual(after.map(p => p.scrollTop), [150, 640, 0]);
});

test('new panels follow a live message and open completed messages at their first line', () => {
  const panels = [panel('live', 'tools', 0, 500), panel('completed', 'tools', 0, 500)];
  restoreLivePanelScroll(card(panels), livePanelScroll(card([])), 'live');
  assert.deepEqual(panels.map(p => p.scrollTop), [500, 0]);
});

test('the streaming update and the full render both restore saved positions', () => {
  assert.match(src, /const panelScroll = livePanelScroll\(liveCard\);\n\s+liveCard\.outerHTML = renderSingleMessageHtml\(lead, lastM, honest\);\n\s+restoreLivePanelScroll\(cached\.el\.lastElementChild, panelScroll,/);
  assert.match(src, /const panelScroll = livePanelScroll\(stream\);\n\s+transcript\.replaceChildren\(bucket\);\n\s+restoreLivePanelScroll\(bucket, panelScroll,/);
});
