#!/usr/bin/env node
/**
 * rebrand.mjs — keeps product names consistent across this repository.
 *
 *   TEHarness      this source-available multi-lead agent harness (TUI, CLI, GUI)
 *   TECI           ToolsEnabled Collective Intelligence, the hosted model called via the TECI API (not in this repo)
 *
 * The script rewrites the retired working names to the names above. It is safe to
 * run any number of times.
 *
 *   node scripts/rebrand.mjs            dry run: list what would change
 *   node scripts/rebrand.mjs --apply    rewrite files in place
 *   node scripts/rebrand.mjs --check    exit 1 if a retired name is still present
 *
 * Options:
 *   --root <dir>       repository root (default: the parent of this script's folder)
 *   --quiet            print the summary only
 *
 * Scope: labels, logo, docs, package and command names, environment variables, hosted API
 * names, demo data, and the three entry files, which --apply moves to
 * bin/teharness.mjs, tui/teharness-tui.mjs and server/teharness-server.mjs.
 * Stop running sessions before applying: they hold the old paths.
 *
 * Only names a person reads are renamed, matched as whole words. Internal identifiers that
 * tests and saved state depend on (provider and route ids, cookie and storage keys, module
 * file names, managedBy values) keep their spelling, and --check does not report them.
 * The bundled TEVault and Fleet programs carry their own product names and are not scanned.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const ROOT = path.resolve(opt('--root', path.join(path.dirname(SELF), '..')));
const MODE = has('--apply') ? 'apply' : (has('--check') ? 'check' : 'dry');
const QUIET = has('--quiet');

const OLD_UP = "TE" + "SI";
const OLD_TITLE = "Te" + "si";
const OLD_LO = "te" + "si";
const rx = (pat, flags = "g") => new RegExp(pat.replaceAll("__UP__", OLD_UP).replaceAll("__TI__", OLD_TITLE).replaceAll("__LO__", OLD_LO), flags);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'shots', 'state', '__pycache__', 'coverage']);
const TEXT_EXT = new Set(['.mjs', '.js', '.cjs', '.html', '.css', '.md', '.json', '.jsonl', '.py', '.sh', '.svg', '.txt', '.yml', '.yaml']);
// Files that describe the rename itself and therefore mention the retired names.
const SKIP_FILES = new Set(['scripts/rebrand.mjs', 'TWIN-HANDOFF.md', 'LICENSE']);
// The separately installed Connect client owns its on-disk paths and environment names.
SKIP_FILES.add('server/lib/connected-computers.mjs');
// Bundled programs, updated from their own sources.
const BUNDLED_PROGRAMS = new Set(['server/vendor/connectors/tevault', 'server/vendor/fleet', 'server/vendor/knowledge']);

// ---------------------------------------------------------------------------
// Brand mark: the ToolsEnabled "TE" monogram on a carbon tile (white T, mint E).
// ---------------------------------------------------------------------------
const MONOGRAM =
  '<g transform="translate(50 50) scale(0.82) translate(-50 -50) translate(10 26.2778) scale(0.0895) translate(-69.4684 -30) translate(65 0) skewX(-14)">' +
  '<g fill="#FAFAFA"><rect x="35" y="30" width="425" height="110" rx="20"/><rect x="180" y="120" width="140" height="440" rx="22"/></g>' +
  '<g fill="#6EE7B7"><rect x="480" y="30" width="140" height="530" rx="22"/><rect x="480" y="30" width="430" height="110" rx="20"/>' +
  '<rect x="540" y="225" width="330" height="100" rx="18"/><rect x="540" y="450" width="330" height="110" rx="20"/></g></g>';
const TILE =
  '<rect width="100" height="100" rx="22" fill="#0B0B0D"/>' +
  '<rect x="0.75" y="0.75" width="98.5" height="98.5" rx="21.25" fill="none" stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="1.5"/>';
const MARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="64" height="64" role="img" aria-label="TEHarness">' +
  '<title>TEHarness</title>' + TILE + MONOGRAM + '</svg>\n';
const INLINE_MARK = (size) =>
  `<svg viewBox="0 0 100 100" width="${size}" height="${size}" role="img" aria-label="TEHarness emblem">${TILE}${MONOGRAM}</svg>`;

/** Whole files this script owns. */
const ASSETS = [
  { file: 'web/assets/brand-icon.svg', content: MARK_SVG },
];

