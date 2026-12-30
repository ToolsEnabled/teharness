#!/usr/bin/env node
/**
 * screen-control.mjs — standalone entry for /screen-control.
 *
 * Modes:
 *   mcp                      run the stdio MCP server (default; TEHarness/TESolo mount this)
 *   status                   print platform + grant status JSON and exit
 *   grant|revoke ...         one-shot permission management
 *   act <json>               one-shot action (grants session access first, revokes after)
 *   selftest                 run the built-in containment self-test and exit
 *
 * Containment: this process reads/writes only inside its own state directory
 * (default ~/.local/state/screen-control). It never touches TEHarness state.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLinuxAdapter } from '../lib/adapter-linux.mjs';
import { createScreenHost } from '../lib/host.mjs';
import { serveScreenMcp } from '../lib/mcp-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i += 1; }
      else flags[key] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

function buildHost(flags) {
  const stateDir = flags['state-dir']
    || process.env.TE_SCREEN_STATE_DIR
    || path.join(os.homedir(), '.local', 'state', 'screen-control');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const adapter = createLinuxAdapter({
    display: flags.display || process.env.TE_SCREEN_DISPLAY || null,
    allowSignIn: flags['allow-sign-in'] === true || process.env.TE_SCREEN_ALLOW_SIGN_IN === '1',
  });
  const host = createScreenHost({
    adapter,
    stateDir,
    idleReleaseMs: Number(flags['idle-ms']) > 0 ? Number(flags['idle-ms']) : undefined,
  });
  return { host, adapter, stateDir };
}

function printJson(obj) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const mode = positional[0] || 'mcp';

  if (mode === 'selftest') {
    const { runSelfTest } = await import('../tests/selftest.mjs');
    const result = await runSelfTest({ stateDir: flags['state-dir'] || path.join(os.tmpdir(), `screen-control-selftest-${Date.now()}`) });
    printJson(result);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  const { host, adapter, stateDir } = buildHost(flags);

  if (mode === 'mcp') {
    await serveScreenMcp({ host, sessionIdFromEnv: () => flags.session || process.env.TE_SCREEN_SESSION || 'local' });
    host.close();
    return;
  }

  if (mode === 'status') {
    const supported = adapter.supported();
    printJson({ ok: supported.supported, stateDir, platform: process.platform, ...supported, control: host.status(flags.session || 'local') });
    return;
  }

  if (mode === 'grant') {
    const sid = String(positional[1] || flags.session || 'local');
    printJson({ ok: true, ...host.grantAccess({ sessionId: sid, agentId: flags['agent-id'] || 'cli', lifetime: flags.remember ? 'remember' : 'session' }) });
    return;
  }

  if (mode === 'revoke') {
    const scope = positional[1] === 'all' || flags.all ? 'all' : 'session';
    printJson({ ok: true, ...(scope === 'all' ? host.revokeAll() : host.revokeSession(String(positional[2] || flags.session || 'local'))) });
    return;
  }

  if (mode === 'act') {
    const raw = positional[1] || '{}';
    let input;
    try { input = JSON.parse(raw); } catch { printJson({ ok: false, error: 'SCREEN_ACTION_INVALID', message: 'act expects a JSON argument.' }); process.exitCode = 1; return; }
    const sid = String(flags.session || 'cli');
    try {
      host.grantAccess({ sessionId: sid, agentId: 'cli' });
      const out = await host.control(sid, input);
      printJson({ ok: true, ...out });
    } catch (err) {
      printJson(err.toJSON ? err.toJSON() : { ok: false, error: 'SCREEN_INTERNAL', message: String(err?.message || err) });
      process.exitCode = 1;
    } finally {
      if (!flags.keep) host.revokeSession(sid);
    }
    return;
  }

  printJson({ ok: false, error: 'SCREEN_ACTION_INVALID', message: `Unknown mode "${mode}". Modes: mcp, status, grant, revoke, act, selftest.` });
  process.exitCode = 1;
}

main().catch((err) => {
  printJson({ ok: false, error: 'SCREEN_INTERNAL', message: String(err?.message || err) });
  process.exitCode = 1;
});
