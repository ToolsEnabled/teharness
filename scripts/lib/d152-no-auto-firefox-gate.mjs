// d152-no-auto-firefox-gate.mjs — Generic deterministic gate enforcing zero automated Firefox
// in runnable TEHarness product code (global:D152 / teharness-sign-in:D14/D15).
import fs from 'node:fs';
import path from 'node:path';

const SCAN_ROOTS = ['bin', 'server', 'tui', 'web', 'desktop'];
const EXT_RE = /\.(?:mjs|cjs|js|py|sh)$/;

function stripComments(src, isPythonOrShell) {
  if (isPythonOrShell) {
    return src.replace(/(^|\s)#[^\n]*/g, '$1');
  }
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function lineOf(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

const RULES = [
  {
    id: 'launchFirefox-usage',
    re: /\blaunchFirefox\b/g,
    skipPathRe: /server\/vendor\/connectors\/tevault\/src\/firefox\/launch\.js$/,
    msg: 'automated Firefox launcher reference (launchFirefox) is banned (global:D152)',
  },
  {
    id: 'geckodriver-marionette',
    re: /\bgeckodriver\b|--marionette\b/gi,
    skipPathRe: /server\/vendor\/connectors\/tevault\/src\/firefox\//,
    msg: 'automated Firefox WebDriver/Marionette automation is banned (global:D152)',
  },
  {
    id: 'firefox-headless-or-noremote',
    re: /(?:firefox(?:-esr)?\s+--(?:headless|no-remote|remote-debugging-port)|\[\s*['"]firefox(?:-esr)?['"]\s*,\s*['"]--(?:headless|no-remote)['"])/gi,
    skipPathRe: /server\/vendor\/connectors\/tevault\/src\/firefox\//,
    msg: 'automated headless/no-remote Firefox spawn is banned (global:D152)',
  },
  {
    id: 'firefox-primary-driver',
    re: /(?<!function\s)\bcreateFirefoxDriver\s*\(|primary\s*[:=]\s*['"]firefox['"]/g,
    skipPathRe: null,
    msg: 'Firefox browser driver selection is banned; use Chromium/CDP Computer Card only (global:D152)',
  },
];

export function checkNoAutoFirefox(repoDir) {
  const absRoot = path.resolve(repoDir);
  const violations = [];
  let scannedFiles = 0;

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '__pycache__' || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!EXT_RE.test(ent.name)) continue;
      const rel = path.relative(absRoot, full).split(path.sep).join('/');
      if (rel.includes('/tests/') || rel.includes('/test/')) continue;
      scannedFiles += 1;
      const raw = fs.readFileSync(full, 'utf8');
      const stripped = stripComments(raw, /\.(?:py|sh)$/.test(ent.name));
      for (const rule of RULES) {
        if (rule.skipPathRe && rule.skipPathRe.test(rel)) continue;
        rule.re.lastIndex = 0;
        let m;
        while ((m = rule.re.exec(stripped)) !== null) {
          const ln = lineOf(stripped, m.index);
          violations.push(`${rel}:${ln}: [${rule.id}] ${rule.msg}`);
          if (violations.length >= 60) return;
        }
      }
    }
  }

  for (const root of SCAN_ROOTS) walk(path.join(absRoot, root));
  return {
    name: 'd152-no-auto-firefox',
    ok: violations.length === 0,
    scannedFiles,
    violations,
  };
}
