#!/usr/bin/env node
/**
 * fleet-compact-hook.mjs — SessionStart(compact) hook for TEHarness Fleet leads.
 *
 * When a lead session compacts mid-turn, Claude Code fires SessionStart with source "compact".
 * Supports multi-part <=9,000-char chunking (--part N/M) so Claude Code never replaces >10 KB output
 * with a 2 KB preview, while staying 100% backward-compatible when invoked without --part.
 * Never blocks: always exits 0.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMPACT_PART_CHARS = 9000;
export const COMPACT_DEFAULT_PARTS = 6;

export function splitCompactText(text, size = COMPACT_PART_CHARS) {
  const parts = [];
  let rest = String(text || '');
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n- [', size);
    if (cut < size / 2) cut = rest.lastIndexOf('\n\n', size);
    if (cut < size / 2) cut = rest.lastIndexOf('\n', size);
    if (cut < size / 2) cut = size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  parts.push(rest);
  return parts;
}

export function buildCompactOutput({
  raw = {},
  contextFile = '',
  overlayContextFile = '',
  part = null,
  of = null,
  readFile = (f) => fs.readFileSync(f, 'utf8'),
} = {}) {
  if (raw?.source !== 'compact') return '';
  const sections = [];
  if (contextFile) {
    try {
      const text = String(readFile(contextFile) || '').trim();
      if (text) sections.push(`TEHARNESS FLEET CONTEXT RE-DELIVERED AFTER COMPACTION:\n${text}`);
    } catch { /* ignore */ }
  }
  if (overlayContextFile) {
    try {
      const overlayText = String(readFile(overlayContextFile) || '').trim();
      if (overlayText) sections.push(`TEHARNESS RUNTIME OVERLAY CONTEXT RE-DELIVERED AFTER COMPACTION:\n${overlayText}`);
    } catch { /* ignore */ }
  }
  if (sections.length === 0) return '';
  const combined = sections.join('\n\n');

  let outText = combined;
  if (Number.isInteger(part) && Number.isInteger(of) && of > 1) {
    const pieces = splitCompactText(combined, COMPACT_PART_CHARS - 180);
    const total = pieces.length;
    if (part < 1 || part > total) return '';
    outText = (part === 1 ? '' : '[TEHarness compact context, continued]\n')
      + pieces[part - 1]
      + `\n[TEHarness compact part ${part} of ${total}]`;
    if (part === of && total > of) {
      outText += `\n[NOT ALL CONTEXT FIT: parts ${of + 1}-${total} were omitted; re-read Knowledge scope_packet before acting.]`;
    }
  }

  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: outText,
    },
  });
}

async function main() {
  const at = process.argv.indexOf('--part');
  let part = null;
  let of = null;
  if (at > 0 && process.argv[at + 1] && /^\d+\/\d+$/.test(process.argv[at + 1])) {
    const [n, m] = process.argv[at + 1].split('/').map(Number);
    part = n;
    of = m;
  }
  let stdin = '';
  if (!process.stdin.isTTY) {
    stdin = await new Promise((resolve) => {
      let buf = '';
      const done = () => resolve(buf);
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { buf += chunk; });
      process.stdin.on('end', done);
      process.stdin.on('error', done);
      setTimeout(done, 1500).unref();
    });
  }
  let raw = {};
  try { raw = stdin.trim() ? JSON.parse(stdin) : {}; } catch { raw = {}; }
  const out = buildCompactOutput({
    raw,
    contextFile: process.env.TEHARNESS_FLEET_CONTEXT_FILE || '',
    overlayContextFile: process.env.TEHARNESS_OVERLAY_CONTEXT_FILE || '',
    part,
    of,
  });
  if (out) process.stdout.write(`${out}\n`);
  process.exit(0);
}

const isDirectEntry = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)); }
})();
if (isDirectEntry) {
  main().catch(() => process.exit(0));
}
