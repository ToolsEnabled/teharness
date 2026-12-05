#!/usr/bin/env bash
# release-preflight.sh — Source-available release verification gate for TEHarness.
# Verifies:
#   1. Required release packaging files, FSL-1.1-MIT LICENSE, .gitignore, package.json
#   2. Zero personal data / private environment leaks (local paths, private IPs, non-generic emails)
#   3. Zero unpublished/non-allowlisted Zenodo citations
#   4. Zero leaked model weights, checkpoints, secrets, credentials, or patent drafts
#   5. `node --check` passes on every .mjs and .js file
#   6. `npm pack --dry-run` succeeds cleanly, checks world-readable modes, and excludes state/, shots/, secrets, and artifacts
#   7. Website screenshot manifest freshness when site-preview/assets/shots/shots-manifest.json exists
#
# Optional flags:
#   --refresh-shots   Regenerate site-preview/assets/shots/ from current build before auditing
#
# Exits non-zero on ANY violation.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

export npm_config_logs_max=0
export npm_config_update_notifier=false
export npm_config_audit=false
export npm_config_fund=false
export npm_config_offline=true

REFRESH_SHOTS=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --refresh-shots)
      REFRESH_SHOTS=1
      ;;
    -h|--help)
      echo "Usage: bash scripts/release-preflight.sh [--refresh-shots]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

FAILURES=0

pass() { printf '  [PASS] %s\n' "$1"; }
fail() { printf '  [FAIL] %s\n' "$1" >&2; FAILURES=$((FAILURES + 1)); }
section() { printf '\n==> %s\n' "$1"; }

echo "TEHarness Release Preflight"
echo "Repository: ${ROOT_DIR}"

if [ "${REFRESH_SHOTS}" -eq 1 ]; then
  section "0. Refreshing website screenshots (--refresh-shots)"
  if node "${ROOT_DIR}/scripts/refresh-site-shots.mjs" --out "${ROOT_DIR}/site-preview/assets/shots"; then
    pass "Refreshed site-preview/assets/shots/ from current build"
  else
    fail "Failed to refresh site-preview/assets/shots/"
  fi
fi

# ---------------------------------------------------------------------------
# 1. Node.js availability
# ---------------------------------------------------------------------------
section "1. Toolchain check"
if ! command -v node >/dev/null 2>&1; then
  fail "node is not installed or not in PATH"
  exit 1
fi
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  fail "Node.js >= 20 required (found $(node -v))"
else
  pass "Node.js $(node -v)"
fi

