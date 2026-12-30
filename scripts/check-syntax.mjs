#!/usr/bin/env node
// Syntax-check every JavaScript and Python file in the package.
// `node --check a.mjs b.mjs` checks only the first file, so each JS file gets its own run.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['bin', 'server', 'tui', 'web', 'desktop', 'scripts', 'tests', 'site-preview', 'tesolo', 'instance-manager'];
const jsFiles = [];
const pyFiles = [];

function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '__pycache__' || ent.name.startsWith('.')) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs);
    else if (/\.(mjs|cjs|js)$/.test(ent.name)) jsFiles.push(abs);
    else if (/\.py$/.test(ent.name)) pyFiles.push(abs);
  }
}
for (const d of DIRS) if (fs.existsSync(path.join(ROOT, d))) walk(path.join(ROOT, d));

let failed = 0;
for (const file of jsFiles.sort()) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status === 0) continue;
  failed += 1;
  console.error(`FAIL ${path.relative(ROOT, file)}\n${String(r.stderr).split('\n').slice(0, 5).join('\n')}`);
}
console.log(`syntax check: ${jsFiles.length - failed} of ${jsFiles.length} JS files pass`);

function findPython() {
  const candidates = process.platform === 'win32'
    ? [['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [cmd, prefix] of candidates) {
    const probe = spawnSync(cmd, [...prefix, '--version'], { encoding: 'utf8', timeout: 5000 });
    if (probe.status === 0) return { cmd, prefix };
  }
  return null;
}

let pyFailed = 0;
if (pyFiles.length > 0) {
  const py = findPython();
  if (!py) {
    console.log(`python syntax check: SKIPPED (${pyFiles.length} .py files, python3 unavailable)`);
  } else {
    const checker = [
      'import pathlib, sys',
      'errs = 0',
      'for p in sys.argv[1:]:',
      '    try:',
      '        compile(pathlib.Path(p).read_bytes(), p, "exec")',
      '    except Exception as e:',
      '        errs += 1',
      '        print(f"FAIL {p}: {e}", file=sys.stderr)',
      'sys.exit(1 if errs else 0)',
    ].join('\n');
    const r = spawnSync(py.cmd, [...py.prefix, '-B', '-c', checker, ...pyFiles.sort()], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      timeout: 60000,
    });
    if (r.status !== 0) {
      pyFailed = 1;
      process.stderr.write(String(r.stderr || r.stdout || 'python syntax check failed\n'));
    }
    console.log(`python syntax check: ${pyFailed ? 'FAIL' : `${pyFiles.length} of ${pyFiles.length} .py files pass`}`);
  }
}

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
process.exit(failed || pyFailed || knowledgeGate ? 1 : 0);
