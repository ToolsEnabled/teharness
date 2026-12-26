// esm-symlink-entrypoint-gate.mjs — Generic deterministic gate ensuring every ESM CLI
// main-module guard resolves symlinks via fs.realpathSync before comparing the script argument
// with the module's own file URL.
import fs from 'node:fs';
import path from 'node:path';

const SCAN_ROOTS = ['bin', 'server', 'tui', 'scripts'];
// Built from parts so this gate's own source never looks like an entrypoint check.
const ARGV1_TOKEN = ['process', 'argv[1]'].join('.');
const META_URL_TOKEN = ['import', 'meta', 'url'].join('.');

function lineOf(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function helperResolvesSymlinks(src, name) {
  const def = new RegExp(`function\\s+${name.replace(/\$/g, '\\$')}\\s*\\(`).exec(src);
  if (!def) return false;
  const open = src.indexOf('{', def.index);
  if (open < 0) return false;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return /\brealpathSync\b/.test(src.slice(open, i));
    }
  }
  return false;
}

export function checkEsmSymlinkEntrypoints(repoDir) {
  const absRoot = path.resolve(repoDir);
  const violations = [];
  let scannedFiles = 0;

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!ent.name.endsWith('.mjs')) continue;
      const rel = path.relative(absRoot, full).split(path.sep).join('/');
      if (rel === 'scripts/lib/esm-symlink-entrypoint-gate.mjs') continue;
      scannedFiles += 1;
      const src = fs.readFileSync(full, 'utf8');
      // Only files that read the script argument and their own module URL can hold an entrypoint check.
      const hasArgv1 = src.includes(ARGV1_TOKEN);
      const hasMetaUrl = src.includes(META_URL_TOKEN);
      if (!hasArgv1 || !hasMetaUrl) continue;

      // Locate each occurrence of process.argv[1] used in an entrypoint comparison
      const re = new RegExp(ARGV1_TOKEN.replace(/[.[\]]/g, (c) => `\\${c}`), 'g');
      let m;
      while ((m = re.exec(src)) !== null) {
        const winStart = Math.max(0, m.index - 220);
        const winEnd = Math.min(src.length, m.index + 320);
        const snippet = src.slice(winStart, winEnd);
        const comparesMeta = snippet.includes(META_URL_TOKEN) || /pathToFileURL\s*\(/.test(snippet);
        if (!comparesMeta) continue;
        // Check a generous surrounding guard block for realpathSync (allowing catch fallback path.resolve)
        const blockStart = Math.max(0, m.index - 450);
        const blockEnd = Math.min(src.length, m.index + 450);
        const block = src.slice(blockStart, blockEnd);
        // A guard may delegate to a helper in the same file, e.g. isCliEntrypoint(argv1, url).
        const helper = /([A-Za-z_$][\w$]*)\s*\(\s*$/.exec(src.slice(Math.max(0, m.index - 80), m.index));
        if (helper && helperResolvesSymlinks(src, helper[1])) continue;
        if (!/\brealpathSync\b/.test(block)) {
          violations.push(`${rel}:${lineOf(src, m.index)}: [esm-symlink-guard] main-module check compares the script argument with its module URL without fs.realpathSync()`);
        }
      }
    }
  }

  for (const root of SCAN_ROOTS) walk(path.join(absRoot, root));
  return {
    name: 'esm-symlink-entrypoint',
    ok: violations.length === 0,
    scannedFiles,
    violations,
  };
}