resolve_npm_bin() {
  local node_real_dir npm_candidate npm_real
  node_real_dir="$(dirname "$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)")"
  if [ -x "${node_real_dir}/npm" ]; then
    printf '%s\n' "${node_real_dir}/npm"
    return 0
  fi
  npm_candidate="$(command -v npm 2>/dev/null || true)"
  if [ -n "${npm_candidate}" ]; then
    npm_real="$(readlink -f "${npm_candidate}" 2>/dev/null || printf '%s' "${npm_candidate}")"
    case "${npm_real}" in
      /usr/*|/opt/*)
        printf '%s\n' "${npm_candidate}"
        return 0
        ;;
      *)
        if [ -x /usr/bin/npm ]; then
          printf '%s\n' "/usr/bin/npm"
          return 0
        fi
        printf '%s\n' "${npm_candidate}"
        return 0
        ;;
    esac
  fi
  if [ -x /usr/bin/npm ]; then
    printf '%s\n' "/usr/bin/npm"
    return 0
  fi
  return 1
}

NPM_BIN="$(resolve_npm_bin || true)"
if [ -z "${NPM_BIN}" ]; then
  fail "npm is not installed or not in PATH"
else
  pass "npm $("${NPM_BIN}" -v) (${NPM_BIN})"
fi

# ---------------------------------------------------------------------------
# 2. Required packaging files & manifest checks
# ---------------------------------------------------------------------------
section "2. Source-available packaging & manifest checks"

REQUIRED_FILES=(
  "README.md"
  "LICENSE"
  "SECURITY.md"
  "CONTRIBUTING.md"
  "CHANGELOG.md"
  ".gitignore"
  "docs/ARCHITECTURE.md"
  "docs/ROLLOUT-CHECKLIST.md"
  "site-preview/index.html"
  "site-preview/styles.css"
  "site-preview/app.js"
  "scripts/release-preflight.sh"
  "package.json"
  "bin/teharness.mjs"
)

for f in "${REQUIRED_FILES[@]}"; do
  if [ -s "${ROOT_DIR}/${f}" ]; then
    pass "Required file present: ${f}"
  else
    fail "Missing or empty required file: ${f}"
  fi
done

if [ -f "${ROOT_DIR}/LICENSE" ] && grep -q "Functional Source License, Version 1.1, MIT Future License" "${ROOT_DIR}/LICENSE" && grep -q "FSL-1.1-MIT" "${ROOT_DIR}/LICENSE"; then
  pass "LICENSE verified as FSL-1.1-MIT"
else
  fail "LICENSE does not appear to be Functional Source License, Version 1.1, MIT Future License (FSL-1.1-MIT)"
fi

for sub_lic in "server/vendor/fleet/runtime/LICENSE" "server/vendor/connectors/tevault/LICENSE"; do
  if [ -f "${ROOT_DIR}/${sub_lic}" ] && grep -q "Functional Source License, Version 1.1, MIT Future License" "${ROOT_DIR}/${sub_lic}" && grep -q "FSL-1.1-MIT" "${ROOT_DIR}/${sub_lic}"; then
    pass "${sub_lic} verified as FSL-1.1-MIT"
  else
    fail "${sub_lic} does not appear to be FSL-1.1-MIT"
  fi
done

if [ -f "${ROOT_DIR}/.gitignore" ]; then
  for ign in "state/" "shots/" "node_modules/" ".env" "*.log"; do
    if grep -Fqx "${ign}" "${ROOT_DIR}/.gitignore"; then
      pass ".gitignore excludes ${ign}"
    else
      fail ".gitignore missing required pattern: ${ign}"
    fi
  done
fi

if [ -f "${ROOT_DIR}/package.json" ]; then
  if node --input-type=commonjs -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    const errs = [];
    if (!pkg.name || typeof pkg.name !== "string") errs.push("missing package name");
    if (!pkg.version || typeof pkg.version !== "string") errs.push("missing package version");
    if (pkg.private === true) errs.push("package.json has private: true");
    if (pkg.license !== "FSL-1.1-MIT") errs.push(`expected license FSL-1.1-MIT, got ${pkg.license}`);
    for (const subPkgPath of ["server/vendor/fleet/runtime/package.json", "server/vendor/connectors/tevault/package.json"]) {
      const subPkg = JSON.parse(fs.readFileSync(subPkgPath, "utf8"));
      if (subPkg.license !== "FSL-1.1-MIT") errs.push(`${subPkgPath}: expected license FSL-1.1-MIT, got ${subPkg.license}`);
    }
    if (!pkg.bin) {
      errs.push("missing bin field in package.json");
    } else {
      const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin);
      if (bins.length === 0) errs.push("bin map is empty");
      for (const rel of bins) {
        const full = path.resolve(rel);
        if (!fs.existsSync(full)) {
          errs.push(`bin target missing: ${rel}`);
        } else {
          const head = fs.readFileSync(full, "utf8").split("\n")[0] || "";
          if (!head.startsWith("#!/usr/bin/env node")) {
            errs.push(`bin target missing node shebang: ${rel}`);
          }
          const mode = fs.statSync(full).mode;
          if ((mode & 0o111) === 0) {
            errs.push(`bin target not executable: ${rel}`);
          }
        }
      }
    }
    if (errs.length) {
      for (const e of errs) console.error(e);
      process.exit(1);
    }
  '; then
    pass "package.json metadata and executable bin entry valid"
  else
    fail "package.json validation failed (see errors above)"
  fi
fi

# ---------------------------------------------------------------------------
# 3. Privacy (D74), secrets, weights, checkpoints & patent-boundary audit
# ---------------------------------------------------------------------------
section "3. Privacy (D74), secrets, weights & IP boundary audit"

if node --input-type=commonjs - "${ROOT_DIR}" <<'NODE_AUDIT'
const fs = require('node:fs');
const path = require('node:path');

const rootDir = process.argv[2];
const SKIP_DIRS = new Set(['.git', 'node_modules', 'state', 'shots', '__pycache__']);
const ALLOWED_EMAILS = new Set(['security@toolsenabled.ai', 'support@toolsenabled.ai', 'noreply@toolsenabled.ai']);
const ALLOWED_EMAIL_DOMAINS = new Set(['example.com', 'example.org', 'example.net']);
// Genuine third-party MIT/BSD upstream attribution files whose copyright notices must stay intact.
const UPSTREAM_ATTRIBUTION_FILES = new Set([
  'tui/computer/novnc/core/des.js',
  'tui/computer/ws/COPYRIGHT',
  'tui/computer/ws/package.json',
]);
const ALLOWED_ZENODO_IDS = new Set(['23757776', '23757785', '23439764', '23439871']);
const FORBIDDEN_EXTENSIONS = new Set([
  '.safetensors', '.gguf', '.pt', '.pth', '.ckpt', '.bin', '.onnx',
  '.h5', '.hdf5', '.npz', '.npy', '.pkl', '.pickle', '.pem', '.key',
  '.p12', '.pfx', '.sqlite', '.db', '.tgz', '.tar', '.zip',
]);
const BINARY_EXTENSIONS = new Set([
  '.woff', '.woff2', '.ttf', '.otf', '.png', '.jpg', '.jpeg', '.webp', '.ico', '.gif',
]);
const MAX_SHIPPED_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

const violations = [];
// The distributable includes its runtime dependencies. Only these audited bytes qualify.
const enginePath = 'server/vendor/connectors/toolsengine-0.2.0-alpha.5.tar.gz';
const engineSha256 = 'e54d2496fcd4dfca5a8511fce7a8e0ceb651289b279ee7184bd76d2f1991df1c';

const forbiddenNameRe = /(?:patent|provisional|claim-set|weights|checkpoint|training-recipe|spine-overlay|id_rsa|id_ed25519)/i;

// Constructed with single-char classes so this audit script does not self-trigger.
const localPathRe = /(?:\/[h]ome\/|\/[U]sers\/|\/[r]oot\/)[A-Za-z0-9._-]+|[A-Za-z]:(?:\\+|\/+)[U]sers(?:\\+|\/+)[A-Za-z0-9._-]+/g;
// Generic documentation placeholders and the TECI guest's own home are not personal paths.
const PLACEHOLDER_USERS = new Set(['user', 'YOU', '...']);
const placeholderPath = (match) => PLACEHOLDER_USERS.has(match.split(/[\\/]/).pop());
// Generic internal deployment/runtime path & device-name leaks (never belong in shipped code).
const internalDeployLeakRe = /(?:teharness-[l]ive|tesi-[l]ive|surface-[t]erminal|surface-key-[r]elay|\/opt\/tesi-[m]icrovm-v\d+|knowledge-mcp\/(?:1\.1\.0-|ahead)|\/run\/user\/1000)/i;
// Closed-core / private runtime tokens & closed formula names (D148 / D168 — strictly prohibited).
const closedCoreTokenRe = /(?:tephone[u]se|owner-phone-[m]cp|dot-[a]ccess|dot_[a]ccess|switch[b]oard|owner-[r]untime|agy-worker-[m]cp|telogins-[b]ridge|lead-[c]omms|fra[h]ub)/i;
const closedFormulaRe = /(?<![A-Za-z0-9_])(?:gamm[a]|[gmr])\s*\(\s*[x]\s*\)/i;
// D330 public naming boundary: TECI is only the hosted model called via the API.
const d330BannedPhraseRe = /\b(?:teci\s+[h]arness|offload[\s-]+[e]ngine)\b/i;
const d330BannedSlugRe = /\bteci[_-]+[h]arness\b/i;
const d330HeroLockWorkspaceRe = /^\s*"workspace":\s*"~\/workspace\/teci-[h]arness"\s*$/;
// Shipped-code scope where hardcoded internal/local-GPU ports and Linux-only getuid paths are banned.
const SHIPPED_CODE_PREFIXES = ['bin/', 'server/', 'tui/', 'web/', 'packaging/', 'docs/'];
const hardcodedOwnerPortRe = /(?::45[2]81\b|:45[1]80\b|DEFAULT_LOCAL_LLM_URL\s*=\s*['"]https?:\/\/[^'"]*180[8]8)/;
const unguardedLinuxRunUserRe = /['"]\/run\/user\/['"]\s*\+\s*process\.getuid\(\)/;
// TEVault's sign-in provider registry maps provider domains to their login hosts.
const providerRegistry = 'server/vendor/connectors/tevault/src/names.js';
const providerHostEntryRe = /^\s*'[a-z0-9.-]+': \[(?:'[a-z0-9.-]+'(?:, )?)+\],?$/;
// JavaScript modules named for audit checkpoints are code, not model checkpoints.
const codeCheckpointNameRe = /^[a-z0-9-]*checkpoint[a-z0-9-]*\.[cm]?js$/i;
const restrictedNameWithoutCheckpointRe = /(?:patent|provisional|claim-set|weights|training-recipe|spine-overlay|id_rsa|id_ed25519)/i;
// TEVault refuses to fill legal forms; these guards name the forms they refuse.
const consentGuards = new Map([
  ['server/vendor/connectors/tevault/src/firefox/page.js', /\|declaration and power\|patent [a]pplication\/i\.test\(text\)/],
  ['server/vendor/connectors/tevault/src/provision.js', /\|under penalty of perjury\|patent [a]pplication\/i\.test\(text\)/],
]);
const tailscaleIpRe = /\b(?:100\.\d{1,3}|140\.82|149\.248)\.\d{1,3}\.\d{1,3}\b/g;
const privateIpRe = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g;
const privateHostRe = /\.ts\.net\b|\btail[n]et\b|\bssh\s+(?:-[A-Za-z0-9= ]+\s+)*[A-Za-z0-9._-]+@[A-Za-z0-9._-]+/gi;
const personalDomainRe = /\b(?:g[m]ail\.com|yah[o]o\.com|outl[o]ok\.com|icl[o]ud\.com|protonm[a]il\.com|[a-z0-9-]+\.e[d]u)\b/gi;
const emailRe = /(?<![A-Za-z0-9._%+-/])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const zenodoRe = /(?:zenodo\.org\/records\/|10\.5281\/zenodo\.|\bzenodo[\s:#-]+)(\d{5,})\b/gi;

const secretPatterns = [
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?[P]RIVATE KEY-----/ },
  { name: 'provider secret key', re: /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|teci_(?:live|sk)_[A-Za-z0-9_-]{16,})\b/ },
  { name: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'Google API key', re: /\bAIz[a][0-9A-Za-z_-]{30,}\b/ },
  { name: 'AWS access key', re: /\bAKI[A][0-9A-Z]{16}\b/ },
  { name: 'Slack token', re: /\bxo[x][baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: 'hardcoded Bearer token', re: /Authorization['":\s]+Bearer\s+[A-Za-z0-9._-]{24,}/i },
  { name: 'hardcoded JWT', re: /\bey[J][A-Za-z0-9_-]{8,}\.ey[J][A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { name: 'npm access token', re: /\bnp[m]_[A-Za-z0-9]{20,}\b/ },
  { name: 'xAI API key', re: /\bxa[i]-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'npmrc authToken', re: /_auth[T]oken\s*=\s*\S{8,}/i },
];

const patentDraftPatterns = [
  { name: 'provisional filing marker', re: /\bPROVISIONAL\s+[P]ATENT\b/i },
  { name: 'patent-draft marker', re: /\bPATENT\s+[A]PPLICATION\b/i },
  { name: 'confidential internal marker', re: /\bCONFIDENTIAL\s*[-:]\s*[I]NTERNAL\b/i },
  { name: 'do-not-distribute marker', re: /\bDO\s+NOT\s+[D]ISTRIBUTE\b/i },
  { name: 'restricted IP marker', re: /\bTRADE\s+[S]ECRET\b/i },
];

// Optional caller-provided denylist file (never committed to repo)
const extraPatterns = [];
if (process.env.PREFLIGHT_DENYLIST_FILE && fs.existsSync(process.env.PREFLIGHT_DENYLIST_FILE)) {
  const lines = fs.readFileSync(process.env.PREFLIGHT_DENYLIST_FILE, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    extraPatterns.push(new RegExp(trimmed, 'i'));
  }
}

let totalScanned = 0;
let sitePreviewScanned = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(rootDir, full);

    if (entry.isDirectory()) {
      if (entry.name === '__pycache__') { violations.push(`${rel}: forbidden Python bytecode directory (__pycache__)`); continue; }
      if (SKIP_DIRS.has(entry.name) || rel === 'dist') continue;
      walk(full);
      continue;
    }

    if (!entry.isFile()) continue;
    totalScanned += 1;
    if (rel.startsWith('site-preview' + path.sep) || rel.startsWith('site-preview/')) {
      sitePreviewScanned += 1;
    }

    const lowerName = entry.name.toLowerCase();
    const ext = path.extname(lowerName);

    if ((lowerName === '.env' || lowerName.startsWith('.env.')) && lowerName !== '.env.example') {
      violations.push(`${rel}: forbidden environment secret file`);
    }
    if (lowerName === 'telogins-local.json') {
      violations.push(`${rel}: local credentials file must live only in gitignored state/`);
    }
    if (rel.split(path.sep).join('/') === enginePath) {
      const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      if (digest !== engineSha256) violations.push(`${rel}: unexpected ToolsEngine distribution digest`);
      continue;
    }
    if (ext === '.pyc') { violations.push(`${rel}: forbidden Python bytecode file (.pyc)`); continue; }
    if (FORBIDDEN_EXTENSIONS.has(ext) || lowerName.endsWith('.tar.gz')) {
      violations.push(`${rel}: forbidden weight/checkpoint/key/archive file (${ext || '.tar.gz'})`);
    }
    const codeCheckpoint = codeCheckpointNameRe.test(entry.name) && !restrictedNameWithoutCheckpointRe.test(entry.name);
    if (forbiddenNameRe.test(entry.name) && !codeCheckpoint) {
      violations.push(`${rel}: filename matches restricted patent/weight/key pattern`);
    }

    const stat = fs.statSync(full);
    if (stat.size > MAX_SHIPPED_FILE_BYTES) {
      violations.push(`${rel}: file exceeds 2 MiB release budget (${stat.size} bytes)`);
    }

    if (BINARY_EXTENSIONS.has(ext)) continue;

    const buf = fs.readFileSync(full);
    if (buf.includes(0)) continue; // skip binary blobs

    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);

    lines.forEach((line, idx) => {
      const lineNo = idx + 1;

      for (const m of line.matchAll(localPathRe)) {
        if (placeholderPath(m[0])) continue;
        violations.push(`${rel}:${lineNo}: local user path leaked ("${m[0]}")`);
      }
      const relPosix = rel.split(path.sep).join('/');
      if (internalDeployLeakRe.test(line)) {
        violations.push(`${rel}:${lineNo}: internal deploy/runtime/device marker leaked ("${line.match(internalDeployLeakRe)[0]}")`);
      }
      if (closedCoreTokenRe.test(line)) {
        violations.push(`${rel}:${lineNo}: closed-core/internal token leaked ("${line.match(closedCoreTokenRe)[0]}")`);
      }
      if (closedFormulaRe.test(line)) {
        violations.push(`${rel}:${lineNo}: closed-core formula name leaked ("${line.match(closedFormulaRe)[0]}")`);
      }
      if (d330BannedPhraseRe.test(line)) {
        violations.push(`${rel}:${lineNo}: D330 banned public phrase leaked ("${line.match(d330BannedPhraseRe)[0]}")`);
      }
      if (d330BannedSlugRe.test(line) && !(relPosix === 'scripts/hero-lock.state.json' && d330HeroLockWorkspaceRe.test(line))) {
        violations.push(`${rel}:${lineNo}: D330 banned public slug leaked ("${line.match(d330BannedSlugRe)[0]}")`);
      }
      if (SHIPPED_CODE_PREFIXES.some((p) => relPosix.startsWith(p)) && hardcodedOwnerPortRe.test(line)) {
        violations.push(`${rel}:${lineNo}: hardcoded internal/local-GPU port leaked ("${line.match(hardcodedOwnerPortRe)[0]}")`);
      }
      if ((relPosix.startsWith('bin/') || relPosix.startsWith('server/lib/')) && unguardedLinuxRunUserRe.test(line) && !line.includes("typeof process.getuid === 'function'")) {
        violations.push(`${rel}:${lineNo}: unguarded Linux-only '/run/user/' + process.getuid() path (crashes on Windows)`);
      }
      for (const m of line.matchAll(tailscaleIpRe)) {
        violations.push(`${rel}:${lineNo}: Tailscale/CGNAT IP leaked ("${m[0]}")`);
      }
      for (const m of line.matchAll(privateIpRe)) {
        violations.push(`${rel}:${lineNo}: private RFC1918 IP leaked ("${m[0]}")`);
      }
      for (const m of line.matchAll(privateHostRe)) {
        violations.push(`${rel}:${lineNo}: private host/SSH/overlay-DNS reference leaked ("${m[0]}")`);
      }
      const providerHostLine = relPosix === providerRegistry && providerHostEntryRe.test(line);
      const upstreamNoticeFile = UPSTREAM_ATTRIBUTION_FILES.has(relPosix);
      for (const m of line.matchAll(personalDomainRe)) {
        if (providerHostLine || upstreamNoticeFile) continue;
        violations.push(`${rel}:${lineNo}: personal/institutional domain leaked ("${m[0]}")`);
      }
      for (const m of line.matchAll(emailRe)) {
        if (upstreamNoticeFile) continue;
        const email = m[0].toLowerCase();
        const domain = email.split('@')[1] || '';
        if (!ALLOWED_EMAILS.has(email) && !ALLOWED_EMAIL_DOMAINS.has(domain)) {
          violations.push(`${rel}:${lineNo}: non-allowlisted email leaked ("${m[0]}")`);
        }
      }
      for (const m of line.matchAll(zenodoRe)) {
        const id = m[1];
        if (!ALLOWED_ZENODO_IDS.has(id)) {
          violations.push(`${rel}:${lineNo}: non-allowlisted Zenodo record ID ("${id}")`);
        }
      }
      for (const sp of secretPatterns) {
        if (sp.re.test(line)) {
          violations.push(`${rel}:${lineNo}: possible secret detected (${sp.name})`);
        }
      }
      // TEVault's browser consent guard matches legal forms so it can refuse to sign them.
      const consentGuard = consentGuards.get(rel.split(path.sep).join('/'));
      const draftText = consentGuard ? line.replace(consentGuard, '') : line;
      for (const pp of patentDraftPatterns) {
        if (pp.re.test(draftText)) {
          violations.push(`${rel}:${lineNo}: restricted patent/confidential marker (${pp.name})`);
        }
      }
      for (const ep of extraPatterns) {
        if (ep.test(line)) {
          violations.push(`${rel}:${lineNo}: matched PREFLIGHT_DENYLIST_FILE pattern (${ep})`);
        }
      }
    });
  }
}

walk(rootDir);

if (sitePreviewScanned === 0) {
  violations.push('site-preview/: expected isolated launch preview files to be present and audited');
}

if (violations.length > 0) {
  for (const v of violations) console.error(`  [VIOLATION] ${v}`);
  process.exit(1);
}
console.log(`  Audited ${totalScanned} files (including ${sitePreviewScanned} in site-preview/)`);
NODE_AUDIT
then
  pass "Zero D74 personal strings, private paths/IPs, secrets, weights, or restricted citations found (incl. site-preview/)"
else
  fail "Privacy/secrets/IP boundary audit reported violations (see above)"
fi

# ---------------------------------------------------------------------------
# 4. JavaScript / ESM syntax check (`node --check`)
# ---------------------------------------------------------------------------
section "4. Syntax verification (node --check)"

JS_FILES=()
while IFS= read -r -d '' file; do
  JS_FILES+=("${file}")
done < <(find "${ROOT_DIR}" \
  \( -name .git -o -name node_modules -o -name state -o -name shots \) -prune -o \
  -type f \( -name '*.mjs' -o -name '*.js' \) -print0 | sort -z)

if [ "${#JS_FILES[@]}" -eq 0 ]; then
  fail "No .mjs or .js files found to syntax-check"
else
  JS_ERRS=0
  for jsf in "${JS_FILES[@]}"; do
    REL="${jsf#${ROOT_DIR}/}"
    if node --check "${jsf}" 2>&1; then
      pass "node --check ${REL}"
    else
      fail "node --check failed on ${REL}"
      JS_ERRS=$((JS_ERRS + 1))
    fi
  done
  if [ "${JS_ERRS}" -eq 0 ]; then
    pass "All ${#JS_FILES[@]} JS/MJS files passed node --check"
  fi
fi

section "4b. Knowledge reaches remote turns (knowledgeAttachSelfCheck)"
if node "${ROOT_DIR}/scripts/knowledge-attach-gate.mjs"; then
  pass "knowledgeAttachSelfCheck(): bundled Knowledge attaches through the reverse-MCP mux"
else
  fail "knowledgeAttachSelfCheck() failed: this build cannot carry Knowledge to turns on Connect computers"
fi

# ---------------------------------------------------------------------------
# 5. Package dry-run check (`npm pack --dry-run`)
# ---------------------------------------------------------------------------
section "5. Package verification (npm pack --dry-run)"

TMP_NPM_CACHE="$(mktemp -d)"
trap 'rm -rf "${TMP_NPM_CACHE}"' EXIT

if [ -f "${ROOT_DIR}/package.json" ]; then
  if [ -z "${NPM_BIN}" ]; then
    fail "npm unavailable for npm pack --dry-run"
  elif PACK_JSON="$("${NPM_BIN}" pack --dry-run --json --cache "${TMP_NPM_CACHE}" 2>/dev/null)"; then
    if node --input-type=commonjs - "${PACK_JSON}" "${ROOT_DIR}" <<'NODE_PACK'
const fs = require('node:fs');
const path = require('node:path');
const data = JSON.parse(process.argv[2]);
const rootDir = process.argv[3];
const pkg = Array.isArray(data) ? data[0] : data;
if (!pkg || !Array.isArray(pkg.files) || pkg.files.length === 0) {
  console.error('npm pack --dry-run returned empty file list');
  process.exit(1);
}
const paths = pkg.files.map((f) => f.path);
const errs = [];
for (const mustHave of ['package.json', 'README.md', 'LICENSE', 'bin/teharness.mjs',
  'server/lib/bundled-connectors.mjs', 'server/vendor/connectors/manifest.json',
  'server/vendor/connectors/toolsengine-0.2.0-alpha.5.tar.gz',
  'server/vendor/connectors/tevault/package.json', 'server/vendor/connectors/tevault/bin/tevault.js']) {
  if (!paths.includes(mustHave)) {
    errs.push(`packed tarball missing required file: ${mustHave}`);
  }
}
const forbiddenPackRe = [
  /^dist\//,
  /^site-preview\//,
  /^state\//,
  /^shots\//,
  /(^|\/)\.env(\.|$)/,
  /\.log$/i,
  /\.png$/i,
  /telogins-local\.json$/i,
  /\.(?:safetensors|gguf|pt|pth|ckpt|onnx|pem|key|p12|pfx|sqlite|db)$/i,
];
for (const entry of pkg.files) {
  const p = entry.path;
  for (const re of forbiddenPackRe) {
    if (re.test(p)) {
      errs.push(`packed tarball contains forbidden file: ${p}`);
    }
  }
  const full = path.join(rootDir, p);
  if (fs.existsSync(full)) {
    const mode = fs.statSync(full).mode & 0o777;
    if ((mode & 0o444) !== 0o444) {
      errs.push(`packed file is not world-readable (mode ${mode.toString(8).padStart(4, '0')}): ${p}`);
    } else if ((mode & 0o200) === 0) {
      errs.push(`packed file is owner-read-only (mode ${mode.toString(8).padStart(4, '0')}): ${p}`);
    }
  }
  if (typeof entry.mode === 'number' && ((entry.mode & 0o444) !== 0o444)) {
    errs.push(`packed tarball entry is not world-readable (tar mode ${(entry.mode & 0o777).toString(8).padStart(4, '0')}): ${p}`);
  }
}
// Budget: 10 MiB for TEHarness itself plus the two bundled runtimes it ships with
// (the sha-audited ToolsEngine archive and the vendored Fleet runtime, docs excluded).
const MAX_UNPACKED_BYTES = 24 * 1024 * 1024;
if (typeof pkg.unpackedSize === 'number' && pkg.unpackedSize > MAX_UNPACKED_BYTES) {
  errs.push(`unpacked package size too large: ${pkg.unpackedSize} bytes (budget ${MAX_UNPACKED_BYTES})`);
}
if (errs.length) {
  for (const e of errs) console.error(`  [PACK] ${e}`);
  process.exit(1);
}
console.log(`  Packed ${paths.length} files (${pkg.unpackedSize ?? '?'} B unpacked, ${pkg.size ?? '?'} B tarball, all world-readable)`);
NODE_PACK
    then
      pass "npm pack --dry-run succeeded cleanly with zero forbidden artifacts and world-readable modes"
    else
      fail "npm pack --dry-run content audit failed (see above)"
    fi
  else
    fail "npm pack --dry-run exited non-zero"
    "${NPM_BIN}" pack --dry-run --cache "${TMP_NPM_CACHE}" || true
  fi
else
  fail "Skipping npm pack --dry-run: package.json missing"
fi

# ---------------------------------------------------------------------------
# 5b. Website screenshot manifest check (fast check-only when present)
# ---------------------------------------------------------------------------
section "5b. Website screenshot manifest check"
SHOTS_MANIFEST="${ROOT_DIR}/site-preview/assets/shots/shots-manifest.json"
if [ -f "${SHOTS_MANIFEST}" ]; then
  if [ -f "${ROOT_DIR}/scripts/refresh-site-shots.mjs" ]; then
    if CHECK_OUT="$(node "${ROOT_DIR}/scripts/refresh-site-shots.mjs" --check-only --out "${ROOT_DIR}/site-preview/assets/shots" 2>&1)"; then
      pass "site-preview/assets/shots/ manifest & PNG checksums match package.json version (${CHECK_OUT})"
    else
      echo "  ${CHECK_OUT}" >&2
      fail "site-preview/assets/shots/ manifest is stale or corrupt. Fix: npm run site:shots"
    fi
  else
    fail "scripts/refresh-site-shots.mjs is missing (cannot verify ${SHOTS_MANIFEST})"
  fi
else
  pass "No site-preview/assets/shots/shots-manifest.json present (run --refresh-shots or npm run site:shots to populate)"
fi

# ---------------------------------------------------------------------------
# 5c. Clean-customer-machine boot & standalone state-dir gate (env -i)
# ---------------------------------------------------------------------------
section "5c. Clean-customer-machine boot & standalone state-dir gate"
NODE_DIR_BIN="$(dirname "$(command -v node)")"
CLEAN_BOOT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/teharness-preflight-clean-XXXXXXXX")"
CLEAN_BOOT_OK=0
if env -i \
  PATH="${NODE_DIR_BIN}:/usr/bin:/bin" \
  HOME="${CLEAN_BOOT_DIR}/home" \
  TEHARNESS_STATE_DIR="${CLEAN_BOOT_DIR}/state" \
  TEHARNESS_NO_LIVE_BRIDGE=1 \
  TEHARNESS_DISABLE_REMOTE_PROBES=1 \
  node --input-type=module - "${ROOT_DIR}" "${CLEAN_BOOT_DIR}" <<'CLEAN_GATE'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const [rootDir, workDir] = process.argv.slice(2);
fs.mkdirSync(path.join(workDir, 'home'), { recursive: true });
fs.mkdirSync(path.join(workDir, 'state'), { recursive: true });

// 5c-a. Standalone bundle layout (<bundle>/app with sibling runtime/) must resolve to userStateDirectory().
const savedStateDir = process.env.TEHARNESS_STATE_DIR;
delete process.env.TEHARNESS_STATE_DIR;
const stateMod = await import(pathToFileURL(path.join(rootDir, 'server', 'lib', 'state-migration.mjs')).href);
const fakeBundle = path.join(workDir, 'TEHarness-0.1.0-macos-arm64');
fs.mkdirSync(path.join(fakeBundle, 'app'), { recursive: true });
fs.mkdirSync(path.join(fakeBundle, 'runtime'), { recursive: true });
const resolvedStandalone = stateMod.installedStateDirectory(path.join(fakeBundle, 'app'));
const expectedUser = stateMod.userStateDirectory();
assert.equal(resolvedStandalone, expectedUser, `standalone app state dir ${resolvedStandalone} must equal userStateDirectory() ${expectedUser}`);
if (savedStateDir !== undefined) process.env.TEHARNESS_STATE_DIR = savedStateDir;

// 5c-b. Clean-env `teharness doctor --json` must not probe local GPU or leak internal defaults.
const cli = path.join(rootDir, 'bin', 'teharness.mjs');
const docRaw = execFileSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', timeout: 20_000 });
const docJson = JSON.parse(docRaw);
assert.notEqual(docJson?.api?.localLlmReachable, true, 'clean doctor must not report localLlm reachable');
assert.notEqual(docJson?.localLlm?.reachable, true, 'clean doctor must not report localLlm reachable');
assert.equal(/180[8]8|45[2]81|45[1]80|teharness-[l]ive|surface-key-[r]elay/i.test(docRaw), false, 'clean doctor JSON leaked internal endpoint/marker');

// 5c-c. Ephemeral `teharness serve --live --port 0` clean-customer state verification.
const srv = spawn(process.execPath, [cli, 'serve', '--live', '--host', '127.0.0.1', '--port', '0'], {
  env: { ...process.env, TEHARNESS_FLEET_HUB_LIFECYCLE: 'child' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
srv.stdout.on('data', (d) => { out += d.toString('utf8'); });
srv.stderr.on('data', (d) => { out += d.toString('utf8'); });
try {
  let baseUrl = null;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (srv.exitCode !== null) throw new Error(`clean serve exited early (${srv.exitCode}): ${out}`);
    const m = out.match(/https?:\/\/127\.0\.0\.1:\d+/);
    if (m) { baseUrl = m[0]; break; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(baseUrl, `clean serve did not print listen URL: ${out}`);
  const health = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(health.ok, true, 'clean /health ok must be true');
  const unauthRes = await fetch(`${baseUrl}/api/state`);
  assert.equal(unauthRes.status, 401, `clean /api/state without operator token must return 401, got ${unauthRes.status}`);
  const opTokenFile = path.join(workDir, 'state', 'operator-token');
  const opStat = fs.statSync(opTokenFile);
  if (process.platform !== 'win32') assert.equal(opStat.mode & 0o077, 0, 'clean operator-token must be 0600');
  const opToken = fs.readFileSync(opTokenFile, 'utf8').trim();
  const stRes = await fetch(`${baseUrl}/api/state`, { headers: { authorization: `Bearer ${opToken}` } });
  assert.equal(stRes.status, 200, `clean /api/state with operator token must return 200, got ${stRes.status}`);
  const stRaw = await stRes.text();
  const st = JSON.parse(stRaw);
  assert.equal(st.telemetry?.localLlmReachable, false, 'clean boot must have localLlmReachable === false');
  assert.notEqual(st.apiStatus, 'local-gpu', 'clean boot must never report apiStatus === local-gpu');
  assert.equal(st.teciApiEnabled, false, 'clean boot must default teciApiEnabled === false');
  assert.equal(st.runtimeOverlay ?? null, null, 'clean boot must have inert runtimeOverlay == null');
  assert.deepEqual((st.workspaces || []).map((w) => w.id), ['ws-personal'], 'clean boot must create only generic ws-personal');
  assert.equal(/180[8]8|45[2]81|45[1]80|teharness-[l]ive|surface-key-[r]elay/i.test(stRaw), false, 'clean /api/state leaked internal endpoint/marker');
} finally {
  if (srv.exitCode === null) srv.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(() => { if (srv.exitCode === null) srv.kill('SIGKILL'); resolve(); }, 6000);
    srv.once('exit', () => { clearTimeout(t); resolve(); });
  });
}
console.log('  Clean-customer-machine doctor, serve (/health + /api/state), and standalone state-dir gate verified');
CLEAN_GATE
then
  CLEAN_BOOT_OK=1
fi
rm -rf "${CLEAN_BOOT_DIR}"
if [ "${CLEAN_BOOT_OK}" -eq 1 ]; then
  pass "Clean-customer-machine boot & standalone upgrade state-dir isolation passed (env -i)"
else
  fail "Clean-customer-machine boot & standalone state-dir gate failed (see above)"
fi

# ---------------------------------------------------------------------------
# 6. Product names (TEHarness / TECI)
# ---------------------------------------------------------------------------
section "6. Product names (TEHarness / TECI)"
if [ -f "${ROOT_DIR}/scripts/rebrand.mjs" ]; then
  if node "${ROOT_DIR}/scripts/rebrand.mjs" --check --quiet >/dev/null 2>&1; then
    pass "Product names are current everywhere (TEHarness, TECI)"
  else
    node "${ROOT_DIR}/scripts/rebrand.mjs" --check 2>&1 | grep -E '^(pending|retired name left|manual)' | head -20 >&2 || true
    fail "Retired or D330-banned product names found. Fix: scrub forbidden phrases or run node scripts/rebrand.mjs --apply, then --check"
  fi
else
  fail "scripts/rebrand.mjs is missing (product-name check could not run)"
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo ""
if [ "${FAILURES}" -gt 0 ]; then
  echo "PREFLIGHT FAILED: ${FAILURES} check(s) failed." >&2
  exit 1
fi

echo "PREFLIGHT PASSED: Repository is clean and ship-ready."
exit 0
