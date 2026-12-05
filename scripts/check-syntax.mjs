#!/usr/bin/env node
// Syntax-check every JavaScript file in the package.
// `node --check a.mjs b.mjs` checks only the first file, so each file gets its own run.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['bin', 'server', 'tui', 'web', 'desktop', 'scripts', 'tests', 'site-preview'];
const files = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs);
    else if (/\.(mjs|cjs|js)$/.test(ent.name)) files.push(abs);
  }
}
for (const d of DIRS) if (fs.existsSync(path.join(ROOT, d))) walk(path.join(ROOT, d));

let failed = 0;
for (const file of files.sort()) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status === 0) continue;
  failed += 1;
  console.error(`FAIL ${path.relative(ROOT, file)}\n${String(r.stderr).split('\n').slice(0, 5).join('\n')}`);
}
console.log(`syntax check: ${files.length - failed} of ${files.length} files pass`);
process.exit(failed ? 1 : 0);