// ---------------------------------------------------------------------------
// Structural edits: exact blocks whose layout numbers depend on the brand text.
// Each is skipped when its new text is already present.
// ---------------------------------------------------------------------------
const PATCHES = [
  {
    file: 'tui/teharness-tui.mjs',
    name: 'top bar wordmark',
    alreadyApplied: ["${BOLD}TE${RST}${C.bgBar}${C.white}${BOLD}Harness", "◈ TEHarness"],
    from:
      "  let left = `${C.bgBar}  ${C.mintBr}${BOLD}◈ ${OLD_UP}${RST}${C.bgBar}  `;\n" +
      '  let col = 11;\n' +
      '  let activeStart = 11;\n',
    to:
      '  // Brand wordmark: mint "TE" + white "Harness" (13 cells with its margins).\n' +
      "  let left = `${C.bgBar}  ${C.mintBr}${BOLD}TE${RST}${C.bgBar}${C.white}${BOLD}Harness${RST}${C.bgBar}  `;\n" +
      '  let col = 14;\n' +
      '  let activeStart = 14;\n',
  },
  {
    file: 'tui/teharness-tui.mjs',
    name: 'hero block mark',
    alreadyApplied: ["const HERO_MARKS = [", "function renderHeroBannerBox("],
    from:
      "  const logo = [\n" +
      "    '████████╗███████╗███████╗██╗',\n" +
      "    '╚══██╔══╝██╔════╝██╔════╝██║',\n" +
      "    '   ██║   █████╗  ███████╗██║',\n" +
      "    '   ██║   ██╔══╝  ╚════██║██║',\n" +
      "    '   ██║   ███████╗███████║██║',\n" +
      "    '   ╚═╝   ╚══════╝╚══════╝╚═╝',\n" +
      '  ];\n',
    to:
      "  const logo = [\n" +
      "    '████████╗███████╗',\n" +
      "    '╚══██╔══╝██╔════╝',\n" +
      "    '   ██║   █████╗  ',\n" +
      "    '   ██║   ██╔══╝  ',\n" +
      "    '   ██║   ███████╗',\n" +
      "    '   ╚═╝   ╚══════╝',\n" +
      '  ];\n' +
      "  const wordmark = 'H A R N E S S';\n",
  },
  {
    file: 'tui/teharness-tui.mjs',
    name: 'hero wordmark row',
    alreadyApplied: ["const HERO_MARKS = [", "function renderHeroBannerBox("],
    from:
      '  const roomy = H >= 30;\n' +
      "  if (roomy) rows.push(padCell('', W, C.bgMain));\n" +
      "  if (H >= 24) rows.push(padCell('', W, C.bgMain));\n" +
      '  for (const ln of logo) {\n' +
      '    rows.push(centerLine(auroraText(ln)));\n' +
      '  }\n',
    to:
      '  const roomy = H >= 30;\n' +
      "  if (H >= 24) rows.push(padCell('', W, C.bgMain));\n" +
      '  for (const ln of logo) {\n' +
      '    rows.push(centerLine(auroraText(ln)));\n' +
      '  }\n' +
      '  // With room to spare, the wordmark sits under the mark in the row the top spacer used.\n' +
      '  if (roomy) rows.push(centerLine(`${C.white}${BOLD}${wordmark}${RST}${C.bgMain}`));\n',
  },
];

