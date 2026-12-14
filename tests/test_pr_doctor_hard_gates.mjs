/**
 * Tests for deterministic multi-rubric hard PR quality gates in scripts/lib/pr-quality-gates.mjs
 * and their integration into scripts/pr-doctor.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  TEHARNESS_RUBRICS, normRelPath, checkCodeQualityGate, checkTestExecutionProof,
  checkQualityPassGate, classifyContributorGatePolicy, validateRubricReviewFile,
  renderRubricScoreboard, generateRubricPacket,
} from '../scripts/lib/pr-quality-gates.mjs';
import { collectDiffSummary, formatScorecard, runPrDoctor } from '../scripts/pr-doctor.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PR_DOCTOR_BIN = path.join(REPO_ROOT, 'scripts', 'pr-doctor.mjs');

function makeTempGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-hard-gates-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  fs.mkdirSync(path.join(dir, 'server', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test-pkg', version: '0.1.0', type: 'module' }, null, 2), { mode: 0o644 });
  fs.writeFileSync(path.join(dir, 'server', 'lib', 'ok.mjs'), 'export function add(a, b) { return a + b; }\n', { mode: 0o644 });
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return dir;
}

function makeCleanReviewJson(overrides = {}) {
  const rubrics = {};
  for (const r of TEHARNESS_RUBRICS) {
    rubrics[r] = {
      verdict: 'approve',
      summary: `Verified ${r} against all diff lines with zero defects.`,
      evidence: `scripts/lib/pr-quality-gates.mjs:1-560 checked directly for ${r}.`,
      findings: [],
    };
  }
  return {
    reviewer: 'independent-reviewer-opus',
    authorModel: 'gemini',
    reviewerModel: 'claude',
    rubrics,
    ...overrides,
  };
}

test('code-quality gate catches comment/code placeholders, shims, multiline empty catch, Windows hazards, and skips', (t) => {
  const dir = makeTempGitRepo(t);
  // Comment-only placeholder and shim MUST be caught (not skipped by isComment)
  fs.writeFileSync(
    path.join(dir, 'server', 'lib', 'comments_bad.mjs'),
    [
      '// TO' + 'DO: fix this edge case before release',
      '// comp' + 'atibility shim kept for old callers',
      'export function parse(raw) {',
      '  const lines = raw.sp' + 'lit("\\n");',
      '  const rel = path.relat' + 'ive(a, b);',
      '  try {',
      '    return lines.length + rel.length;',
      '  } cat' + 'ch (err) {',
      '  }',
      '}',
      '',
    ].join('\n'),
    { mode: 0o644 }
  );

  // Test file: guarded win32 check at top must NOT disable local guard for later POSIX mode checks;
  // also verify st.mode & mask, { skip: "reason" }, test.todo(), and test.only() are caught.
  fs.writeFileSync(
    path.join(dir, 'tests', 'test_hazards.mjs'),
    [
      'import fs from "node:fs";',
      'import test from "node:test";',
      'if (process.platform === "win32") { /* unrelated branch */ }',
      'const pad1 = 1;',
      'const pad2 = 2;',
      'const pad3 = 3;',
      'const pad4 = 4;',
      'const pad5 = 5;',
      'const pad6 = 6;',
      'const pad7 = 7;',
      'const pad8 = 8;',
      'const pad9 = 9;',
      'const pad10 = 10;',
      'const pad11 = 11;',
      'const pad12 = 12;',
      'const pad13 = 13;',
      'const m = st.m' + 'ode & 0o777;',
      'fs.ch' + 'modSync("/tmp/x", 0o6' + '00);',
      'test("reason skip", { timeout: 5000, sk' + 'ip: "broken" }, () => {});',
      'test("todo option", { to' + 'do: true }, () => {});',
      'test("only option", { on' + 'ly: true }, () => {});',
      'test.to' + 'do("linux unfinished test");',
      'test.on' + 'ly("win32 focused test", () => {});',
      '',
    ].join('\n'),
    { mode: 0o644 }
  );

  // Duplicate 8-line added block containing const declarations MUST be caught
  const block = [
    '  const normalizedInput = String(inputData || "").trim();',
    '  const multiplierValue = Number(configOptions?.scale || 2);',
    '  const baseAccumulator = normalizedInput.length * multiplierValue;',
    '  const adjustedFirst = computeStepValue(0, normalizedInput, baseAccumulator);',
    '  const adjustedSecond = computeStepValue(1, normalizedInput, adjustedFirst);',
    '  const adjustedThird = computeStepValue(2, normalizedInput, adjustedSecond);',
    '  const adjustedFourth = computeStepValue(3, normalizedInput, adjustedThird);',
    '  result += adjustedFirst + adjustedSecond + adjustedThird + adjustedFourth;',
  ];
  fs.writeFileSync(
    path.join(dir, 'server', 'lib', 'dup_a.mjs'),
    ['export function runA(inputData, configOptions) {', '  let result = 0;', ...block, '  return result;', '}', ''].join('\n'),
    { mode: 0o644 }
  );
  fs.writeFileSync(
    path.join(dir, 'server', 'lib', 'dup_b.mjs'),
    ['export function runB(inputData, configOptions) {', '  let result = 0;', ...block, '  return result;', '}', ''].join('\n'),
    { mode: 0o644 }
  );

  const diff = collectDiffSummary(dir);
  const res = checkCodeQualityGate(dir, diff);
  assert.equal(res.ok, false);
  const joined = res.violations.join('\n');
  assert.match(joined, /unresolved placeholder marker/);
  assert.match(joined, /redundant forwarding shim/);
  assert.match(joined, /bare empty catch block/);
  assert.match(joined, /raw LF-only line split/);
  assert.match(joined, /unnormalized relative path call/);
  assert.match(joined, /strict POSIX mode check\/ch[m]odSync/);
  assert.match(joined, /test skip introduced without/);
  assert.match(joined, /test todo\/only introduced/);
  assert.match(joined, /win32 focused test/);
  assert.match(joined, /linux unfinished test/);
  assert.match(joined, /duplicated 8-line code block/);
});

