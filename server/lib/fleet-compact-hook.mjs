#!/usr/bin/env node
/**
 * fleet-compact-hook.mjs — SessionStart(compact) hook for TEHarness Fleet leads.
 *
 * When a lead session compacts mid-turn, Claude Code fires SessionStart with source "compact".
 * This hook re-delivers the lead's active Fleet mode, f(x) signal, and checked-contract workflow
 * from TEHARNESS_FLEET_CONTEXT_FILE so the lead retains its Fleet instructions without losing track.
 * Never blocks: always exits 0.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function buildCompactOutput({
  raw = {},
  contextFile = '',
  overlayContextFile = '',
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
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: sections.join('\n\n'),
    },
  });
}

async function main() {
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