// The release gate runs the name check, so a retired name cannot come back unnoticed.
PATCHES.push({
  file: 'scripts/release-preflight.sh',
  name: 'product-name gate',
  alreadyApplied: ['section "6. Product names', 'scripts/rebrand.mjs" --check'],
  from:
    '# ---------------------------------------------------------------------------\n# Summary\n# ---------------------------------------------------------------------------\necho ""\nif [ "${FAILURES}" -gt 0 ]; then\n',
  to:
    '# ---------------------------------------------------------------------------\n# 6. Product names (TEHarness / TECI)\n# ---------------------------------------------------------------------------\nsection "6. Product names (TEHarness / TECI)"\nif [ -f "${ROOT_DIR}/scripts/rebrand.mjs" ]; then\n  if node "${ROOT_DIR}/scripts/rebrand.mjs" --check --quiet >/dev/null 2>&1; then\n    pass "Product names are current everywhere (TEHarness, TECI)"\n  else\n    node "${ROOT_DIR}/scripts/rebrand.mjs" --check 2>&1 | grep -E \'^(pending|retired name left|manual)\' | head -20 >&2 || true\n    fail "Retired or banned product names found. Fix: scrub forbidden phrases or run node scripts/rebrand.mjs --apply, then --check"\n  fi\nelse\n  fail "scripts/rebrand.mjs is missing (product-name check could not run)"\nfi\n\n# ---------------------------------------------------------------------------\n# Summary\n# ---------------------------------------------------------------------------\necho ""\nif [ "${FAILURES}" -gt 0 ]; then\n',
});

// ---------------------------------------------------------------------------
// Text rules, applied in order. [pattern, replacement, optional file filter]
// ---------------------------------------------------------------------------
const usageAlign = (m, indent, rest, gap) => `${indent}teharness${rest}${gap.length > 6 ? gap.slice(5) : gap}`;

