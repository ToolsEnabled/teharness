// gui-compositor-gate.mjs — Generic deterministic WebKitGTK / GUI compositor performance gate.
// Prevents regressions that pin WebKitGTK WebKitWebProcess/SkiaGPUWorker CPU or stall composer typing:
// 1. Animated CSS @property custom properties inside @keyframes
// 2. Infinite CSS @keyframes animating non-composited paint/layout properties (box-shadow, background-position, etc.)
// 3. mask-image / -webkit-mask-image on scrollable viewport containers
// 4. :has(:hover) / :has(> :hover) container-wide hover invalidation selectors
// 5. document.body / document.documentElement MutationObserver with subtree: true
// 6. pointermove / mousemove handlers calling synchronous layout reads (getBoundingClientRect / offset*)

import fs from 'node:fs';
import path from 'node:path';

const COMPOSITED_KEYFRAME_PROPS = new Set([
  'transform',
  'opacity',
  'translate',
  'scale',
  'rotate',
  'stroke-dashoffset',
]);

const SCROLL_CONTAINER_CLASSES = [
  'chat-stream',
  'leads-list',
  'palette-list',
  'side-win-messages',
  'pane-scroll',
  'board-list',
  'modal-body',
];

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

function stripJsComments(js) {
  return js
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function extractBraceBlock(text, openBraceIdx) {
  let depth = 0;
  for (let i = openBraceIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { body: text.slice(openBraceIdx + 1, i), end: i };
    }
  }
  return { body: text.slice(openBraceIdx + 1), end: text.length - 1 };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scanCssCompositorViolations(relPath, rawCss) {
  const violations = [];
  const css = stripCssComments(String(rawCss || '')).replace(/([^;{}\s])\s*\}/g, '$1;}');   // a built file leaves out the last semicolon

  // 1. Collect @property declarations
  const registeredProps = new Set();
  const propRe = /@property\s+(--[a-zA-Z0-9_-]+)/g;
  let m;
  while ((m = propRe.exec(css))) {
    registeredProps.add(m[1]);
  }

  // 2. Parse @keyframes blocks and record animated CSS properties
  const keyframeProps = new Map();
  const kfRe = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g;
  while ((m = kfRe.exec(css))) {
    const name = m[1];
    const openIdx = css.indexOf('{', m.index);
    const { body } = extractBraceBlock(css, openIdx);
    const props = new Set();
    const declRe = /([a-zA-Z_-][a-zA-Z0-9_-]*)\s*:/g;
    let dm;
    while ((dm = declRe.exec(body))) {
      const prop = dm[1].toLowerCase();
      if (prop === 'from' || prop === 'to') continue;
      props.add(prop);
    }
    keyframeProps.set(name, { props, line: lineOf(css, m.index) });

    // Check if any @property custom property is animated in @keyframes
    for (const prop of props) {
      if (registeredProps.has(prop)) {
        violations.push(`${relPath}:${lineOf(css, m.index)} @keyframes ${name} animates @property ${prop} (forces main-thread repaints on WebKitGTK)`);
      }
    }
  }

  // 3. Check infinite animations against composited-only keyframe properties
  const animRe = /animation(?:-name)?\s*:([^;{}]+);/gi;
  while ((m = animRe.exec(css))) {
    const val = m[1];
    if (!/\binfinite\b/i.test(val)) continue;
    const ln = lineOf(css, m.index);
    for (const [kfName, info] of keyframeProps.entries()) {
      const nameRe = new RegExp('(^|[\\s,])' + escapeRegExp(kfName) + '(?=[\\s,;]|$)');
      if (!nameRe.test(val)) continue;
      const nonComposited = [...info.props].filter((p) => !COMPOSITED_KEYFRAME_PROPS.has(p));
      if (nonComposited.length) {
        violations.push(`${relPath}:${ln} infinite animation '${kfName}' animates non-composited propert${nonComposited.length === 1 ? 'y' : 'ies'}: ${nonComposited.join(', ')}`);
      }
    }
  }

  // 4. Check mask-image on scrollable viewport containers
  const maskRe = /(?:-webkit-)?mask-image\s*:/gi;
  while ((m = maskRe.exec(css))) {
    const blockStart = css.lastIndexOf('{', m.index);
    if (blockStart < 0) continue;
    const prevEnd = Math.max(css.lastIndexOf('}', blockStart), css.lastIndexOf(';', blockStart));
    const selector = css.slice(prevEnd + 1, blockStart).trim();
    for (const cls of SCROLL_CONTAINER_CLASSES) {
      if (new RegExp('\\.' + escapeRegExp(cls) + '(?![a-zA-Z0-9_-])').test(selector)) {
        violations.push(`${relPath}:${lineOf(css, m.index)} mask-image on scroll container '.${cls}' forces offscreen alpha-mask compositing`);
        break;
      }
    }
  }

  // 5. Check :has(:hover) / :has(> :hover) invalidation traps
  const hasHoverRe = /:has\([^)]*:hover[^)]*\)/gi;
  while ((m = hasHoverRe.exec(css))) {
    violations.push(`${relPath}:${lineOf(css, m.index)} selector uses ${m[0]} (triggers container-wide hover invalidation)`);
  }

  return violations;
}

