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
// Every qualification that runs this check also proves the build can attach Knowledge to remote turns
// (scripts/knowledge-attach-gate.mjs -> knowledgeAttachSelfCheck()). TEHARNESS_SKIP_KNOWLEDGE_GATE=1 skips it only
// for syntax-only runs and is reported.
let knowledgeGate = 0;
if (process.env.TEHARNESS_SKIP_KNOWLEDGE_GATE === '1') {
  console.log('knowledge attach gate: SKIPPED (TEHARNESS_SKIP_KNOWLEDGE_GATE=1)');
} else {
  const gate = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'knowledge-attach-gate.mjs')], { encoding: 'utf8', timeout: 120000 });
  process.stdout.write(gate.stdout || '');
  if (gate.status !== 0) { knowledgeGate = 1; process.stderr.write(String(gate.stderr || '').slice(-2000)); }
}
process.exit(failed || knowledgeGate ? 1 : 0);
