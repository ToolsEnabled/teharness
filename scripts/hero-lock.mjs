#!/usr/bin/env node
// hero-lock.mjs — keeps the approved terminal Hero exactly as it was approved.
//
// The Hero view (the Braille Collective Field, its layout and its 8 fps motion) is approved work.
// This check fails when any of it changes:
//   1. source  — the Hero's code regions in tui/teharness-tui.mjs must hash to the approved values;
//   2. frames  — the Hero rendered from a frozen state at fixed terminal sizes must hash to the
//                approved values (this also catches a change made elsewhere, such as a colour constant).
//
// Usage:
//   node scripts/hero-lock.mjs                 check (exit 0 = unchanged, 1 = changed, 2 = could not be checked)
//   node scripts/hero-lock.mjs --source-only   check 1 only (no rendering)
//   node scripts/hero-lock.mjs --approve "why" record the current Hero as the approved one
//   --root <dir>                               check another copy of the tree
//
// A change to the Hero needs a new approval from the product owner. Do not run --approve to make a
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
const SIZES = ['144x40', '120x34', '100x28', '96x30', '80x24'];

// Each region runs from its first line to the closing brace of the named top-level function.
const REGIONS = [
  { name: 'quorum glyph', from: /^\/\/ 4x4 Quorum Glyph/, endOf: /^function quorumGlyph\(/ },
  { name: 'collective field', from: /^\/\/ Braille Collective Wave-Interference Field/, endOf: /^function renderBrailleCollectiveField\(/ },
  { name: 'hero view', from: /^function renderHeroNarrowMark\(/, endOf: /^function renderHeroView\(/ },
  { name: 'hero animation', from: /^let heroAnimTimer = null;/, endOf: /^function syncHeroTimer\(/ },
];
const SINGLE_LINES = [
  { name: 'snapshot frame time', match: /^\s*heroTimeMs:/ },
];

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

const brailleCount = (line) => { let n = 0; for (const ch of line) { const c = ch.codePointAt(0); if (c >= 0x2800 && c <= 0x28ff) n += 1; } return n; };

function renderOnce(url, size, theme) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TUI, '--url', url, '--snapshot-ansi', size, '--view', 'hero', '--theme', theme], {
      cwd: ROOT, env: { ...process.env, TZ: 'UTC', NO_COLOR: '' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`rendering ${size} took longer than 30 s`)); }, 30000);
    child.stdout.on('data', (c) => { outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
    child.stderr.on('data', (c) => { errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(outChunks).toString('utf8');
      const err = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0 || !out) reject(new Error(`rendering ${size} failed (exit ${code}): ${err.trim().split('\n').pop() || 'no output'}`));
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
    for (const size of SIZES) {
      for (const theme of ['dark', 'light']) {
        const frame = await renderOnce(url, size, theme);
        const fieldRows = frame.split('\n').filter((line) => brailleCount(line) >= 12);
        if (fieldRows.length < 4) throw new Error(`the ${size} ${theme} Hero has no Collective Field`);
        const canvas = theme === 'light' ? '\x1b[48;2;248;249;251m' : '\x1b[48;2;7;7;9m';
        if (!fieldRows.every(line => line.includes(canvas))) throw new Error(`wrong ${theme} Hero background at ${size}`);
        const plain = frame.replace(/\x1b\[[0-9;]*m/g, '');
        if (/[◎✦] Manage (?:My )?Leads: (?:OFF|ON)/.test(plain)) throw new Error(`retired leads button visible at ${size}`);
        const key = theme === 'dark' ? size : `${size}-light`;
        out[key] = { fieldRows: fieldRows.length, field: sha(fieldRows.join('\n')), frame: sha(frame) };
      }
    }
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
    fs.writeFileSync(LOCK, `${JSON.stringify({ approvedAt: new Date().toISOString(), why, source, frames }, null, 2)}\n`);
    console.log(`hero-lock: approved — ${Object.keys(source).length} source regions, ${Object.keys(frames).length} frame sizes`);
    return;
  }

  let lock;
  try { lock = JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch (err) {
    console.error(`hero-lock: could not be checked — scripts/hero-lock.json is missing or unreadable (${err.code || err.name})`);
    process.exit(2);
  }
  const changed = [...compare('source', lock.source, source), ...(frames ? compare('frame', lock.frames, frames) : [])];
  if (changed.length) {
    console.error('hero-lock: FAILED — the approved terminal Hero has changed:');
    for (const item of changed) console.error(`  - ${item}`);
    console.error('The Hero is approved work. Restore it, or get a new approval from the product owner before changing it.');
    process.exit(1);
  }
  console.log(`hero-lock: unchanged (${Object.keys(source).length} source regions${frames ? `, ${Object.keys(frames).length} frame sizes` : ', source only'}; approved ${lock.approvedAt})`);
}

main();
