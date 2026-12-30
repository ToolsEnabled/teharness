#!/usr/bin/env node
// hero-lock.mjs — keeps the approved terminal Hero banner bar exactly as approved.
//
// Scope (per owner directive 2026-12-20): ONLY the Hero banner animation and what is inside the
// box (the name ToolsEnabled in block letters and the line under it, without colours, circles or movement;
// owner directive 2026-12-23) and the quorum glyph are locked. Everything else on the Hero page — top tabs, chrome,
// left rail, Hero cards, action bar, and bottom dock — is permanently unlocked.
//
// This check fails when anything inside the bar changes:
//   1. source — the Hero bar code regions in tui/teharness-tui.mjs must hash to the approved values;
//   2. boxes  — the Hero banner bar rendered via --snapshot-hero-box from a frozen state at fixed
//               box sizes (dark & light) must hash to the approved values (catching indirect palette/color edits).
//
// Usage:
//   node scripts/hero-lock.mjs                 check (exit 0 = unchanged, 1 = changed, 2 = could not be checked)
//   node scripts/hero-lock.mjs --source-only   check 1 only (no rendering)
//   node scripts/hero-lock.mjs --approve "why" record the current Hero bar as the approved one
//   --root <dir>                               check another copy of the tree
//
// A change to the Hero bar needs a new approval from the product owner. Do not run --approve to make a
// failing gate pass.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const argAfter = (flag) => (argv.indexOf(flag) >= 0 ? argv[argv.indexOf(flag) + 1] : null);
const ROOT = path.resolve(argAfter('--root') || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const TUI = path.join(ROOT, 'tui/teharness-tui.mjs');
const LOCK = path.join(ROOT, 'scripts/hero-lock.json');
const STATE = path.join(ROOT, 'scripts/hero-lock.state.json');
// Each entry pairs a canonical terminal size label with its exact Hero bar dimensions (centerW x fieldRows).
const BOX_SPECS = [
  ['144x40', '118x20'],
  ['120x34', '94x14'],
  ['100x28', '78x12'],
  ['96x30',  '74x11'],
  ['80x24',  '80x9'],
];

// Each region runs from its first line to the closing brace of the named top-level function.
// Note: renderHeroView (Hero cards, action bar, page layout) is intentionally NOT locked.
const REGIONS = [
  { name: 'quorum glyph', from: /^\/\/ 4x4 Quorum Glyph/, endOf: /^function quorumGlyph\(/ },
  { name: 'hero banner box', from: /^const HERO_MARKS = \[/, endOf: /^function renderHeroBannerBox\(/ },
];
const SINGLE_LINES = [];

const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function readSourceHashes() {
  const lines = fs.readFileSync(TUI, 'utf8').split('\n');
  const out = {};
  for (const region of REGIONS) {
    const start = lines.findIndex((l) => region.from.test(l));
    const fn = start < 0 ? -1 : lines.findIndex((l, i) => i >= start && region.endOf.test(l));
    const end = fn < 0 ? -1 : lines.findIndex((l, i) => i > fn && l === '}');
    if (start < 0 || fn < 0 || end < 0) throw new Error(`region "${region.name}" was not found in tui/teharness-tui.mjs`);
    out[region.name] = { lines: end - start + 1, sha256: sha(lines.slice(start, end + 1).join('\n')) };
  }
  for (const single of SINGLE_LINES) {
    const hits = lines.filter((l) => single.match.test(l));
    if (hits.length !== 1) throw new Error(`line "${single.name}" was expected once, found ${hits.length} times`);
    out[single.name] = { lines: 1, sha256: sha(hits[0]) };
  }
  return out;
}

const plainText = (line) => line.replace(/\x1b\[[0-9;]*m/g, '');
const hasName = (rows) => rows.some((line) => /█{8}╗|ToolsEnabled/.test(plainText(line)));

function runSnapshot(args, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TUI, ...args], {
      cwd: ROOT, env: { ...process.env, TZ: 'UTC', NO_COLOR: '' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`rendering ${label} took longer than 30 s`)); }, 30000);
    child.stdout.on('data', (c) => { outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
    child.stderr.on('data', (c) => { errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(outChunks).toString('utf8');
      const err = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0 || !out) reject(new Error(`rendering ${label} failed (exit ${code}): ${err.trim().split('\n').pop() || 'no output'}`));
      else resolve(out);
    });
  });
}

async function readFrameHashes() {
  const stateText = fs.readFileSync(STATE, 'utf8');
  JSON.parse(stateText);
  const server = http.createServer((req, res) => {
    const pathname = String(req.url || '').split('?')[0];
    if (pathname === '/api/state') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(stateText); }
    else if (pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }
    else { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"ok":false}'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const out = {};
  try {
    for (const [size, boxSize] of BOX_SPECS) {
      for (const theme of ['dark', 'light']) {
        const raw = await runSnapshot(['--url', url, '--snapshot-hero-box', boxSize, '--theme', theme], `${size} (${boxSize}) ${theme}`);
        const boxRows = raw.replace(/\n$/, '').split('\n');
        if (!hasName(boxRows)) throw new Error(`the ${size} ${theme} Hero bar does not show the name`);
        if (boxRows.some((line) => /[\u2800-\u28ff●]/.test(line))) throw new Error(`the ${size} ${theme} Hero bar has circles or dots`);
        const canvas = theme === 'light' ? '\x1b[48;2;248;249;251m' : '\x1b[48;2;7;7;9m';
        if (!boxRows.every((line) => line.includes(canvas))) throw new Error(`wrong ${theme} Hero bar background at ${size}`);
        const key = theme === 'dark' ? size : `${size}-light`;
        out[key] = { boxSize, rows: boxRows.length, box: sha(boxRows.join('\n')) };
      }
    }
    // Sanity-check that the unlocked Hero view shows the bar, the cards and the keys, without re-introducing retired controls.
    const mounted = await runSnapshot(['--url', url, '--snapshot-ansi', '144x40', '--view', 'hero', '--theme', 'dark'], '144x40 mount');
    if (!hasName(mounted.split('\n'))) throw new Error('Hero view at 144x40 does not show the bar');
    if (!mounted.includes('CONNECTED MINDS') || !mounted.includes('Alt+7')) throw new Error('the cards or the keys under the bar are missing');
    const plain = mounted.replace(/\x1b\[[0-9;]*m/g, '');
    if (/[◎✦] Manage (?:My )?Leads: (?:OFF|ON)/.test(plain)) throw new Error('retired leads button visible on Hero');
  } finally {
    server.close();
  }
  return out;
}

function compare(kind, approved, current) {
  const changed = [];
  for (const name of new Set([...Object.keys(approved || {}), ...Object.keys(current)])) {
    if (JSON.stringify(approved?.[name]) !== JSON.stringify(current[name])) changed.push(`${kind}: ${name}`);
  }
  return changed;
}

async function main() {
  const sourceOnly = argv.includes('--source-only');
  let source; let frames = null;
  try {
    source = readSourceHashes();
    if (!sourceOnly) frames = await readFrameHashes();
  } catch (err) {
    console.error(`hero-lock: could not be checked — ${err.message}`);
    process.exit(2);
  }

  if (argv.includes('--approve')) {
    const why = String(argAfter('--approve') || '').trim();
    if (!why || why.startsWith('--') || !frames) {
      console.error('hero-lock: --approve needs a reason and a full check (not --source-only)');
      process.exit(2);
    }
    fs.writeFileSync(LOCK, `${JSON.stringify({ approvedAt: new Date().toISOString(), why, scope: 'bar-only', source, frames }, null, 2)}\n`);
    console.log(`hero-lock: approved — ${Object.keys(source).length} source regions, ${Object.keys(frames).length} bar sizes`);
    return;
  }

  let lock;
  try { lock = JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch (err) {
    console.error(`hero-lock: could not be checked — scripts/hero-lock.json is missing or unreadable (${err.code || err.name})`);
    process.exit(2);
  }
  const changed = [...compare('source', lock.source, source), ...(frames ? compare('box', lock.frames, frames) : [])];
  if (changed.length) {
    console.error('hero-lock: FAILED — the approved Hero bar has changed:');
    for (const item of changed) console.error(`  - ${item}`);
    console.error('The Hero banner bar is approved work. Restore it, or get a new approval from the product owner before changing it.');
    process.exit(1);
  }
  console.log(`hero-lock: unchanged (${Object.keys(source).length} source regions${frames ? `, ${Object.keys(frames).length} bar sizes` : ', source only'}; approved ${lock.approvedAt})`);
}

main();
