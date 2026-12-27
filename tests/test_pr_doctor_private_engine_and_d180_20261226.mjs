import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  checkBoundaryAndSecurity,
  checkDiffHygiene,
  checkGitAttributionGate,
} from '../scripts/pr-doctor.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir, args, env = {}) {
  return execFileSync('git', ['-C', dir, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('pr-doctor blocks private llama-replacement tokens and filenames while allowing public TESolo harness', () => {
  const dir = makeTmpDir('pr-doc-priv-');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const badFile = path.join(dir, 'src', 'bad.py');
    const leaked = [
      'engine = "' + 'tesolo' + '-v3"',
      'mod = "' + 'TEQwen' + 'Quant"',
      'q = "' + 'h_q4_' + '0"',
      'g = "' + 'glimmer' + '-engine"',
      'k = "' + 'csrc_' + 'v3"',
      'c = "' + 'teq' + '1"',
      'p = "' + 'teq_' + 'preset"',
    ].join('\n') + '\n';
    fs.writeFileSync(badFile, leaked);

    const resBad = checkBoundaryAndSecurity(dir, {
      files: ['src/bad.py'],
      addedLinesByFile: new Map(),
    });
    assert.equal(resBad.ok, false);
    assert.ok(resBad.violations.length >= 7, `expected >= 7 violations, got ${resBad.violations.length}`);

    const okFile = path.join(dir, 'src', 'ok.py');
    fs.writeFileSync(okFile, 'TESolo is the bundled single-agent harness (tesolo_native.py).\n');
    const resOk = checkBoundaryAndSecurity(dir, {
      files: ['src/ok.py'],
      addedLinesByFile: new Map(),
    });
    assert.equal(resOk.ok, true, `unexpected violations: ${resOk.violations.join('; ')}`);

    // Forbidden extensions & filenames
    const teqPath = 'weights/model.' + 't' + 'eq';
    const bootPath = 'cli/tegpu_' + 'v3_boot.py';
    fs.mkdirSync(path.join(dir, 'weights'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'cli'), { recursive: true });
    fs.writeFileSync(path.join(dir, teqPath), 'x');
    fs.writeFileSync(path.join(dir, bootPath), 'x');
    const resFiles = checkDiffHygiene(dir, { files: [teqPath, bootPath], addedLinesByFile: new Map() });
    assert.equal(resFiles.ok, false);
    assert.ok(resFiles.violations.some((v) => v.includes(teqPath)));
    assert.ok(resFiles.violations.some((v) => v.includes(bootPath)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pr-doctor git-attribution gate rejects AI vendor branding and passes clean ToolsEnabled commits', () => {
  const dir = makeTmpDir('pr-doc-attr-');
  try {
    git(dir, ['init']);
    fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
    git(dir, ['add', 'README.md']);
    const teEnv = {
      GIT_AUTHOR_NAME: 'ToolsEnabled',
      GIT_AUTHOR_EMAIL: 'support@toolsenabled.ai',
      GIT_COMMITTER_NAME: 'ToolsEnabled',
      GIT_COMMITTER_EMAIL: 'support@toolsenabled.ai',
    };
    git(dir, ['commit', '-m', 'chore: base'], teEnv);
    const baseSha = git(dir, ['rev-parse', 'HEAD']).trim();

    fs.writeFileSync(path.join(dir, 'a.txt'), 'clean\n');
    git(dir, ['add', 'a.txt']);
    git(dir, ['commit', '-m', 'feat: clean ToolsEnabled commit'], teEnv);
    const okGate = checkGitAttributionGate(dir, { baseRef: baseSha });
    assert.equal(okGate.ok, true, `expected pass: ${okGate.violations.join('; ')}`);

    fs.writeFileSync(path.join(dir, 'b.txt'), 'bad\n');
    git(dir, ['add', 'b.txt']);
    const badTrailer = 'Co-Authored-By: ' + 'Cla' + 'ude <noreply@' + 'anthro' + 'pic.com>';
    git(dir, ['commit', '-m', `fix: test\n\n${badTrailer}`], teEnv);
    const badGate = checkGitAttributionGate(dir, { baseRef: baseSha });
    assert.equal(badGate.ok, false);
    assert.ok(badGate.violations.some((v) => v.includes('Co-Authored-By')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
