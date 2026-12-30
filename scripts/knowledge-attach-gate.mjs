#!/usr/bin/env node
// Release gate (2026-12-05): a TEHarness build must be able to carry Knowledge to turns on Connect computers.
// Runs the bundled transport's knowledgeAttachSelfCheck(): ported reverse-MCP mux + per-workspace catalog + a real
// bundled Knowledge server answering initialize, tools/list and project_list over mux frames. Exit 1 blocks the build.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.PYTHONDONTWRITEBYTECODE = '1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const transport = path.join(ROOT, 'server', 'vendor', 'fleet', 'connected-computer', 'guest-connected-work.mjs');
let result;
try {
  const { knowledgeAttachSelfCheck } = await import(pathToFileURL(transport).href);
  result = typeof knowledgeAttachSelfCheck === 'function'
    ? await knowledgeAttachSelfCheck()
    : { ok: false, reason: 'knowledgeAttachSelfCheck_not_exported' };
} catch (err) {
  result = { ok: false, reason: `transport_unloadable:${String(err?.message || err).slice(0, 160)}` };
}
const shown = { ok: result?.ok === true, reason: result?.reason || null, tools: result?.tools ?? null, server: result?.serverInfo?.version ?? null, policyDefault: result?.policyDefault ?? null };
console.log(`knowledge attach gate: ${shown.ok ? 'PASS' : 'FAIL'} ${JSON.stringify(shown)}`);
process.exit(shown.ok && shown.policyDefault === 'strict' ? 0 : 1);
