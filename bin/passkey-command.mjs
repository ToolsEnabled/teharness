/**
 * `teharness passkey` — Manage cross-device hardware passkey sharing from CLI.
 *
 * Usage:
 *   teharness passkey status [--url <hub>] [--json]
 *   teharness passkey on [--url <hub>]
 *   teharness passkey off [--url <hub>]
 *   teharness passkey mode [computers|workspaces] [--url <hub>]
 *   teharness passkey source <auto|computer-id> [--url <hub>]
 *   teharness passkey target <computer-id> [on|off] [--url <hub>]
 *   teharness passkey targets <id1,id2,...> [--url <hub>]
 *   teharness passkey workspace <id|name> [on|off] [--url <hub>]
 *   teharness passkey workspaces <ws1,ws2,...> [--url <hub>]
 *   teharness passkey share [on|off|status] [--targets <id1,id2|all>] [--json]
 */
import { connectStateDir } from '../server/lib/connect-pairing.mjs';
import {
  probeLocalPasskeySource,
  readViewPasskeyConfig,
  writeViewPasskeyConfig,
} from '../server/lib/passkey-sharing.mjs';
import { resolveHarnessStateDir } from '../server/teharness-server.mjs';
import { hubAuthHeaders } from '../server/lib/operator-auth.mjs';

const HELP = `teharness passkey — share a hardware passkey from your view computer per computer or per workspace

Usage:
  teharness passkey status [--url <hub>] [--json]
  teharness passkey on [--url <hub>]
  teharness passkey off [--url <hub>]
  teharness passkey mode [computers|workspaces] [--url <hub>]
  teharness passkey source <auto|computer-id> [--url <hub>]
  teharness passkey target <computer-id> [on|off] [--url <hub>]
  teharness passkey targets <id1,id2,...> [--url <hub>]
  teharness passkey workspace <workspace-id|name> [on|off] [--url <hub>]
  teharness passkey workspaces <ws1,ws2,...> [--url <hub>]
  teharness passkey share [on|off|status] [--targets <id1,id2|all>] [--json]

Examples:
  teharness passkey share on                       Share this view computer's security key
  teharness passkey share on --targets local,dev   Allow only selected target computers
  teharness passkey share off                      Stop sharing this view computer's security key
  teharness passkey on                             Turn Passkey Sharing ON on the hub
  teharness passkey off                            Turn Passkey Sharing OFF on the hub
  teharness passkey mode workspaces                Scope passkey sharing per workspace
  teharness passkey mode computers                 Scope passkey sharing per computer
  teharness passkey workspace Personal on          Enable passkey relay in workspace "Personal"
  teharness passkey target local on                Enable passkey relay on This computer
  teharness passkey target desktop-01 off          Disable passkey relay on desktop-01
`;

function parsePasskeyArgs(rawArgv) {
  const argv = [...rawArgv];
  const opts = { json: false, url: null, targets: undefined };
  const takeVal = (flag) => {
    const idx = argv.indexOf(flag);
    if (idx < 0) return undefined;
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`${flag} requires a value.`);
    argv.splice(idx, 2);
    return val;
  };
  opts.url = takeVal('--url') || process.env.TEHARNESS_HUB_URL || process.env.TEHARNESS_URL || `http://127.0.0.1:${process.env.TEHARNESS_PORT || 45280}`;
  opts.targets = takeVal('--targets');
  const positional = [];
  for (const tok of argv) {
    if (tok === '--help' || tok === '-h') opts.help = true;
    else if (tok === '--json') opts.json = true;
    else if (tok.startsWith('-')) throw new Error(`Unknown option ${tok}. Run \`teharness passkey --help\`.`);
    else positional.push(tok);
  }
  return { opts, positional };
}

