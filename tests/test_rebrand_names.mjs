// The product-name check reports retired names a person reads, as whole words.
// Identifiers that saved state and tests depend on, and bundled programs, are left alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OLD = 'TE' + 'SI';
const old = OLD.toLowerCase();

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-rebrand-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const rebrand = (dir, mode) => spawnSync(process.execPath,
  [path.join(ROOT, 'scripts', 'rebrand.mjs'), '--root', dir, mode], { encoding: 'utf8' });

const identifiers = [
  `const managed = ws.managedBy === '${old}';`,
  `const cookie = '${old}_local_' + id;`,
  `fetch('/api/${old}-workspaces');`,
  `const dir = process.env.TEHARNESS_${OLD}_PROFILE_DIR;`,
  `let terminal${OLD[0]}${old.slice(1)}Home = null;`,
  `import { list } from './lib/${old}-workspace-catalog.mjs';`,
].join('\n') + '\n';

test('identifiers, module names and bundled programs pass the name check unchanged', t => {
  const dir = fixture({
    [`server/lib/${old}-workspace-catalog.mjs`]: identifiers,
    'server/vendor/fleet/runtime/a.js': `// Every ${OLD} instance\n`,
    'server/vendor/connectors/tevault/src/b.js': `// ${OLD} vault\n`,
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const check = rebrand(dir, '--check');
  assert.equal(check.status, 0, check.stdout + check.stderr);
  rebrand(dir, '--apply');
  assert.equal(fs.readFileSync(path.join(dir, `server/lib/${old}-workspace-catalog.mjs`), 'utf8'), identifiers);
});

test('a user-visible retired name fails the check and --apply renames only that word', t => {
  const line = `throw Error('${OLD} could not open the workspace'); if (ws.managedBy === '${old}') x();\n`;
  const dir = fixture({ 'server/workspace-files.mjs': line });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const check = rebrand(dir, '--check');
  assert.equal(check.status, 1);
  assert.match(check.stdout, /retired name left {2}server\/workspace-files\.mjs:1/);
  rebrand(dir, '--apply');
  assert.equal(fs.readFileSync(path.join(dir, 'server/workspace-files.mjs'), 'utf8'),
    line.replace(`'${OLD} could`, `'TECI could`));
  assert.equal(rebrand(dir, '--check').status, 0);
});

test('D330 banned public phrases fail rebrand --check while TEHarness and TECI pass', t => {
  const th = ['TECI', ' harness'].join('');
  const tH = ['TECI', ' Harness'].join('');
  const tDash = ['teci', '-harness'].join('');
  const oe = ['offload', ' engine'].join('');
  const dir = fixture({
    'docs/bad.md': `Use ${th} or ${tH} (${tDash}) with the ${oe}.\n`,
    'docs/good.md': 'Use TEHarness with the optional hosted TECI model API.\n',
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bad = rebrand(dir, '--check');
  assert.equal(bad.status, 1, 'D330 banned phrases must fail --check');
  assert.match(bad.stdout, /retired name left {2}docs\/bad\.md:1/);

  fs.unlinkSync(path.join(dir, 'docs/bad.md'));
  const good = rebrand(dir, '--check');
  assert.equal(good.status, 0, good.stdout + good.stderr);
});