export function scanJsCompositorViolations(relPath, rawJs) {
  const violations = [];
  const js = stripJsComments(String(rawJs || ''));

  // 1. MutationObserver attached to document.body / document.documentElement with subtree: true
  const moRe = /\.observe\s*\(\s*document\.(body|documentElement)\s*,\s*\{([^}]*)\}/g;
  let m;
  while ((m = moRe.exec(js))) {
    if (/subtree\s*:\s*true/.test(m[2])) {
      violations.push(`${relPath}:${lineOf(js, m.index)} MutationObserver on document.${m[1]} with subtree: true causes global DOM mutation churn`);
    }
  }

  // 2. pointermove / mousemove listener calling synchronous layout reads
  const pmRe = /addEventListener\s*\(\s*['"](?:pointermove|mousemove)['"]\s*,/g;
  while ((m = pmRe.exec(js))) {
    const bodyStart = js.indexOf('{', m.index);
    if (bodyStart < 0 || bodyStart - m.index > 160) continue;
    const { body } = extractBraceBlock(js, bodyStart);
    const hit = body.match(/\b(getBoundingClientRect|offsetWidth|offsetHeight|scrollHeight|clientHeight)\b/);
    if (hit) {
      violations.push(`${relPath}:${lineOf(js, m.index)} pointermove/mousemove listener calls synchronous layout read '${hit[1]}'`);
    }
  }

  return violations;
}

export function checkGuiCompositorPerf(repoDir) {
  const webDir = path.join(repoDir, 'web');
  if (!fs.existsSync(webDir)) {
    return { ok: true, scannedFiles: 0, violations: [] };
  }
  const violations = [];
  let scannedFiles = 0;
  const folders = ['', 'app', 'app/assets'].filter((folder) => fs.existsSync(path.join(webDir, folder)));
  for (const [folder, entry] of folders.flatMap((name) => fs.readdirSync(path.join(webDir, name), { withFileTypes: true }).map((one) => [name, one]))) {
    if (!entry.isFile()) continue;
    const rel = path.posix.join('web', folder, entry.name);
    const full = path.join(webDir, folder, entry.name);
    if (entry.name.endsWith('.css')) {
      scannedFiles += 1;
      violations.push(...scanCssCompositorViolations(rel, fs.readFileSync(full, 'utf8')));
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      scannedFiles += 1;
      violations.push(...scanJsCompositorViolations(rel, fs.readFileSync(full, 'utf8')));
    }
  }
  return { ok: violations.length === 0, scannedFiles, violations };
}