async function hubRequest(baseUrl, method, pathname, body = undefined) {
  const origin = new URL(baseUrl).origin;
  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers: {
      ...await hubAuthHeaders(origin, { stateDir: resolveHarnessStateDir() }),
      origin,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.message || data?.error || `Hub returned HTTP ${res.status}`);
  }
  return data;
}

export async function runPasskeyCommand(rawArgv, { stdout = process.stdout } = {}) {
  const { opts, positional } = parsePasskeyArgs(rawArgv);
  if (opts.help) {
    stdout.write(HELP);
    return 0;
  }
  const sub = (positional[0] || 'status').toLowerCase();

  if (sub === 'share') {
    const mode = (positional[1] || 'status').toLowerCase();
    const cDir = connectStateDir();
    const hDir = resolveHarnessStateDir();
    if (mode === 'on' || mode === 'off') {
      const enabled = mode === 'on';
      let allowedTargets;
      if (opts.targets !== undefined) {
        const raw = opts.targets.trim();
        allowedTargets = (!raw || raw === 'all' || raw === '*')
          ? []
          : raw.split(',').map((s) => s.trim()).filter(Boolean);
      }
      writeViewPasskeyConfig(cDir, { enabled, ...(allowedTargets !== undefined ? { allowedTargets } : {}) });
      const saved = writeViewPasskeyConfig(hDir, { enabled, ...(allowedTargets !== undefined ? { allowedTargets } : {}) });
      const probe = await probeLocalPasskeySource({ force: true });
      const payload = { ok: true, viewShare: saved, hardwareKey: probe };
      if (opts.json) stdout.write(JSON.stringify(payload, null, 2) + '\n');
      else {
        const allowDesc = saved.allowedTargets.length ? `targets: ${saved.allowedTargets.join(', ')}` : 'all paired/selected hub computers';
        stdout.write(`View-computer passkey sharing: ${saved.enabled ? 'ON' : 'OFF'} (${allowDesc}) · local key: ${probe.keyPresent ? (probe.deviceName || 'ready') : 'not detected'}\n`);
      }
      return 0;
    }
    const viewCfg = readViewPasskeyConfig(hDir).enabled ? readViewPasskeyConfig(hDir) : readViewPasskeyConfig(cDir);
    const probe = await probeLocalPasskeySource({ force: true });
    const payload = { ok: true, viewShare: viewCfg, hardwareKey: probe };
    if (opts.json) stdout.write(JSON.stringify(payload, null, 2) + '\n');
    else {
      stdout.write(`View-computer passkey sharing: ${viewCfg.enabled ? 'ON' : 'OFF'}${viewCfg.allowedTargets.length ? ` (allowed: ${viewCfg.allowedTargets.join(', ')})` : ''}\n`);
      stdout.write(`Local hardware security key: ${probe.keyPresent ? `Ready (${probe.deviceName || 'FIDO2'})` : 'Not detected'}\n`);
    }
    return 0;
  }

  let data;
  if (sub === 'status') {
    data = await hubRequest(opts.url, 'GET', '/api/passkey-sharing');
  } else if (sub === 'on' || sub === 'off') {
    data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', { action: 'set-enabled', enabled: sub === 'on' });
  } else if (sub === 'mode' || sub === 'scope') {
    const rawMode = (positional[1] || '').trim().toLowerCase();
    if (!rawMode || rawMode === 'toggle') {
      data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', { action: 'toggle-scope-mode' });
    } else if (rawMode === 'computers' || rawMode === 'computer') {
      data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', { action: 'set-scope-mode', scopeMode: 'computers' });
    } else if (rawMode === 'workspaces' || rawMode === 'workspace') {
      data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', { action: 'set-scope-mode', scopeMode: 'workspaces' });
    } else {
      throw new Error('Specify scope mode `computers` or `workspaces`: `teharness passkey mode <computers|workspaces>`.');
    }
  } else if (sub === 'source') {
    const src = positional[1] || 'auto';
    data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', { action: 'set-source', sourceComputerId: src });
  } else if (sub === 'target') {
    const cid = positional[1];
    if (!cid) throw new Error('Specify a computer id: `teharness passkey target <computer-id> [on|off]`.');
    const stateTok = (positional[2] || '').toLowerCase();
    const explicit = stateTok === 'on' ? true : (stateTok === 'off' ? false : undefined);
    data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', {
      action: 'toggle-target',
      computerId: cid,
      ...(explicit !== undefined ? { enabled: explicit } : {}),
    });
  } else if (sub === 'targets') {
    const raw = positional[1] || opts.targets || '';
    const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
    data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', { action: 'set-targets', targetComputerIds: list });
  } else if (sub === 'workspace' || sub === 'ws') {
    const wid = positional[1];
    if (!wid) throw new Error('Specify a workspace id or name: `teharness passkey workspace <id|name> [on|off]`.');
    const stateTok = (positional[2] || '').toLowerCase();
    const explicit = stateTok === 'on' ? true : (stateTok === 'off' ? false : undefined);
    data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', {
      action: 'toggle-workspace',
      workspaceId: wid,
      ...(explicit !== undefined ? { enabled: explicit } : {}),
    });
  } else if (sub === 'workspaces') {
    const raw = positional[1] || opts.targets || '';
    const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
    data = await hubRequest(opts.url, 'POST', '/api/passkey-sharing', { action: 'set-workspaces', targetWorkspaceIds: list });
  } else {
    throw new Error(`Unknown subcommand "${sub}". Run \`teharness passkey --help\`.`);
  }

  const pk = data.passkeySharing || {};
  if (opts.json) {
    stdout.write(JSON.stringify(data, null, 2) + '\n');
    return 0;
  }
  const scopeLabel = pk.scopeMode === 'workspaces' ? 'per-workspace' : 'per-computer';
  stdout.write(`Passkey sharing: ${pk.enabled ? 'ON' : 'OFF'} · Scope: ${scopeLabel} · Source: ${pk.sourceName || pk.sourceComputerId || 'auto'} · Connected: ${pk.connected ? 'yes' : 'no'}\n`);
  if (pk.scopeMode === 'workspaces' && Array.isArray(pk.workspaces) && pk.workspaces.length) {
    stdout.write('Workspaces:\n');
    for (const ws of pk.workspaces) {
      const comps = (ws.attachedComputerNames || []).join(', ') || 'local';
      const stateDesc = ws.policy === 'off'
        ? '[BLOCKED BY WORKSPACE]'
        : (ws.effectiveAllowed ? '[PASSKEY ON]' : (ws.targetEnabled ? '[SELECTED · HUB OFF]' : '[PASSKEY OFF]'));
      stdout.write(`  - ${ws.name} (${ws.id}): ${stateDesc} · computers: ${comps}\n`);
    }
    stdout.write('Effective Computer Relays:\n');
  }
  for (const dev of pk.devices || []) {
    const role = dev.isSource
      ? '[PASSKEY SOURCE]'
      : (dev.targetEnabled ? `[TARGET ON${dev.enabledViaWorkspace ? ' · via workspace' : ''} · ${dev.relayConnected ? 'connected' : dev.relayMode}]` : '[TARGET OFF]');
    stdout.write(`  - ${dev.name} (${dev.id}): ${role}\n`);
  }
  if (pk.scopeMode !== 'workspaces' && Array.isArray(pk.workspaces)) {
    const overrides = pk.workspaces.filter((ws) => ws.policy === 'on' || ws.policy === 'off');
    if (overrides.length) {
      stdout.write('Workspace Policy Overrides:\n');
      for (const ws of overrides) {
        stdout.write(`  - ${ws.name} (${ws.id}): ${ws.policy === 'off' ? '[BLOCKED IN WORKSPACE]' : '[ALWAYS ALLOWED IN WORKSPACE]'}\n`);
      }
    }
  }
  return 0;
}