test('code-quality gate handles URLs in strings, destructured params, monolithic functions, and passes clean guarded code', (t) => {
  const dir = makeTempGitRepo(t);
  // Short function containing "https://..." URL string and multi-line destructured params must NOT false-trigger monolith
  // AND clean guarded code (win32 guard, POSIX path normalization, CRLF regex, commented catch) must PASS cleanly!
  fs.writeFileSync(
    path.join(dir, 'server', 'lib', 'clean_code.mjs'),
    [
      'import path from "node:path";',
      'export function fetchSafe(',
      '  {',
      '    baseUrl = "https://example.com/api",',
      '    timeout = 5000,',
      '  } = {},',
      '  extra = ""',
      ') {',
      '  if (timeout > 0) { const url = "https://example.com/check"; return url + baseUrl + extra; }',
      '  if (extra) { const hasQuote = /[\'"\\\\]/.test(extra); if (hasQuote) return extra; }',
      '  const lines = String(extra).split(/\\r?\\n/);',
      '  const rel = path.relative(baseUrl, extra).split(path.sep).join("/");',
      '  try {',
      '    return lines.join(",") + rel;',
      '  } catch (err) {',
      '    // Deliberately ignore malformed URL formatting in fallback preview.',
      '  }',
      '  return "";',
      '}',
      '',
    ].join('\n'),
    { mode: 0o644 }
  );

  fs.writeFileSync(
    path.join(dir, 'tests', 'test_clean_guarded.mjs'),
    [
      'import fs from "node:fs";',
      'import test from "node:test";',
      'const queryOpts = { skip: 10, limit: 20 };',
      'test("posix mode check guarded via if-block", () => {',
      '  if (process.platform !== "win32") {',
      '    fs.chmodSync("/tmp/dummy", 0o600);',
      '  }',
      '});',
      'test("posix mode check guarded via braced early return", () => {',
      '  if (process.platform === "win32") {',
      '    return;',
      '  }',
      '  fs.ch' + 'modSync("/tmp/dummy2", 0o6' + '00);',
      '});',
      'test("posix mode check guarded via node:test skip option", { sk' + 'ip: process.platform === "win32" }, () => {',
      '  fs.ch' + 'modSync("/tmp/dummy3", 0o6' + '00);',
      '  void queryOpts;',
      '});',
      '',
    ].join('\n'),
    { mode: 0o644 }
  );

  const cleanDiff = collectDiffSummary(dir);
  const cleanRes = checkCodeQualityGate(dir, cleanDiff);
  assert.equal(cleanRes.ok, true, JSON.stringify(cleanRes.violations));

  // Monolithic >100-line function WITH destructured params MUST be caught!
  const bodyLines = Array.from({ length: 108 }, (_, i) => `  acc += step_${i}(x);`);
  fs.writeFileSync(
    path.join(dir, 'server', 'lib', 'monolith.mjs'),
    ['export function hugeFn(', '  { a = 1 },', '  x = 0', ') {', '  let acc = a;', ...bodyLines, '  return acc;', '}', ''].join('\n'),
    { mode: 0o644 }
  );
  const monoDiff = collectDiffSummary(dir);
  const monoRes = checkCodeQualityGate(dir, monoDiff);
  assert.equal(monoRes.ok, false);
  assert.ok(monoRes.violations.some((v) => /added function `hugeFn`/.test(v)), JSON.stringify(monoRes.violations));
});

