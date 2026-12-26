/**
 * fleet-hooks.mjs — Deterministic Fleet workflow hooks for TEHarness leads.
 *
 * Includes the open deterministic hooks from the single-lead-to-Fleet workflow
 * (open-core client hooks only; proprietary hosted routing stays server-side):
 *   1. PreToolUse contract-preflight hook (`server/vendor/fleet/runtime/tools/contract-preflight.js`)
 *      validating Fleet contract/graph submits & amends before they execute (Contract-First tiers
 *      `extra` / `max` only — stripped for TEHarness Fleet Standard `normal` / `twin` direct workers).
 *   2. SessionStart(compact) hook (`server/lib/fleet-compact-hook.mjs`) re-delivering the lead's
 *      active Fleet mode, f(x) ceiling signal, and workflow guidance after mid-turn compaction.
 *
 * NOTE: TEHarness Fleet Standard is integrated directly inside TEHarness; NEVER modify the canonical
 * external Fleet V4 repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replacePrivateFile } from './local-json.mjs';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACT_PREFLIGHT_HOOK = path.resolve(LIB_DIR, '../vendor/fleet/runtime/tools/contract-preflight.js');
export const FLEET_COMPACT_HOOK = path.resolve(LIB_DIR, './fleet-compact-hook.mjs');

const PRETOOL_FLEET_MATCHER = 'mcp__.*fleet[._](contract[._](submit|amend)|graph[._]submit)$';
const PRETOOL_FLEET_MATCHER_AGY = 'call_mcp_tool|mcp_tool|mcp__.*fleet[._](contract[._](submit|amend)|graph[._]submit)$';

function resolveStableReleasePath(filePath) {
  const match = /^(.*)[/\\]releases[/\\][^/\\]+[/\\](server[/\\].*)$/.exec(String(filePath || ''));
  if (!match) return filePath;
  const stable = path.join(match[1], 'current', match[2]);
  try {
    if (fs.statSync(stable).isFile()) return stable;
  } catch {}
  return filePath;
}

function shellQuote(value) {
  if (process.platform === 'win32') {
    return `"${String(value).replace(/"/g, '\\"')}"`;
  }
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the Claude Code SessionStart(compact) hook group entry.
 * Reused by both Fleet workflow hooks and opt-in runtime overlays.
 */
export function buildCompactHookEntry({
  nodePath = process.execPath,
  compactHookPath = FLEET_COMPACT_HOOK,
  parts = 6,
} = {}) {
  if (!compactHookPath || !fs.existsSync(compactHookPath)) return null;
  const resolvedCompact = resolveStableReleasePath(compactHookPath);
  const count = Number.isInteger(parts) && parts >= 1 ? parts : 1;
  return {
    matcher: 'compact',
    hooks: Array.from({ length: count }, (_, idx) => ({
      type: 'command',
      command: count > 1
        ? `${shellQuote(nodePath)} ${shellQuote(resolvedCompact)} --part ${idx + 1}/${count}`
        : `${shellQuote(nodePath)} ${shellQuote(resolvedCompact)}`,
      timeout: 10,
    })),
  };
}

/**
 * Build Claude Code / Antigravity `hooks` object for active Fleet modes.
 * Returns null if no hook script exists on disk.
 */
export function buildFleetHooksObject({
  provider = 'claude',
  nodePath = process.execPath,
  contractPreflightPath = CONTRACT_PREFLIGHT_HOOK,
  compactHookPath = FLEET_COMPACT_HOOK,
  includeContractPreflight = true,
  includeCompactHook = true,
} = {}) {
  const normProv = String(provider || '').trim().toLowerCase();
  const hookProvider = normProv === 'antigravity' || normProv === 'agy' || normProv === 'gemini' ? 'agy' : 'claude';
  const hooks = {};

  if (includeContractPreflight && contractPreflightPath && fs.existsSync(contractPreflightPath)) {
    const resolvedPreflight = resolveStableReleasePath(contractPreflightPath);
    hooks.PreToolUse = [{
      matcher: hookProvider === 'agy' ? PRETOOL_FLEET_MATCHER_AGY : PRETOOL_FLEET_MATCHER,
      hooks: [{
        type: 'command',
        command: `${shellQuote(nodePath)} ${shellQuote(resolvedPreflight)} --mode hook --provider ${hookProvider}`,
        timeout: 15,
      }],
    }];
  }

  if (includeCompactHook && hookProvider === 'claude') {
    const compactEntry = buildCompactHookEntry({ nodePath, compactHookPath });
    if (compactEntry) hooks.SessionStart = [compactEntry];
  }

  return Object.keys(hooks).length ? hooks : null;
}

/**
 * Persist the lead's current Fleet workflow context to `<stateDir>/fleet-hooks/<leadId>.txt` (0600)
 * so the SessionStart(compact) hook can re-deliver it cleanly after mid-turn compaction.
 */
export function writeLeadFleetContextFile({ stateDir, leadId, contextText, accessPath = (p) => p }) {
  if (!stateDir || !leadId || typeof contextText !== 'string' || !contextText.trim()) return null;
  const safeId = String(leadId).replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = path.join(stateDir, 'fleet-hooks');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `${safeId}.txt`);
  replacePrivateFile(filePath, `${contextText.trim()}\n`, accessPath);
  return filePath;
}
