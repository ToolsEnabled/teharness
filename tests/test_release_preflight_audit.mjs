// The release privacy audit must flag real personal data and leave documented
// placeholders, provider registries and code filenames alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = fs.readFileSync(path.join(ROOT, 'scripts', 'release-preflight.sh'), 'utf8');
function extractNodeAudit(source) {
  const match = source.match(/<<'NODE_AUDIT'\r?\n([\s\S]*?)\r?\nNODE_AUDIT(?:\r?\n|$)/);
  assert.ok(match, 'scripts/release-preflight.sh must contain a NODE_AUDIT heredoc');
  return match[1];
}

const audit = extractNodeAudit(script);

// Fixture text is assembled from pieces so this test file never trips the audit itself.
const H = '/' + 'home/';
const W = 'C:\\' + 'Users\\';
const Y = 'yah' + 'oo.com';
const P = 'patent ' + 'application';

function runAudit(files, { simulateWin32Paths = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teharness-audit-'));
  try {
    const all = { 'site-preview/index.html': '<p>preview</p>\n', ...files };
    for (const [rel, text] of Object.entries(all)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    const preamble = simulateWin32Paths
      ? [
          "const __path = require('node:path');",
          'const __origRelative = __path.relative;',
          "__path.sep = '\\\\';",
          "__path.relative = (...args) => __origRelative(...args).replace(/\\//g, '\\\\');",
        ].join('\n') + '\n'
      : '';
    const r = spawnSync(process.execPath, ['--input-type=commonjs', '-', dir], { input: preamble + audit, encoding: 'utf8' });
    return r.stderr.split(/\r?\n/).filter(line => line.includes('[VIOLATION]'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('placeholder home directories are not reported as leaked user paths', () => {
  const found = runAudit({
    'docs/a.md': `${H}user/workspace\n${H}YOU/.fleet\n${W}YOU\\Projects\n/` + `Users/.../x\n`,
    'docs/b.md': `${H}alice/secret\n${W}bob\\Desktop\n`,
  });
  assert.deepEqual(found.map(v => v.match(/\("(.*)"\)/)[1]), [`${H}alice`, `${W}bob`]);
});

test('only TEVault provider-host map entries may name personal mail domains', () => {
  const registry = 'server/vendor/connectors/tevault/src/names.js';
  const found = runAudit({
    [registry]: `const IDP = {\n  '${Y}': ['login.${Y}'],\n};\nconst note = 'write to me at ${Y}';\n`,
    'server/other.js': `  '${Y}': ['login.${Y}'],\n`,
  });
  assert.equal(found.length, 3, found.join('\n'));
  assert.ok(found.some(v => v.includes(`${registry}:4:`)));
  assert.ok(found.every(v => !v.includes(`${registry}:2:`)));
});

test('checkpoint code modules pass while restricted names and artifacts still fail', () => {
  const found = runAudit({
    'server/fleet/audit-checkpoint.js': 'export {};\n',
    'docs/checkpoint-notes.md': 'x\n',
    'server/patent-checkpoint.js': 'export {};\n',
    'models/checkpoint.mjs.ckpt': 'x\n',
  });
  const named = found.filter(v => v.includes('restricted patent/weight/key pattern')).map(v => v.split(':')[0].trim());
  assert.ok(!named.some(v => v.endsWith('audit-checkpoint.js')), found.join('\n'));
  assert.ok(named.some(v => v.endsWith('checkpoint-notes.md')));
  assert.ok(named.some(v => v.endsWith('patent-checkpoint.js')));
  assert.ok(found.some(v => v.includes('checkpoint.mjs.ckpt')));
});

test('patent markers are exempt only for the reviewed TEVault consent guards', () => {
  const guard = (lead) => `  if (/docusign|${lead}|${P}/i.test(text)) {\n`;
  const found = runAudit({
    'server/vendor/connectors/tevault/src/firefox/page.js': guard('declaration and power'),
    'server/vendor/connectors/tevault/src/provision.js': guard('under penalty of perjury') + `// ${P.toUpperCase()} draft\n`,
    'server/other.js': guard('under penalty of perjury'),
    'docs/draft.md': `${P.toUpperCase()} draft\n`,
  });
  const lines = found.map(v => v.replace('[VIOLATION]', '').trim().split(':').slice(0, 2).join(':')).sort();
  // The guards themselves pass; other marker lines, even in a guarded file, are still flagged.
  assert.deepEqual(lines, ['docs/draft.md:1', 'server/other.js:1', 'server/vendor/connectors/tevault/src/provision.js:2']);
});

test('anti-hardcoding guards flag double-backslash Windows paths, /root, internal deploy dirs, owner ports, and unguarded getuid paths', () => {
  const found = runAudit({
    'tests/a.mjs': `const p = 'C:\\\\` + `Users\\\\bob\\\\Work';\nconst r = '/` + `root/secret';\n`,
    'server/lib/bad.mjs': [
      `const d = 'teharness-' + 'live';`,
      `const x = 'teharness-' + 'live';`.replace("' + '", ''),
      `const u = 'http://127.0.0.1:452' + '81';`.replace("' + '", ''),
      `const DEFAULT_LOCAL_LLM_URL = 'http://127.0.0.1:180' + '88';`.replace("' + '", ''),
      `const sock = '/run/' + 'user/' + process.getuid();`.replace("' + '", ''),
    ].join('\n') + '\n',
  });
  assert.ok(found.some(v => v.includes('tests/a.mjs:1:') && v.includes('local user path')), found.join('\n'));
  assert.ok(found.some(v => v.includes('tests/a.mjs:2:') && v.includes('local user path')), found.join('\n'));
  assert.ok(found.some(v => v.includes('server/lib/bad.mjs:2:') && v.includes('internal deploy')), found.join('\n'));
  assert.ok(found.some(v => v.includes('server/lib/bad.mjs:3:') && v.includes('hardcoded internal/local-GPU port')), found.join('\n'));
  assert.ok(found.some(v => v.includes('server/lib/bad.mjs:4:') && v.includes('hardcoded internal/local-GPU port')), found.join('\n'));
  assert.ok(found.some(v => v.includes('server/lib/bad.mjs:5:') && v.includes('unguarded Linux-only')), found.join('\n'));
});

test('release-preflight.sh catches planted closed-core formula names and tokens without self-matching', () => {
  const scriptPath = path.join(ROOT, 'scripts', 'release-preflight.sh');
  const scriptSrc = fs.readFileSync(scriptPath, 'utf8');
  // Extract the exact regex literals from scripts/release-preflight.sh
  const formulaMatch = scriptSrc.match(/const closedFormulaRe = (\/.+\/[a-z]*);/);
  const tokenMatch = scriptSrc.match(/const closedCoreTokenRe = (\/.+\/[a-z]*);/);
  assert.ok(formulaMatch && tokenMatch, 'closedFormulaRe and closedCoreTokenRe must exist in release-preflight.sh');
  const closedFormulaRe = eval(formulaMatch[1]);
  const closedCoreTokenRe = eval(tokenMatch[1]);

  // Planted closed-core formula names (assembled dynamically so this test file stays clean)
  const plantedFormulas = [
    ['g', '(x)/', 'm', '(x)/', 'r', '(x)/', 'gam', 'ma(x)'].join(''),
    ['see gam', 'ma(x) routing'].join(''),
    ['score = ', 'g', '(x) + 1'].join(''),
    ['router ', 'm', '(x)'].join(''),
    ['reward ', 'r', '(x)'].join(''),
  ];
  for (const sample of plantedFormulas) {
    assert.equal(closedFormulaRe.test(sample), true, `closedFormulaRe must catch: ${sample}`);
  }
  // Open-core f(x) and t(x) and identifiers like log(x) must NOT false-positive
  for (const okSample of ['f(x) contract gate', 't(x) preset', 'Math.log(x)', 'config(x)', 'transform(x)']) {
    assert.equal(closedFormulaRe.test(okSample), false, `closedFormulaRe must not false-positive on: ${okSample}`);
  }
  // Planted closed-core tokens
  for (const tok of [['tephone', 'use'].join(''), ['owner-phone', '-mcp'].join(''), ['dot-', 'access'].join(''), ['switch', 'board'].join(''), ['lead-', 'comms'].join('')]) {
    assert.equal(closedCoreTokenRe.test(tok), true, `closedCoreTokenRe must catch: ${tok}`);
  }
});

test('release-preflight.sh flags D330 banned public phrases across docs, code, and site-preview without false positives', () => {
  const found = runAudit({
    'README.md': 'TEHarness connects to the optional hosted TECI model API.\n',
    'docs/bad.md': ['Do not mention TECI', ' harness or an offload', ' engine here.\n'].join(''),
    'site-preview/index.html': ['<h3>TECI + ', 'TECI', ' Harness</h3>\n'].join(''),
    'server/bad.mjs': ['const label = "TECI ', 'Offload ', 'Engine";\n'].join(''),
  });
  assert.ok(found.some(v => v.includes('docs/bad.md:1:') && v.includes('D330 banned public phrase')), found.join('\n'));
  assert.ok(found.some(v => v.includes('site-preview/index.html:1:') && v.includes('D330 banned public phrase')), found.join('\n'));
  assert.ok(found.some(v => v.includes('server/bad.mjs:1:') && v.includes('D330 banned public phrase')), found.join('\n'));
  assert.ok(found.every(v => !v.includes('README.md')), found.join('\n'));
});

test('release-preflight.sh NODE_AUDIT extraction handles CRLF and normalizes Windows backslash paths to POSIX slashes', () => {
  const crlfScript = script.replace(/\r?\n/g, '\r\n');
  assert.equal(extractNodeAudit(crlfScript).replace(/\r\n/g, '\n'), audit.replace(/\r\n/g, '\n'));

  const registry = 'server/vendor/connectors/tevault/src/names.js';
  const guard = (lead) => `  if (/docusign|${lead}|${P}/i.test(text)) {\n`;
  const found = runAudit({
    [registry]: `const IDP = {\n  '${Y}': ['login.${Y}'],\n};\nconst note = 'write to me at ${Y}';\n`,
    'server/vendor/connectors/tevault/src/provision.js': guard('under penalty of perjury') + `// ${P.toUpperCase()} draft\n`,
    'docs/bad.md': ['Do not mention TECI', ' harness here.\n'].join(''),
  }, { simulateWin32Paths: true });
  assert.ok(found.some(v => v.includes(`${registry}:4:`)), found.join('\n'));
  assert.ok(found.every(v => !v.includes(`${registry}:2:`)), found.join('\n'));
  assert.ok(found.some(v => v.includes('server/vendor/connectors/tevault/src/provision.js:2:')), found.join('\n'));
  assert.ok(found.every(v => !v.includes('server/vendor/connectors/tevault/src/provision.js:1:')), found.join('\n'));
  assert.ok(found.some(v => v.includes('docs/bad.md:1:') && v.includes('D330 banned public phrase')), found.join('\n'));
  assert.ok(found.every(v => !v.includes('\\')), `expected POSIX paths in violations: ${found.join('\n')}`);
});