test('checkTestExecutionProof fails closed on empty/non-TAP output, spec-reporter 0/skipped, and failing tests', () => {
  assert.equal(checkTestExecutionProof('').ok, false);
  assert.equal(checkTestExecutionProof('random unparsed output').ok, false);
  assert.equal(checkTestExecutionProof('# tests 0\n# pass 0\n# fail 0\n# skipped 0\n').ok, false);
  assert.equal(checkTestExecutionProof('# tests 5\n# pass 4\n# fail 1\n# skipped 0\n').ok, false);
  assert.equal(checkTestExecutionProof('# tests 4\n# pass 3\n# fail 0\n# skipped 1\n').ok, false);
  assert.equal(checkTestExecutionProof('ℹ tests 0\nℹ pass 0\nℹ skipped 2\n').ok, false);
  assert.equal(checkTestExecutionProof('ℹ tests 6\nℹ pass 6\nℹ fail 0\nℹ skipped 0\n').ok, true);
  assert.equal(checkTestExecutionProof('# tests 8\n# pass 8\n# fail 0\n# skipped 0\n# todo 0\n').ok, true);
});

test('quality-pass Q1-Q5 gate scopes to Quality pass section, supports tables/bold, and cross-checks real code-quality output', (t) => {
  const dir = makeTempGitRepo(t);
  fs.writeFileSync(
    path.join(dir, 'server', 'lib', 'rel_hazard.mjs'),
    'import path from "node:path";\nexport function r(a, b) { return path.relat' + 'ive(a, b); }\n',
    { mode: 0o644 }
  );
  const diff = collectDiffSummary(dir);
  const realCq = checkCodeQualityGate(dir, diff);
  assert.equal(realCq.ok, false);

  // Missing section fails
  assert.equal(checkQualityPassGate('## Summary\nNo quality section here.\n', diff).ok, false);

  // Trivial 1-char note and Q2 n/a on code change fail
  const weakBody = [
    'Quality pass:',
    '- Q1 Reuse: checked — .',
    '- Q2 API: n/a — skipped even though code changed.',
    '- Q3 Inputs: checked — validated all inputs and error paths.',
    '- Q4 Cross-platform: checked — verified Windows and Linux.',
    '- Q5 Hygiene: checked — clean factored helpers.',
  ].join('\n');
  const weakRes = checkQualityPassGate(weakBody, diff);
  assert.equal(weakRes.ok, false);
  assert.ok(weakRes.violations.some((v) => /Q1.*concrete justification/.test(v)));
  assert.ok(weakRes.violations.some((v) => /Q2 cannot be `n\/a`/.test(v)));

  // Real path.relative violation from checkCodeQualityGate MUST contradict Q4 checked!
  const boldAndTableBody = [
    '## Quality pass',
    '| **Q1** | Reuse | checked — audited server/lib and scripts/lib for duplicates. |',
    '| **Q2** | API & placement | checked — placed helper in canonical module cleanly. |',
    '| **Q3** | Inputs | checked — verified null and malformed path arguments. |',
    '| **Q4** | Cross-platform | checked — verified Windows path separators and CRLF safety. |',
    '| **Q5** | Hygiene | checked — factored functions and accurate JSDoc. |',
    '## Notes',
    '- Q1: INVALID should NOT overwrite Q1 outside Quality pass section.',
  ].join('\n');
  const contraRes = checkQualityPassGate(boldAndTableBody, diff, realCq);
  assert.equal(contraRes.ok, false);
  assert.ok(contraRes.violations.some((v) => /Q4.*contradicted/.test(v)), JSON.stringify(contraRes.violations));

  // Without code-quality contradiction, bold table body passes cleanly and ignores Notes Q1!
  const cleanRes = checkQualityPassGate(boldAndTableBody, diff, { ok: true, violations: [] });
  assert.equal(cleanRes.ok, true, JSON.stringify(cleanRes.violations));

  // Colon inside bold label (`- **Q1 Reuse:** checked — ...`) AND 3-column `| Q1 | checked | note |` both pass!
  const boldColonBody = [
    'Quality pass:',
    '- **Q1 Reuse:** checked — audited server/lib and scripts/lib for duplicates.',
    '- **Q2 API & placement:** checked — placed helper in canonical module cleanly.',
    '- **Q3 Inputs:** checked — verified null and malformed path arguments.',
    '- **Q4 Cross-platform:** checked — verified Windows path separators and CRLF safety.',
    '- **Q5 Hygiene:** checked — factored functions and accurate JSDoc.',
  ].join('\n');
  assert.equal(checkQualityPassGate(boldColonBody, diff, { ok: true, violations: [] }).ok, true);

  const threeColStatusTable = [
    '## Quality pass',
    '| Q1 | checked | audited server/lib and scripts/lib for duplicates. |',
    '| Q2 | checked | placed helper in canonical module cleanly. |',
    '| Q3 | checked | verified null and malformed path arguments. |',
    '| Q4 | checked | verified Windows path separators and CRLF safety. |',
    '| Q5 | checked | factored functions and accurate JSDoc. |',
  ].join('\n');
  assert.equal(checkQualityPassGate(threeColStatusTable, diff, { ok: true, violations: [] }).ok, true);
});