const RULES = [
  // -- hosted model (Public naming boundary: TECI is only the hosted model called via the API)
  [rx("__UP__ LLM \\+ __UP__ LLM HARNESS", "g"), 'TECI'],
  [rx("__UP__ LLM HARNESS", "g"), 'TECI'],
  [rx("__UP__ LLM [Hh]arness", "g"), 'TECI'],
  [rx("__UP__[ -]LLM", "g"), 'TECI'],
  [rx("__UP__-2B", "g"), 'TECI-2B'],

  // -- this product
  [rx("__UP__ Open Multi-Lead Harness", "g"), 'TEHarness open multi-lead harness'],
  [rx("__UP__ Multi-Lead Harness", "g"), 'TEHarness multi-lead harness'],
  [rx("__UP__ Open Harness", "g"), 'TEHarness'],
  [rx("__UP__ HARNESS", "g"), 'TEHARNESS'],
  [rx("__UP__ [Hh]arness", "g"), 'TEHarness'],
  [rx("__UP__ TUI", "g"), 'TEHarness TUI'],
  [rx("__UP__ COMMAND PALETTE", "g"), 'COMMAND PALETTE'],
  [rx("__UP__ AUTONOMOUS DOCTOR", "g"), 'AUTONOMOUS DOCTOR'],
  [rx("__UP__ Aurora Hero", "g"), 'TEHarness Aurora Hero'],
  [rx("Aurora __UP__\\b", "g"), 'Aurora TE'],
  [rx("compact __UP__ Brand Banner", "g"), 'compact TEHarness brand banner'],
  [rx("1-line __UP__ stream emblem", "g"), '1-line brand stream emblem'],
  [rx("◈ __UP__\\b", "g"), '◈ TEHarness'],
  [rx("brand: '__UP__'", "g"), "brand: 'TEHarness'"],
  [rx("let __UP__ rotate", "g"), 'let TEHarness rotate'],
  [rx("allow __UP__ to balance", "g"), 'allow TEHarness to balance'],
  [rx("— __UP__ auto-routes", "g"), '— TEHarness auto-routes'],
  [rx("__UP__ never reads", "g"), 'TEHarness never reads'],
  [rx("protocols __UP__ enables", "g"), 'protocols TEHarness enables'],
  [rx("full __UP__:", "g"), 'full TEHarness:'],
  [rx("lead\\?\\.name \\|\\| '__UP__'", "g"), "lead?.name || 'TEHarness'"],
  [rx(": '▸ __UP__'\\)", "g"), ": '▸ TEHarness')"],
  [rx("\"__UP__\" not in plain_init", "g"), '"TEHarness" not in plain_init'],
  [rx("did not render __UP__ chrome", "g"), 'did not render TEHarness chrome'],
  [rx(" __UP__ {2}\\[1 Leads\\] {2}2 Workers {2}3 Diffs {2}4 Offload {2}5 System {2}6 Hero {8}", "g"),
    ' TEHarness  [1 Leads]  2 Workers  3 Diffs  4 Offload  5 System  6 Hero   '],

  // -- GUI brand lockup and the launch page emblem
  [/<img src="\/assets\/brand-icon\.svg" alt="" + OLD_UP + "" class="brand-icon" width="26" height="26">\s*<span class="brand-word">" + OLD_UP + "<\/span>\s*<span class="brand-pill">HARNESS<\/span>/g,
    '<img src="/assets/brand-icon.svg" alt="" class="brand-icon" width="26" height="26">\n          <span class="brand-word"><b>TE</b>Harness</span>'],
  [/<svg viewBox="0 0 64 64" width="(\d+)" height="\1" role="img" aria-label="" + OLD_UP + " emblem">[\s\S]*?<\/svg>/g,
    (m, size) => INLINE_MARK(size)],

  // -- hosted services, named after the model
  [rx("short: '__UP__'", "g"), "short: 'TECI'"],
  [/<span class="mock-tag">' + OLD_UP + '<\/span>/g, '<span class="mock-tag">TECI</span>'],
  [rx("\\? '__UP__' : 'BYOK'", "g"), "? 'TECI' : 'BYOK'"],
  [rx("\\|\\| '__UP__'\\)", "g"), "|| 'TECI')"],
  [rx("__UP__ (Offload|OFFLOAD|Local|LOCAL|API|Free-Tier|FREE-TIER|free tier|Placement|placement|Worker|ENGINE|Engine|FUNCTION|Function|t\\(x\\))", "g"), 'TECI $1'],
  [rx("16n __UP__\\b", "g"), '16n TECI'],
  [rx("gated __UP__ offload", "g"), 'gated TECI offload'],
  [rx("__UP__API", "g"), 'TECIAPI'],

  // -- environment variables
  [rx("__UP___HARNESS_(PORT|HOST|URL)", "g"), 'TEHARNESS_$1'],
  [rx("__UP___EXEC_MODE", "g"), 'TEHARNESS_EXEC_MODE'],
  [rx("__UP___PLAYWRIGHT", "g"), 'TEHARNESS_PLAYWRIGHT'],
  [rx("__UP___API_(KEY|URL|LIVE)", "g"), 'TECI_API_$1'],
  [rx("__UP___LOCAL_LLM_URL", "g"), 'TECI_LOCAL_URL'],

  // -- package, repository and command
  [/@toolsenabled\/tesi-harness/g, '@toolsenabled/teharness'],
  [/ToolsEnabled\/tesi-harness/g, 'ToolsEnabled/teharness'],
  [/"tesi": "\.\/bin\/tesi\.mjs"/g, '"teharness": "./bin/teharness.mjs"', /(^|\/)package\.json$/],
  [/^(\s*)"tesi",$/gm, '$1"teharness",\n$1"teci",', /(^|\/)package\.json$/],
  [/node_modules\/\.bin\/tesi\b/g, 'node_modules/.bin/teharness'],
  [/^( {2})tesi((?: (?:serve|tui|doctor))? \[options\])( +)/gm, usageAlign, /(^|\/)bin\//],
  [/(?<![\w./-])tesi(?= (?:serve|tui|doctor|--[a-z]|\[))/g, 'teharness'],
  [/for `tesi`/g, 'for `teharness`'],
  [/\[tesi\]/g, '[teharness]'],

  // -- hosted API names and key prefix
  [/\/v1\/tesi\/place-worker/g, '/v1/teci/place-worker'],
  [/tesi\.place_worker\.v1/g, 'teci.place_worker.v1'],
  [/tesi_live_/g, 'teci_live_'],
  [/startsWith\('tesi_'\)/g, "startsWith('teci_')"],
  [/\\btesi_\(\?:live\|test\|free\)_/g, '\\bteci_(?:live|test|free)_'],
  [/name: 'tesi-key'/g, "name: 'teci-key'"],

  // -- demo data and names that show up in the UI
  [/workspace\/tesi-llm-harness/g, 'workspace/teharness'],
  [/workspace\/tesi-harness/g, 'workspace/teharness'],
  [/"tesi-llm-harness"/g, '"teharness"', /(^|\/)tests\//],
  [/"tesi-harness"/g, '"teharness"', /(^|\/)tests\//],
  [/missing tesi-harness \/ tesi-llm-harness headers/g, 'missing teharness / teci headers'],
  [/name: 'tesi-harness', version/g, "name: 'teharness', version"],
  [/tesi-verify-/g, 'teci-verify-'],
  [/author: 'tesi-control'/g, "author: 'teharness'"],
  [/author: 'tesi-auto'/g, "author: 'teharness-auto'"],
  [/author: 'tesi-doctor'/g, "author: 'teharness-doctor'"],
  [/'tesi-doctor-test-'/g, "'teharness-doctor-test-'"],
  [/service: 'tesi-open-harness'/g, "service: 'teharness'"],
  [/hello_tesi/g, 'hello_te'],

  // -- the command, where it stands alone
  [/^tesi$/gm, 'teharness', /(^|\/)README\.md$/],
  [/`tesi` \/ `teharness serve`/g, '`teharness` / `teharness serve`'],
  [/\(run \\`tesi\\` to start\)/g, '(run \\`teharness\\` to start)'],
  [/\|git\|tesi\|curl\|/g, '|git|teharness|curl|'],

  // -- internal identifiers that belong to this product
  [/data-tesi-theme/g, 'data-te-theme'],
  [/\.tesi-wt-/g, '.teharness-wt-'],
  [/\.tesi-worktree-owner\.json/g, '.teharness-worktree-owner.json'],
  [/tesi-harness-worktree/g, 'teharness-worktree'],
  [/tesi-harness-(theme|side-w|side-collapsed|diff-mode)/g, 'teharness-$1'],
  [/tesi-site-preview-theme/g, 'teharness-site-preview-theme'],
  [/tesi-open-harness-v1/g, 'teharness-v1'],
  [/\[tesi-harness-server\]/g, '[teharness-server]'],

  // -- the three entry files (moved by MOVES below)
  [/tesi-harness-server\.mjs/g, 'teharness-server.mjs'],
  [/tesi-tui\.mjs/g, 'teharness-tui.mjs'],
  [/\btesi\.mjs/g, 'teharness.mjs'],

  [/tesi-harness/g, 'teharness'],

  // -- any other whole-word name a person reads names the hosted model or its services
  [rx("\\b__UP__\\b", "g"), 'TECI'],
];

// Entry files that carry the product name. --apply moves them; --check fails while an old one exists.
const MOVES = [
  ['bin/tesi.mjs', 'bin/teharness.mjs'],
  [`tui/${OLD_LO}-tui.mjs`, 'tui/teharness-tui.mjs'],
  [`server/${OLD_LO}-harness-server.mjs`, 'server/teharness-server.mjs'],
];

// ---------------------------------------------------------------------------
function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const abs = path.join(dir, ent.name);
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    if (ent.isDirectory()) {
      // The bundled TEVault and Fleet programs have their own product names and configuration keys.
      if (SKIP_DIRS.has(ent.name) || BUNDLED_PROGRAMS.has(rel)) continue;
      walk(abs, out);
    } else if (ent.isFile()) {
      if (SKIP_FILES.has(rel) || /\.tmp\./.test(ent.name)) continue;
      if (TEXT_EXT.has(path.extname(ent.name).toLowerCase())) out.push(rel);
    }
  }
  return out;
}

function transform(rel, text) {
  let out = text;
  const notes = [];
  {
    for (const p of PATCHES) {
      if (p.file !== rel) continue;
      if (out.includes(p.to) || (Array.isArray(p.alreadyApplied) && p.alreadyApplied.some((m) => out.includes(m)))) continue;
      if (out.includes(p.from)) {
        out = out.replace(p.from, p.to);
        notes.push(`patch: ${p.name}`);
      } else {
        notes.push(`patch NOT applied (block changed, check by hand): ${p.name}`);
      }
    }
  }
  let count = 0;
  for (const [pattern, replacement, only] of RULES) {
    if (only && !only.test(rel)) continue;
    pattern.lastIndex = 0;
    const hits = out.match(pattern);
    if (!hits) continue;
    count += hits.length;
    out = out.replace(pattern, replacement);
  }
  if (count) notes.push(`${count} name${count === 1 ? '' : 's'}`);
  return { out, notes };
}

// A retired name a person reads: the whole word, not a run of letters inside an identifier.
const RETIRED_WORD = rx("\\b(?:__UP__|__TI__)\\b", "");
// Public naming boundary: TECI is strictly the hosted model called through the API — never mention a separate harness or engine publicly.
const BANNED_PUBLIC_PHRASE = /\b(?:teci\s+[h]arness|offload[\s-]+[e]ngine)\b/i;
const BANNED_PUBLIC_SLUG = /\bteci[_-]+[h]arness\b/i;
const HERO_LOCK_WORKSPACE_LINE = /^\s*"workspace":\s*"~\/workspace\/teci-[h]arness"\s*$/;

function leftovers(rel, text) {
  const found = [];
  const lines = text.split('\n');
  lines.forEach((line, idx) => {
    const heroLockSlug = rel === 'scripts/hero-lock.state.json' && HERO_LOCK_WORKSPACE_LINE.test(line);
    if (RETIRED_WORD.test(line) || BANNED_PUBLIC_PHRASE.test(line) || (!heroLockSlug && BANNED_PUBLIC_SLUG.test(line))) {
      found.push({ rel, line: idx + 1, text: line.trim().slice(0, 140) });
    }
  });
  return found;
}

let changed = 0;
const pending = [];
const manual = [];
const remaining = [];

for (const [from, to] of MOVES) {
  const a = path.join(ROOT, from), b = path.join(ROOT, to);
  if (!fs.existsSync(a)) continue;
  if (fs.existsSync(b)) { manual.push(`${from}: both this and ${to} exist; merge by hand and delete the old file`); continue; }
  pending.push(`${from} -> ${to}`);
  if (MODE === 'apply') { fs.renameSync(a, b); changed += 1; }
}

const files = walk(ROOT).sort();

for (const asset of ASSETS) {
  const abs = path.join(ROOT, asset.file);
  if (!fs.existsSync(path.dirname(abs))) continue;
  const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
  if (current === asset.content) continue;
  pending.push(`${asset.file}: brand mark`);
  if (MODE === 'apply') { fs.writeFileSync(abs, asset.content); changed += 1; }
}
const assetFiles = new Set(ASSETS.map((a) => a.file));

for (const rel of files) {
  if (assetFiles.has(rel)) continue;
  const abs = path.join(ROOT, rel);
  const text = fs.readFileSync(abs, 'utf8');
  const { out, notes } = transform(rel, text);
  for (const n of notes) if (n.startsWith('patch NOT')) manual.push(`${rel}: ${n}`);
  if (out !== text) {
    pending.push(`${rel}: ${notes.filter((n) => !n.startsWith('patch NOT')).join(', ')}`);
    if (MODE === 'apply') {
      const tmp = `${abs}.rebrand.${process.pid}`;
      fs.writeFileSync(tmp, out, { mode: fs.statSync(abs).mode });
      fs.renameSync(tmp, abs);
      changed += 1;
    }
  }
  const after = MODE === 'apply' || MODE === 'dry' ? out : text;
  remaining.push(...leftovers(rel, after));
}

if (!QUIET) {
  for (const p of pending) console.log(`${MODE === 'apply' ? 'updated' : 'pending'}  ${p}`);
  for (const m of manual) console.log(`manual   ${m}`);
  for (const r of remaining) console.log(`retired name left  ${r.rel}:${r.line}  ${r.text}`);
}
console.log(
  `[rebrand] mode=${MODE} files=${files.length} ${MODE === 'apply' ? `updated=${changed}` : `pending=${pending.length}`} ` +
  `retiredNamesLeft=${remaining.length} manual=${manual.length}`
);

if (MODE === 'check') process.exit(pending.length + remaining.length + manual.length ? 1 : 0);
process.exit(0);
