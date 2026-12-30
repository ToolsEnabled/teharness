import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkGuiCompositorPerf,
  scanCssCompositorViolations,
  scanJsCompositorViolations,
} from '../scripts/lib/gui-compositor-gate.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('repo web/ assets pass generic WebKitGTK compositor & typing performance gate', () => {
  const res = checkGuiCompositorPerf(REPO_ROOT);
  assert.equal(res.ok, true, `Expected 0 compositor perf violations, got:\n${res.violations.join('\n')}`);
  assert.ok(res.scannedFiles >= 10, `Expected >=10 web assets scanned, got ${res.scannedFiles}`);
});

test('CSS compositor gate rejects animated @property, infinite paint keyframes, scroll mask-image, and :has(:hover)', () => {
  const badCss = `
    @property --spin { syntax: "<angle>"; initial-value: 0deg; inherits: false; }
    @keyframes spinBeam { to { --spin: 360deg; } }
    @keyframes shimmer { 0% { background-position: 100% 0; } 100% { background-position: -100% 0; } }
    @keyframes pulse { 0% { box-shadow: 0 0 0 0 #fff; } 100% { box-shadow: 0 0 0 6px transparent; } }
    .composer-box:focus-within::before { animation: spinBeam 5s linear infinite; }
    .msg-live-status { animation: shimmer 2s linear infinite; }
    .lead-dot.is-working { animation: pulse 2s ease infinite; }
    .chat-stream { mask-image: linear-gradient(to bottom, transparent, #000 12px); }
    .kpi-grid:has(> :hover) > :not(:hover) { opacity: 0.85; }
  `;
  const violations = scanCssCompositorViolations('web/bad.css', badCss);
  assert.ok(violations.some((v) => v.includes('@property --spin')), 'must catch animated @property');
  assert.ok(violations.some((v) => v.includes("'shimmer'") && v.includes('background-position')), 'must catch infinite background-position shimmer');
  assert.ok(violations.some((v) => v.includes("'pulse'") && v.includes('box-shadow')), 'must catch infinite box-shadow pulse');
  assert.ok(violations.some((v) => v.includes("'.chat-stream'")), 'must catch mask-image on .chat-stream');
  assert.ok(violations.some((v) => v.includes(':has(> :hover)')), 'must catch :has(> :hover)');

  const goodCss = `
    @keyframes ring { 0% { transform: scale(1); opacity: 0.9; } 100% { transform: scale(2); opacity: 0; } }
    .lead-dot::after { animation: ring 2s ease-out infinite; }
    @keyframes pop { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
    .modal-card { animation: pop 180ms ease; }
  `;
  assert.deepEqual(scanCssCompositorViolations('web/good.css', goodCss), []);
});

test('JS compositor gate rejects document.body subtree MutationObserver and pointermove synchronous layout reads', () => {
  const badJs = `
    mo.observe(document.body, { subtree: true, childList: true, attributes: true });
    document.addEventListener('pointermove', (ev) => {
      const r = ev.target.getBoundingClientRect();
      ev.target.style.setProperty('--mx', r.left + 'px');
    }, { passive: true });
  `;
  const violations = scanJsCompositorViolations('web/bad.js', badJs);
  assert.ok(violations.some((v) => v.includes('document.body')), 'must catch document.body subtree observer');
  assert.ok(violations.some((v) => v.includes('getBoundingClientRect')), 'must catch pointermove getBoundingClientRect');

  const goodJs = `
    obs.observe(document.getElementById('chat-transcript'), { subtree: true, childList: true });
    document.addEventListener('click', (ev) => ev.target.classList.add('active'), { passive: true });
  `;
  assert.deepEqual(scanJsCompositorViolations('web/good.js', goodJs), []);
});

test('checkGuiCompositorPerf reports violations cleanly on a fixture directory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-comp-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'web', 'bad.css'), '@keyframes p { to { box-shadow: 0 0 8px #000; } } .x { animation: p 1s infinite; }');
  const res = checkGuiCompositorPerf(dir);
  assert.equal(res.ok, false);
  assert.ok(res.violations.length >= 1);
});