test('10-rubric adversarial review gate rejects EISDIR, placeholder reviewer, verdict aliases, non-array findings, rubber-stamps, and accepts 10/10 green', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-rev-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Directory path must fail cleanly without throwing EISDIR
  const dirRes = validateRubricReviewFile(tmpDir);
  assert.equal(dirRes.ok, false);
  assert.match(dirRes.violations[0], /not a regular file/);

  // Placeholder reviewer, undocumented alias "approved", non-array findings, rubber-stamp, and skeleton placeholders
  const badReview = makeCleanReviewJson({ reviewer: '<independent-reviewer-id>' });
  badReview.rubrics.correctness.verdict = 'approved';
  badReview.rubrics.reuse.findings = 'not-an-array';
  badReview.rubrics.naming.evidence = 'Looks good!!!!!!!!!!!!!!!!';
  badReview.rubrics.documentation.summary = '<1-2 concise technical sentences>';
  badReview.rubrics.placement.evidence = '<exact file:line, grep check, or test execution proof>';
  const badPath = path.join(tmpDir, 'bad-review.json');
  fs.writeFileSync(badPath, JSON.stringify(badReview, null, 2), { mode: 0o644 });
  const badRes = validateRubricReviewFile(badPath);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.approvedCount, 5);
  const bj = badRes.violations.join('\n');
  assert.match(bj, /not a placeholder/);
  assert.match(bj, /invalid verdict `approved`/);
  assert.match(bj, /field `findings` must be an array/);
  assert.match(bj, /rubric `naming` lacks concrete adversarial evidence/);
  assert.match(bj, /rubric `documentation` summary is missing.*skeleton placeholder/);
  assert.match(bj, /rubric `placement` lacks concrete adversarial evidence/);
  // Scoreboard must NOT render green checkmarks on rejected verdict:'approve' rows!
  const badBoard = badRes.scoreboard;
  assert.equal((badBoard.match(/✅/g) || []).length, 5);
  assert.match(badBoard, /🟡 \| `naming` \| `approve`/);

  // Self-review rejected
  const goodPath = path.join(tmpDir, 'good-review.json');
  fs.writeFileSync(goodPath, JSON.stringify(makeCleanReviewJson(), null, 2), { mode: 0o644 });
  const selfRes = validateRubricReviewFile(goodPath, { authorIdentity: 'independent-reviewer-opus' });
  assert.equal(selfRes.ok, false);
  assert.match(selfRes.violations.join('\n'), /self-review is forbidden/);

  // Clean 10/10 independent review with array evidence passes and renders scoreboard
  const arrayEvReview = makeCleanReviewJson();
  arrayEvReview.rubrics.correctness.evidence = ['scripts/pr-doctor.mjs:935 verified', 'tests/test_pr_doctor_hard_gates.mjs:1 passed'];
  const goodArrPath = path.join(tmpDir, 'good-array.json');
  fs.writeFileSync(goodArrPath, JSON.stringify(arrayEvReview, null, 2), { mode: 0o644 });
  const okRes = validateRubricReviewFile(goodArrPath, { authorIdentity: 'author-gemini' });
  assert.equal(okRes.ok, true, JSON.stringify(okRes.violations));
  assert.equal(okRes.approvedCount, 10);
  const rendered = renderRubricScoreboard(okRes.summary);
  assert.match(rendered, /10\/10 rubrics green/);
});

