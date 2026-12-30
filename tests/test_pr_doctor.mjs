// Offline unit and integration tests for `scripts/pr-doctor.mjs` and OSS contributor governance files.
// Uses isolated temporary git repositories — zero network or external side effects.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildNpmCommand,
  checkBoundaryAndSecurity,
  checkDiffHygiene,
  classifySensitiveAreas,
  collectDiffSummary,
  formatScorecard,
  runPrDoctor,
} from '../scripts/pr-doctor.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');

function makeTempGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-pr-doctor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test Contributor'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'contributor@example.com'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: '@toolsenabled/teharness-fixture',
    version: '0.3.1',
    license: 'FSL-1.1-MIT',
    scripts: { test: 'node -e "process.exit(0)"' },
  }, null, 2) + '\n', { mode: 0o644 });
  fs.mkdirSync(path.join(dir, 'server', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server', 'lib', 'ok.mjs'), 'export const answer = 42;\n', { mode: 0o644 });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

test('pr-doctor passes on a clean diff and renders text, markdown, and JSON scorecards', (t) => {
  const dir = makeTempGitRepo(t);
  fs.writeFileSync(path.join(dir, 'server', 'lib', 'clean-helper.mjs'), 'export function add(a, b) { return a + b; }\n', { mode: 0o644 });

  const report = runPrDoctor({ repoDir: dir, skipPack: true, skipTests: true });
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.equal(report.READY_FOR_OWNER_GATE, true);
  assert.equal(report.blastRadius.filesChanged, 1);
  assert.deepEqual(report.failedGates, []);

  const textOut = formatScorecard(report, { format: 'text' });
  assert.match(textOut, /READY_FOR_OWNER_GATE: true/);

  const mdOut = formatScorecard(report, { format: 'markdown' });
  assert.match(mdOut, /## TEHarness PR Doctor Scorecard/);
  assert.match(mdOut, /READY_FOR_OWNER_GATE: true/);

  const jsonOut = JSON.parse(formatScorecard(report, { format: 'json' }));
  assert.equal(jsonOut.READY_FOR_OWNER_GATE, true);
});

test('pr-doctor fails closed on secret patterns in diffs', (t) => {
  const dir = makeTempGitRepo(t);
  const fakeKey = 'sk-' + 'live_' + 'A1B2C3D4E5F6G7H8I9J0K1L2';
  fs.writeFileSync(path.join(dir, 'server', 'lib', 'leak.mjs'), `export const k = '${fakeKey}';\n`, { mode: 0o644 });

  const report = runPrDoctor({ repoDir: dir, skipPack: true, skipTests: true });
  assert.equal(report.READY_FOR_OWNER_GATE, false);
  assert.ok(report.failedGates.includes('security-boundary'));
  const secGate = report.gates.find((g) => g.name === 'security-boundary');
  assert.ok(secGate.violations.some((v) => /provider secret key/i.test(v)));
});

test('pr-doctor fails closed on .pyc artifacts and unexpected binary NUL files', (t) => {
  const dir = makeTempGitRepo(t);
  fs.mkdirSync(path.join(dir, 'scripts', '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', '__pycache__', 'mod.cpython-312.pyc'), Buffer.from([0x61, 0x0d, 0x0d, 0x0a, 0x00]));
  fs.writeFileSync(path.join(dir, 'server', 'blob.dat'), Buffer.from([0xde, 0xad, 0x00, 0xbe, 0xef]), { mode: 0o644 });

  const report = runPrDoctor({ repoDir: dir, skipPack: true, skipTests: true });
  assert.equal(report.READY_FOR_OWNER_GATE, false);
  assert.ok(report.failedGates.includes('diff-hygiene'));
  const hygiene = report.gates.find((g) => g.name === 'diff-hygiene');
  assert.ok(hygiene.violations.some((v) => /\.pyc|__pycache__/.test(v)));
  assert.ok(hygiene.violations.some((v) => /unexpected binary file/.test(v)));
});

test('pr-doctor fails closed on public/closed boundary violations and shell: true in shipped code', (t) => {
  const dir = makeTempGitRepo(t);
  const badCorePath = 'server/lib/te-orch/' + 'core/solver.mjs';
  const badEnterprise = 'TE' + 'Business';
  const badFormula = 'gamm' + 'a(x)';
  const badPhrase = 'teci ' + 'harness';
  const badShell = 'shell' + ': true';

  fs.writeFileSync(path.join(dir, 'server', 'lib', 'bad-boundary.mjs'), [
    `// references ${badCorePath}`,
    `export const tier = '${badEnterprise}';`,
    `export const formula = '${badFormula}';`,
    `export const phrase = '${badPhrase}';`,
    `export const opts = { ${badShell} };`,
  ].join('\n') + '\n', { mode: 0o644 });

  const report = runPrDoctor({ repoDir: dir, skipPack: true, skipTests: true });
  assert.equal(report.READY_FOR_OWNER_GATE, false);
  assert.ok(report.failedGates.includes('security-boundary'));
  const secGate = report.gates.find((g) => g.name === 'security-boundary');
  assert.ok(secGate.violations.some((v) => /closed orchestration core path/.test(v)));
  assert.ok(secGate.violations.some((v) => /closed enterprise tier/.test(v)));
  assert.ok(secGate.violations.some((v) => /closed mathematical formula/.test(v)));
  assert.ok(secGate.violations.some((v) => /disallowed public product phrase/.test(v)));
  assert.ok(secGate.violations.some((v) => /unsafe shell option/.test(v)));
});

test('pr-doctor fails closed on package.json runtime dependency additions and flags sensitive areas', (t) => {
  const dir = makeTempGitRepo(t);
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.dependencies = { 'left-pad': '^1.3.0' };
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', { mode: 0o644 });

  fs.mkdirSync(path.join(dir, 'tui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tui', 'note.txt'), 'change\n', { mode: 0o644 });

  const report = runPrDoctor({ repoDir: dir, skipPack: true, skipTests: true });
  assert.equal(report.READY_FOR_OWNER_GATE, false);
  assert.ok(report.failedGates.includes('diff-hygiene'));
  const hygiene = report.gates.find((g) => g.name === 'diff-hygiene');
  assert.ok(hygiene.violations.some((v) => /unapproved runtime dependencies/.test(v)));

  const areaIds = report.blastRadius.sensitiveAreas.map((s) => s.id);
  assert.ok(areaIds.includes('package-manifest'));
  assert.ok(areaIds.includes('tui-hero'));
});

test('pr-doctor fails closed on broken JavaScript syntax', (t) => {
  const dir = makeTempGitRepo(t);
  fs.writeFileSync(path.join(dir, 'server', 'lib', 'broken.mjs'), 'export function oops( { return 1;\n', { mode: 0o644 });

  const report = runPrDoctor({ repoDir: dir, skipPack: true, skipTests: true });
  assert.equal(report.READY_FOR_OWNER_GATE, false);
  assert.ok(report.failedGates.includes('check-syntax'));
});

test('pr-doctor fails closed on unsafe GitHub Actions workflows (pull_request_target or unpinned actions)', (t) => {
  const dir = makeTempGitRepo(t);
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  const badTrigger = 'pull_request' + '_target';
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'unsafe.yml'), [
    'name: Unsafe',
    'on:',
    `  ${badTrigger}:`,
    'jobs:',
    '  test:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
  ].join('\n') + '\n', { mode: 0o644 });

  const report = runPrDoctor({ repoDir: dir, skipPack: true, skipTests: true });
  assert.equal(report.READY_FOR_OWNER_GATE, false);
  assert.ok(report.failedGates.includes('security-boundary'));
  const secGate = report.gates.find((g) => g.name === 'security-boundary');
  assert.ok(secGate.violations.some((v) => /pull_request_target/.test(v)));
  assert.ok(secGate.violations.some((v) => /40-char commit SHA/.test(v)));
  assert.ok(report.blastRadius.sensitiveAreas.some((s) => s.id === 'workflows'));
});

test('repository contributor governance files (CODEOWNERS, PR template, pr-gates.yml, CONTRIBUTING.md, SECURITY.md) meet all invariants', () => {
  // 1. CODEOWNERS
  const codeowners = fs.readFileSync(path.join(REPO_ROOT, '.github', 'CODEOWNERS'), 'utf8');
  assert.match(codeowners, /^\*\s+@ToolsEnabled-Inc\b/m);
  for (const requiredPath of ['/tui/', '/server/lib/te-orch/', '/packaging/', '/.github/', '/package.json']) {
    assert.ok(codeowners.includes(requiredPath), `CODEOWNERS missing sensitive area ${requiredPath}`);
  }

  // 2. PR template
  const prTpl = fs.readFileSync(path.join(REPO_ROOT, '.github', 'PULL_REQUEST_TEMPLATE.md'), 'utf8');
  assert.match(prTpl, /npm run pr:doctor/);
  assert.match(prTpl, /Signed-off-by/);
  assert.match(prTpl, /Owner approval/i);

  // 3. pr-gates.yml workflow security & cross-OS matrix
  const wfRel = '.github/workflows/pr-gates.yml';
  const wf = fs.readFileSync(path.join(REPO_ROOT, wfRel), 'utf8');
  assert.match(wf, /^\s*pull_request:/m);
  assert.doesNotMatch(wf, /pull_request_target/);
  assert.match(wf, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(wf, /ubuntu-latest/);
  assert.match(wf, /macos-15/);
  assert.match(wf, /windows-2022/);
  const secCheck = checkBoundaryAndSecurity(REPO_ROOT, { files: [wfRel], addedLinesByFile: new Map() });
  assert.equal(secCheck.ok, true, JSON.stringify(secCheck.violations));

  // 4. CONTRIBUTING.md
  const contrib = fs.readFileSync(path.join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8');
  assert.match(contrib, /npm run pr:doctor/);
  assert.match(contrib, /Signed-off-by/);
  assert.match(contrib, /CODEOWNERS/);

  // 5. SECURITY.md explicit two-tier boundary (in-scope local codebase safe harbor vs out-of-scope hosted NO safe harbor)
  const security = fs.readFileSync(path.join(REPO_ROOT, 'SECURITY.md'), 'utf8');
  assert.match(security, /In-Scope.*Safe Harbor/i);
  assert.match(security, /Private Vulnerability Reporting/i);
  assert.match(security, /security@toolsenabled\.ai/);
  assert.match(security, /Strictly Out-of-Scope.*NO Safe Harbor/i);
  assert.match(security, /NO safe harbor and NO authorization/i);
  assert.match(security, /https:\/\/toolsenabled\.ai/);

  // 6. classifySensitiveAreas covers all sensitive categories
  const areas = classifySensitiveAreas([
    'tui/teharness-tui.mjs',
    'server/lib/te-orch/client.mjs',
    'packaging/install.sh',
    '.github/workflows/pr-gates.yml',
    'package.json',
  ]);
  assert.equal(areas.length, 5);

  // 7. Clean hygiene & boundary check on our governance files in REPO_ROOT
  const govFiles = [
    'CONTRIBUTING.md',
    'SECURITY.md',
    '.github/CODEOWNERS',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/workflows/pr-gates.yml',
    'scripts/pr-doctor.mjs',
    'tests/test_pr_doctor.mjs',
  ];
  const govSummary = { files: govFiles, linesAdded: 0, linesRemoved: 0, addedLinesByFile: new Map() };
  const h = checkDiffHygiene(REPO_ROOT, govSummary);
  assert.equal(h.ok, true, JSON.stringify(h.violations));
  const s = checkBoundaryAndSecurity(REPO_ROOT, govSummary);
  assert.equal(s.ok, true, JSON.stringify(s.violations));
});

test('buildNpmCommand uses cmd.exe wrapper on win32 (CVE-2024-27980) and optional external denylist fails closed', (t) => {
  const winPack = buildNpmCommand(['pack', '--dry-run', '--json', '--offline'], { platform: 'win32' });
  assert.equal(winPack.cmd, 'cmd.exe');
  assert.deepEqual(winPack.args, ['/d', '/s', '/c', 'npm.cmd', 'pack', '--dry-run', '--json', '--offline']);

  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-npm-bin-'));
  t.after(() => fs.rmSync(fakeBinDir, { recursive: true, force: true }));
  const fakeNpm = path.join(fakeBinDir, 'npm');
  const fakeNode = path.join(fakeBinDir, 'node');
  fs.writeFileSync(fakeNpm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(fakeNode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const posixPack = buildNpmCommand(['pack', '--dry-run', '--json', '--offline'], { platform: 'linux', env: { NPM_BIN: fakeNpm } });
  assert.equal(posixPack.cmd, fakeNpm);
  assert.deepEqual(posixPack.args, ['pack', '--dry-run', '--json', '--offline']);

  const darwinPack = buildNpmCommand(['pack', '--dry-run', '--json', '--offline'], { platform: 'darwin', env: {}, execPath: fakeNode });
  assert.equal(darwinPack.cmd, fakeNpm);
  assert.deepEqual(darwinPack.args, ['pack', '--dry-run', '--json', '--offline']);

  // External PR_DOCTOR_DENYLIST_FILE adds private patterns without embedding them in public code.
  const dir = makeTempGitRepo(t);
  const denyFile = path.join(os.tmpdir(), `th-deny-${process.pid}-${Date.now()}.txt`);
  t.after(() => fs.rmSync(denyFile, { force: true }));
  fs.writeFileSync(denyFile, '# comment\nsynthetic-private-sentinel\n', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'server', 'lib', 'custom.mjs'), 'export const s = "synthetic-private-sentinel";\n', { mode: 0o644 });

  const diff = collectDiffSummary(dir);
  const withoutDeny = checkBoundaryAndSecurity(dir, diff, { env: {} });
  assert.equal(withoutDeny.ok, true);
  const withDeny = checkBoundaryAndSecurity(dir, diff, { env: { PR_DOCTOR_DENYLIST_FILE: denyFile } });
  assert.equal(withDeny.ok, false);
  assert.ok(withDeny.violations.some((v) => /external denylist policy match/.test(v)));
});

test('classifySensitiveAreas and checkDiffHygiene handle clean docs-only diffs and .github/CODEOWNERS', (t) => {
  const dir = makeTempGitRepo(t);
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  const docFile = path.join(dir, 'docs', 'onboarding-guide.md');
  fs.writeFileSync(docFile, '# Contributor Guide\n\nRun `npm run pr:doctor` locally.\n', { mode: 0o644 });

  const docsDiff = collectDiffSummary(dir);
  const docsHygiene = checkDiffHygiene(dir, docsDiff, { platform: 'linux' });
  assert.equal(docsHygiene.ok, true, JSON.stringify(docsHygiene.violations));
  assert.equal(docsHygiene.filesChanged, 1);
  assert.deepEqual(docsHygiene.sensitiveAreas, []);
  assert.equal(docsHygiene.depFlagged, false);
  assert.deepEqual(docsHygiene.violations, []);

  const docsReport = runPrDoctor({ repoDir: dir, skipPack: true, skipTests: true, platform: 'linux' });
  assert.equal(docsReport.ok, true, JSON.stringify(docsReport, null, 2));
  assert.equal(docsReport.READY_FOR_OWNER_GATE, true);
  assert.deepEqual(docsReport.blastRadius.sensitiveAreas, []);

  fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
  const codeownersFile = path.join(dir, '.github', 'CODEOWNERS');
  fs.writeFileSync(codeownersFile, '* @ToolsEnabled-Inc\n', { mode: 0o644 });

  const govDiff = collectDiffSummary(dir);
  const govHygiene = checkDiffHygiene(dir, govDiff, { platform: 'linux' });
  assert.equal(govHygiene.ok, true, JSON.stringify(govHygiene.violations));
  assert.equal(govHygiene.filesChanged, 2);
  assert.deepEqual(govHygiene.sensitiveAreas.map((s) => ({ id: s.id, files: s.files })), [
    { id: 'workflows', files: ['.github/CODEOWNERS'] },
  ]);

  // Anchored rule check: all 8 sensitive categories match exact prefixes while non-sensitive/nested lookalikes do not.
  const allAreas = classifySensitiveAreas([
    'docs/onboarding-guide.md',
    'notes/.github/CODEOWNERS',
    'tui/theme.mjs',
    'server/lib/te-orch/client.mjs',
    'server/lib/api-client.mjs',
    'package.json',
    '.github/CODEOWNERS',
    'packaging/install.sh',
    'scripts/pr-doctor.mjs',
    'LICENSE',
  ]);
  assert.deepEqual(allAreas.map((s) => s.id), [
    'tui-hero',
    'te-orch-boundary',
    'network-auth-update',
    'package-manifest',
    'workflows',
    'packaging',
    'scripts',
    'security-legal',
  ]);
  assert.deepEqual(allAreas.find((s) => s.id === 'workflows').files, ['.github/CODEOWNERS']);
  assert.deepEqual(classifySensitiveAreas(['docs/guide.md', 'README.md', 'tests/helper.mjs']), []);
});

test('checkDiffHygiene enforces zero-dependency lock, forbidden paths/extensions, private flag, and POSIX permissions', (t) => {
  const dir = makeTempGitRepo(t);
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.optionalDependencies = { 'synthetic-opt': '^1.0.0' };
  pkg.peerDependencies = { 'synthetic-peer': '^1.0.0' };
  pkg.private = true;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', { mode: 0o644 });

  fs.mkdirSync(path.join(dir, 'node_modules', 'synthetic-pkg'), { recursive: true });
  const nmFile = path.join(dir, 'node_modules', 'synthetic-pkg', 'index.js');
  fs.writeFileSync(nmFile, 'export const v = 1;\n', { mode: 0o644 });

  const envFile = path.join(dir, '.env.local');
  fs.writeFileSync(envFile, 'EXAMPLE=1\n', { mode: 0o644 });

  const lockFile = path.join(dir, 'package-lock.json');
  fs.writeFileSync(lockFile, '{"name":"fixture","lockfileVersion":3}\n', { mode: 0o644 });
  if (process.platform !== 'win32') fs.chmodSync(lockFile, 0o600);

  const dbFile = path.join(dir, 'cache.sqlite');
  fs.writeFileSync(dbFile, 'placeholder\n', { mode: 0o644 });

  execFileSync('git', ['add', '-f', 'node_modules/synthetic-pkg/index.js', '.env.local'], { cwd: dir });
  const diff = collectDiffSummary(dir);
  const strictRes = checkDiffHygiene(dir, diff, { platform: 'linux' });
  assert.equal(strictRes.ok, false);
  assert.equal(strictRes.depFlagged, true);
  assert.ok(strictRes.sensitiveAreas.some((s) => s.id === 'package-manifest'));
  assert.ok(strictRes.violations.some((v) => /unapproved runtime optionalDependencies/.test(v)));
  assert.ok(strictRes.violations.some((v) => /unapproved runtime peerDependencies/.test(v)));
  assert.ok(strictRes.violations.some((v) => /private must not be true/.test(v)));
  assert.ok(strictRes.violations.some((v) => /node_modules\/synthetic-pkg\/index\.js: forbidden runtime\/cache\/secret path/.test(v)));
  assert.ok(strictRes.violations.some((v) => /\.env\.local: forbidden runtime\/cache\/secret path/.test(v)));
  assert.ok(strictRes.violations.some((v) => /cache\.sqlite: forbidden binary\/artifact extension/.test(v)));
  if (process.platform !== 'win32') assert.ok(strictRes.violations.some((v) => /package-lock\.json: file is not world-readable/.test(v)));

  // allowDeps suppresses runtime dep violations (while keeping depFlagged true) and win32 skips POSIX mode checks.
  const winAllowed = checkDiffHygiene(dir, { files: ['package.json', 'package-lock.json'], linesAdded: 4, linesRemoved: 0 }, { allowDeps: true, platform: 'win32' });
  assert.equal(winAllowed.depFlagged, true);
  assert.equal(winAllowed.violations.some((v) => /unapproved runtime/.test(v)), false);
  assert.equal(winAllowed.violations.some((v) => /world-readable/.test(v)), false);
  assert.ok(winAllowed.violations.some((v) => /private must not be true/.test(v)));

  // Invalid package.json fails closed deterministically.
  fs.writeFileSync(pkgPath, '{invalid json\n', { mode: 0o644 });
  const badJson = checkDiffHygiene(dir, { files: ['package.json'], linesAdded: 1, linesRemoved: 0 }, { platform: 'linux' });
  assert.equal(badJson.ok, false);
  assert.ok(badJson.violations.some((v) => /package\.json: invalid JSON/.test(v)));
});
