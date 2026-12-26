// d74-d129-hygiene-gate.mjs — Generic deterministic gate enforcing:
//   - global:D74  zero personal home paths / personal accounts in shipped code
//   - global:D129 zero profanity in shipped code, hooks, and prompts
//   - global:D156 zero unconditional live probes of retired standalone tesi-local-app
import fs from 'node:fs';
import path from 'node:path';

const SCAN_ROOTS = ['bin', 'server', 'tui', 'web', 'desktop', 'scripts', 'tests'];
const EXT_RE = /\.(?:mjs|cjs|js|py|sh|css|html)$/;

const SELF_SKIP = new Set([
  'scripts/lib/d74-d129-hygiene-gate.mjs',
  'scripts/rebrand.mjs',
  'scripts/release-preflight.sh',
  'scripts/pr-doctor.mjs',
]);

const GENERIC_HOME_USERS = new Set([
  'user', 'users', 'operator', 'alice', 'bob', 'carol', 'dave', 'eve',
  'test', 'tester', 'dev', 'developer', 'runner', 'ubuntu', 'debian', 'guest',
  'example', 'me', 'teharness', 'sandbox', 'you', 'owner', 'username', 'name',
  'foo', 'bar', 'baz', 'demo', 'customer', 'member', 'agent', 'worker', 'node',
  'app', 'admin', 'root', 'someone', 'myuser', 'yourname', 'your-user', 'teci',
  'ci', 'build', 'nobody', 'acct', 'account', 'lead', 'host', 'client', 'local',
  'person', 'family', 'jane', 'john', 'alex', 'sam', 'pat', 'chris', 'k',
  'a', 'b', 'c', 'x', 'y', 'z', 'u', 'u1', 'u2', 'tmp', '...', 'test-worker',
]);

// Base64-encoded profanity word stems (global:D129) so the gate itself contains zero raw profanity.
const PROFANITY_STEMS = [
  'ZnVjaw==', 'c2hpdA==', 'Yml0Y2g=', 'YXNzaG9sZQ==', 'YmFzdGFyZA==', 'ZGFtbg==', 'Y3JhcA==', 'YnVsbHNoaXQ=',
].map((b) => Buffer.from(b, 'base64').toString('utf8'));
const PROFANITY_RE = new RegExp(`\\b(?:${PROFANITY_STEMS.join('|')})(?:s|ed|ing|er|ers)?\\b`, 'gi');

const HOME_PATH_RE = /(?:\/home\/|\/Users\/|[A-Za-z]:\\+Users\\+)([A-Za-z0-9._-]{1,32})(?=[\\/"'`\s,;:\])]|$)/g;
const LEGACY_TESI_RE = /tesi-local-app|127\.0\.0\.1:45180/g;

function lineOf(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function checkHygiene(repoDir) {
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
      if (SELF_SKIP.has(rel)) continue;
      if (rel.startsWith('server/vendor/knowledge/')) continue;
      scannedFiles += 1;
      const src = fs.readFileSync(full, 'utf8');

      // 1. Personal home paths (global:D74)
      HOME_PATH_RE.lastIndex = 0;
      let m;
      while ((m = HOME_PATH_RE.exec(src)) !== null) {
        const user = m[1].toLowerCase();
        if (GENERIC_HOME_USERS.has(user)) continue;
        if (/^<|^\$|^\{|^%/.test(user)) continue;
        // Skip test fixtures intentionally scanning for non-generic names
        if (rel === 'tests/test_issue_fixes_20261216.mjs' || rel === 'tests/test_retire_harden_20261216.mjs') continue;
        violations.push(`${rel}:${lineOf(src, m.index)}: [d74-personal-path] non-generic home path segment "${m[1]}"`);
        if (violations.length >= 60) return;
      }

      // 2. Zero profanity in shipped runtime code & tests (global:D129)
      if (!rel.startsWith('server/vendor/')) {
        PROFANITY_RE.lastIndex = 0;
        while ((m = PROFANITY_RE.exec(src)) !== null) {
          // Allow test_retire_harden_20261216 synthetic test via Buffer.from only
          violations.push(`${rel}:${lineOf(src, m.index)}: [d129-profanity] profanity token found in shipped source`);
          if (violations.length >= 60) return;
        }
      }

      // 3. No unconditional live reads of retired standalone tesi-local-app in runtime server code (global:D156)
      if (rel.startsWith('server/') && !rel.startsWith('server/vendor/fleet/')) {
        LEGACY_TESI_RE.lastIndex = 0;
        while ((m = LEGACY_TESI_RE.exec(src)) !== null) {
          const ctx = src.slice(Math.max(0, m.index - 400), Math.min(src.length, m.index + 400));
          const gated = /TEHARNESS_LEGACY_TESI_|allowLegacy|explicit|legacy.*opt-in/i.test(ctx);
          // Also ignore pure comments
          const lineStart = src.lastIndexOf('\n', m.index) + 1;
          const lineText = src.slice(lineStart, src.indexOf('\n', m.index) === -1 ? src.length : src.indexOf('\n', m.index));
          if (/^\s*(?:\/\/|\*)/.test(lineText) || gated) continue;
          violations.push(`${rel}:${lineOf(src, m.index)}: [d156-retired-tesi] unconditional reference to retired standalone "${m[0]}" without legacy opt-in guard`);
          if (violations.length >= 60) return;
        }
      }
    }
  }

  for (const root of SCAN_ROOTS) walk(path.join(absRoot, root));
  return {
    name: 'd74-d129-hygiene',
    ok: violations.length === 0,
    scannedFiles,
    violations,
  };
}