test('pr-doctor CLI handles --pr-body-env fail-closed, missing arg errors, deduped quality-pass, scoreboard rendering, and --rubric-packet', (t) => {
  const dir = makeTempGitRepo(t);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-cli-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Missing option value throws explicit missing-value error (not Unknown option)
  const missArg = spawnSync(process.execPath, [PR_DOCTOR_BIN, '--repo', dir, '--pr-body'], { encoding: 'utf8' });
  assert.notEqual(missArg.status, 0);
  assert.match(missArg.stderr, /Missing value for option: --pr-body/);

  // 2. --pr-body-env with unset/empty env var FAILS CLOSED (never silently skipped)
  const emptyEnv = spawnSync(
    process.execPath,
    [PR_DOCTOR_BIN, '--repo', dir, '--skip-feature-lock', '--skip-pack', '--skip-tests', '--pr-body-env', 'EMPTY_PR_BODY_TEST', '--json'],
    { encoding: 'utf8', env: { ...process.env, EMPTY_PR_BODY_TEST: '' } }
  );
  assert.equal(emptyEnv.status, 1);
  const emptyReport = JSON.parse(emptyEnv.stdout);
  assert.ok(emptyReport.failedGates.includes('quality-pass'));

  // 3. --pr-body missing.md --require-quality-pass emits EXACTLY ONE quality-pass gate (no duplicate)
  const missingReport = runPrDoctor({
    repoDir: dir,
    skipFeatureLock: true,
    skipPack: true,
    skipTests: true,
    prBodyFile: path.join(tmpDir, 'missing.md'),
    requireQualityPass: true,
  });
  const qpGates = missingReport.gates.filter((g) => g.name === 'quality-pass');
  assert.equal(qpGates.length, 1);
  assert.equal(qpGates[0].ok, false);

  // 4. --check-review renders rubricScoreboard in both markdown and text formatScorecard outputs
  const revFile = path.join(tmpDir, 'review.json');
  fs.writeFileSync(revFile, JSON.stringify(makeCleanReviewJson(), null, 2), { mode: 0o644 });
  const revReport = runPrDoctor({
    repoDir: dir,
    skipFeatureLock: true,
    skipPack: true,
    skipTests: true,
    reviewFile: revFile,
    authorIdentity: 'author-other',
  });
  assert.equal(revReport.READY_FOR_OWNER_GATE, true, JSON.stringify(revReport.gates));
  const mdOut = formatScorecard(revReport, { format: 'markdown' });
  const txtOut = formatScorecard(revReport, { format: 'text' });
  assert.match(mdOut, /TEHarness Independent Multi-Rubric Review — approved/);
  assert.match(txtOut, /10\/10 rubrics green/);

  // 5. --rubric-packet CLI flag emits packet cleanly
  const pktRun = spawnSync(process.execPath, [PR_DOCTOR_BIN, '--repo', dir, '--rubric-packet'], { encoding: 'utf8' });
  assert.equal(pktRun.status, 0, pktRun.stderr);
  assert.match(pktRun.stdout, /Assume an adversarial author/);

  // 6. Isolated --quick execution proof runs real changed test files and enforces zero skipped tests
  fs.writeFileSync(
    path.join(dir, 'tests', 'test_changed_exec.mjs'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("executes cleanly", () => { assert.equal(1 + 1, 2); });\n',
    { mode: 0o644 }
  );
  const quickRunPass = runPrDoctor({
    repoDir: dir,
    quick: true,
    skipFeatureLock: true,
    skipPack: true,
  });
  const testsGatePass = quickRunPass.gates.find((g) => g.name === 'tests');
  assert.equal(testsGatePass?.ok, true, JSON.stringify(testsGatePass));
  assert.match(testsGatePass?.detail || '', /changed 1 suite\(s\)/);

  // Adding a platform-skipped test in a changed suite fails closed unless --allow-skipped-tests is passed
  fs.writeFileSync(
    path.join(dir, 'tests', 'test_changed_exec.mjs'),
    'import test from "node:test";\ntest("passing", () => {});\ntest("skipped", { skip: process.platform === process.platform }, () => {});\n',
    { mode: 0o644 }
  );
  const quickRunFail = runPrDoctor({
    repoDir: dir,
    quick: true,
    skipFeatureLock: true,
    skipPack: true,
  });
  const testsGateFail = quickRunFail.gates.find((g) => g.name === 'tests');
  assert.equal(testsGateFail?.ok, false, JSON.stringify(testsGateFail));
  assert.match(testsGateFail?.detail || '', /changed 1 suite\(s\)/);
  assert.match((testsGateFail?.violations || []).join('\n'), /recorded 1 skipped test/);

  // Indented failing subtest title (`not ok 1 - nested subtest failure`) MUST be extracted into violations
  fs.writeFileSync(
    path.join(dir, 'tests', 'test_changed_exec.mjs'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("outer suite", async (st) => { await st.test("nested subtest failure", () => { assert.equal(1, 2); }); });\n',
    { mode: 0o644 }
  );
  const subtestFailRun = runPrDoctor({
    repoDir: dir,
    quick: true,
    skipFeatureLock: true,
    skipPack: true,
  });
  const subGate = subtestFailRun.gates.find((g) => g.name === 'tests');
  assert.equal(subGate?.ok, false);
  assert.match((subGate?.violations || []).join('\n'), /nested subtest failure/);
});

test('contributor approval policy auto-approves verified owner same-repo pushes after gates and fails closed on outside contributors, forks, spoofed CODEOWNERS, or malformed events', (t) => {
  const dir = makeTempGitRepo(t);
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-contrib-policy-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Commit a trusted base .github/CODEOWNERS with global owner + email + path-scoped + @-filename entries
  fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.github', 'CODEOWNERS'),
    [
      '* @ToolsEnabled-Inc security@toolsenabled.ai',
      'docs/a@attacker.md @ToolsEnabled-Inc',
      'docs/* @docs-helper',
      '* @org/team-slug',
      '',
    ].join('\n'),
    { mode: 0o644 }
  );
  git(['add', '.github/CODEOWNERS']);
  git(['commit', '-m', 'add base CODEOWNERS']);

  // 1. Default / unknown origin fails closed to mandatory Owner security review
  const defPol = classifyContributorGatePolicy({ gatesOk: true });
  assert.equal(defPol.contributorType, 'external');
  assert.equal(defPol.autoApproveEligible, false);
  assert.equal(defPol.manualOwnerSecurityReviewRequired, true);

  // 2. External fork PR fails closed even if author_association claims OWNER or contributorType is owner
  const forkEvent = {
    pull_request: {
      user: { login: 'outside-user' },
      author_association: 'OWNER',
      head: { repo: { full_name: 'outside-user/teharness' } },
      base: { repo: { full_name: 'ToolsEnabled/teharness' } },
    },
  };
  const forkPol = classifyContributorGatePolicy({ contributorType: 'owner', prEvent: forkEvent, gatesOk: true });
  assert.equal(forkPol.contributorType, 'external');
  assert.equal(forkPol.isFork, true);
  assert.equal(forkPol.autoApproveEligible, false);
  assert.equal(forkPol.manualOwnerSecurityReviewRequired, true);

  // 3. prEvent / prEventFile lacking pull_request MUST fail closed even when contributorType:'owner' is passed
  const missingPrPol = classifyContributorGatePolicy({ contributorType: 'owner', prEvent: { action: 'opened' }, gatesOk: true });
  assert.equal(missingPrPol.contributorType, 'external');
  assert.equal(missingPrPol.autoApproveEligible, false);
  const emptyEvFile = path.join(tmpDir, 'empty-event.json');
  fs.writeFileSync(emptyEvFile, '{}', { mode: 0o644 });
  const emptyEvPol = classifyContributorGatePolicy({ contributorType: 'owner', prEventFile: emptyEvFile, gatesOk: true });
  assert.equal(emptyEvPol.contributorType, 'external');
  assert.equal(emptyEvPol.autoApproveEligible, false);

  // 4. Base-ref CODEOWNERS accepts ONLY global '*' user handle (@ToolsEnabled-Inc) and rejects email/filename/path-scoped handles
  const makeSameRepoEvent = (login, assoc = 'CONTRIBUTOR') => ({
    pull_request: {
      user: { login },
      author_association: assoc,
      head: { repo: { full_name: 'ToolsEnabled/teharness' } },
      base: { repo: { full_name: 'ToolsEnabled/teharness' } },
    },
  });
  for (const spoofed of ['toolsenabled', 'attacker', 'docs-helper', 'org', 'team-slug']) {
    const sp = classifyContributorGatePolicy({ prEvent: makeSameRepoEvent(spoofed), repoDir: dir, baseRef: 'main', gatesOk: true });
    assert.equal(sp.contributorType, 'external', `spoofed handle ${spoofed} must NOT get owner status`);
    assert.equal(sp.autoApproveEligible, false);
  }
  const realBaseOwner = classifyContributorGatePolicy({ prEvent: makeSameRepoEvent('ToolsEnabled-Inc'), repoDir: dir, baseRef: 'main', gatesOk: true });
  assert.equal(realBaseOwner.contributorType, 'owner');
  assert.equal(realBaseOwner.autoApproveEligible, true);

  // 5. Untrusted PR-head modification to .github/CODEOWNERS CANNOT self-promote a non-owner collaborator
  fs.writeFileSync(path.join(dir, '.github', 'CODEOWNERS'), '* @ToolsEnabled-Inc @self-promoter\n', { mode: 0o644 });
  const selfPromo = classifyContributorGatePolicy({
    prEvent: makeSameRepoEvent('self-promoter'),
    repoDir: dir,
    baseRef: 'main',
    diffFiles: ['.github/CODEOWNERS'],
    gatesOk: true,
  });
  assert.equal(selfPromo.contributorType, 'external');
  assert.equal(selfPromo.autoApproveEligible, false);

  // 6. Explicit ownerHandles grants same-repo owner eligibility ONLY when gatesOk === true (and NEVER on forks)
  const explicitOwnerPass = classifyContributorGatePolicy({
    prEvent: makeSameRepoEvent('trusted-owner'),
    ownerHandles: ['trusted-owner'],
    gatesOk: true,
  });
  assert.equal(explicitOwnerPass.contributorType, 'owner');
  assert.equal(explicitOwnerPass.autoApproveEligible, true);

  const explicitOwnerBlocked = classifyContributorGatePolicy({
    prEvent: makeSameRepoEvent('trusted-owner'),
    ownerHandles: ['trusted-owner'],
    gatesOk: false,
  });
  assert.equal(explicitOwnerBlocked.contributorType, 'owner');
  assert.equal(explicitOwnerBlocked.autoApproveEligible, false);

  const forkWithExplicitHandle = classifyContributorGatePolicy({
    prEvent: {
      pull_request: {
        user: { login: 'trusted-owner' },
        author_association: 'CONTRIBUTOR',
        head: { repo: { full_name: 'trusted-owner/teharness' } },
        base: { repo: { full_name: 'ToolsEnabled/teharness' } },
      },
    },
    ownerHandles: ['trusted-owner'],
    gatesOk: true,
  });
  assert.equal(forkWithExplicitHandle.contributorType, 'external');
  assert.equal(forkWithExplicitHandle.autoApproveEligible, false);

  // 7. CLI --pr-event, --owner-handles, and --contributor-type validation + scorecard rendering
  const ownerEvent = makeSameRepoEvent('repo-owner', 'OWNER');
  const evFile = path.join(tmpDir, 'event.json');
  fs.writeFileSync(evFile, JSON.stringify(ownerEvent), { mode: 0o644 });
  const ownerRep = runPrDoctor({
    repoDir: dir,
    skipFeatureLock: true,
    skipPack: true,
    skipTests: true,
    prEventFile: evFile,
  });
  assert.equal(ownerRep.contributorPolicy.autoApproveEligible, true);
  assert.match(formatScorecard(ownerRep, { format: 'markdown' }), /Approval Policy:.*owner-auto-approve-after-gates/);
  assert.match(formatScorecard(ownerRep, { format: 'text' }), /APPROVAL_POLICY: owner-auto-approve-after-gates/);

  const badType = spawnSync(process.execPath, [PR_DOCTOR_BIN, '--repo', dir, '--contributor-type', 'bot'], { encoding: 'utf8' });
  assert.notEqual(badType.status, 0);
  assert.match(badType.stderr, /Invalid --contributor-type/);
});

test('repository ships all 10 .github/review-rubrics files and passes code-quality scan with real populated addedLinesByFile', () => {
  const rubricDir = path.join(REPO_ROOT, '.github', 'review-rubrics');
  assert.equal(fs.existsSync(path.join(rubricDir, '_common.md')), true);
  for (const r of TEHARNESS_RUBRICS) {
    const p = path.join(rubricDir, `${r}.md`);
    assert.equal(fs.existsSync(p), true, `missing rubric file ${r}.md`);
    assert.ok(fs.readFileSync(p, 'utf8').trim().length > 40);
  }
  const files = ['scripts/lib/pr-quality-gates.mjs', 'tests/test_pr_doctor_hard_gates.mjs'];
  const addedLinesByFile = new Map();
  for (const rel of files) {
    const lines = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split(/\r?\n/);
    addedLinesByFile.set(normRelPath(rel), lines.map((text, idx) => ({ line: idx + 1, text })));
  }
  const diff = { files, linesAdded: 0, linesRemoved: 0, addedLinesByFile };
  const cq = checkCodeQualityGate(REPO_ROOT, diff);
  assert.equal(cq.ok, true, JSON.stringify(cq.violations));
  const pkt = generateRubricPacket(diff, cq);
  assert.match(pkt, /Assume an adversarial author/);
});
