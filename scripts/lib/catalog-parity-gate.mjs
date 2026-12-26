// catalog-parity-gate.mjs — No model of a vendor is written into the code (teharness:D341).
//
// The hub asks the vendors' own programs which models there are (server/lib/model-lists.mjs), and everything else
// reads that one list. A name in the code would go out of date with the vendor's next release and would favour the
// vendor whose names somebody happened to update. Families without a version ("claude-sonnet", "gpt-sol") may be
// named where a rule needs them; versions may not.
//
// The only written list is server/lib/model-seed.v1.json: what the programs answered when the release was made. It
// comes from scripts/refresh-model-seed.mjs, and its checksum shows when somebody has changed it by hand.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MODEL_SEED_FILE = 'server/lib/model-seed.v1.json';
const NAMING_RULES = 'web/model-names.js';
const FOLDERS = ['server', 'tui', 'web', 'bin', 'desktop', 'scripts'];
const SOURCES = /\.(?:mjs|cjs|js|ts|html|css|json|py|sh)$/;
const LEFT_OUT = new Set([
  MODEL_SEED_FILE,
  'server/vendor',                           // released parts of other projects
  'scripts/hero-lock.state.json',            // the picture that the Hero lock compares; it names models of its day
]);
// A vendor's family together with a version, as an ID (words joined by "-") or as a name (words with spaces).
const MODEL_NAME = /(?<![A-Za-z0-9])(?:claude-(?:[a-z]+-)*\d|(?:gpt|gemini|grok)-(?:[a-z]+-)*\d|(?:GPT-|(?:Claude|Gemini|Gem|Grok|Opus|Sonnet|Haiku|Fable) )\d)[\w.-]*(?: [A-Z][a-z]+)?/g;

export const seedChecksum = (seed) => crypto.createHash('sha256').update(JSON.stringify([seed.known || {}, seed.vendors])).digest('hex');

function* sourceFiles(root, rel) {
  if (LEFT_OUT.has(rel)) return;
  let entries;
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const name = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '__pycache__') yield* sourceFiles(root, name);
    } else if (entry.isFile() && SOURCES.test(entry.name) && !LEFT_OUT.has(name)) yield name;
  }
}

export function checkCatalogParity(repoDir) {
  const root = path.resolve(repoDir);
  const violations = [];
  let scannedFiles = 0;
  const seedPath = path.join(root, MODEL_SEED_FILE);
  let seed = null;
  if (fs.existsSync(seedPath)) {
    scannedFiles += 1;
    try { seed = JSON.parse(fs.readFileSync(seedPath, 'utf8')); } catch { /* reported here */ }
    if (!seed?.vendors || seed.sha256 !== seedChecksum(seed)) {
      violations.push(`${MODEL_SEED_FILE}:1: [model-seed-edited] changed by hand; run scripts/refresh-model-seed.mjs instead`);
    }
  }
  // Some vendors have models without a version in their ID. Only the naming rules may name such a family.
  const unversioned = Object.values(seed?.vendors || {}).flat().map((row) => row?.id).filter((id) => id && !/\d/.test(id));
  for (const folder of FOLDERS) {
    for (const rel of sourceFiles(root, folder)) {
      scannedFiles += 1;
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      const report = (name, at) => violations.push(`${rel}:${src.slice(0, at).split('\n').length}: [model-name-in-code] "${name}" is written here; `
        + "read the hub's list (server/lib/model-lists.mjs), or name the family without its version");
      for (const found of src.matchAll(MODEL_NAME)) report(found[0], found.index);
      if (rel === NAMING_RULES) continue;
      for (const id of unversioned) {
        for (const quote of ["'", '"', '`']) {
          const at = src.indexOf(`${quote}${id}${quote}`);
          if (at >= 0) report(id, at);
        }
      }
    }
  }
  return { name: 'catalog-parity', ok: violations.length === 0, scannedFiles, violations };
}
