/**
 * `teharness connect` — connect this computer to your ToolsEnabled account in one command.
 *
 *   npx @toolsenabled/teharness connect     (or: teharness connect)
 *
 * 1. Shows a short code and opens <origin>/connect/?code=<code>; you approve it while signed in.
 * 2. Saves this computer's credential (same files as the ToolsEnabled Connect helper; never printed).
 * 3. Stays connected through the ToolsEnabled relay so your TEHarness hub can see and use this computer.
 *
 * Nothing runs on this computer for the hub unless you pass --allow-work with a folder.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CONNECT_ORIGIN, connectStateDir, startClaim, waitForApproval, readGrant, deviceStatus, forgetLocalGrant,
  normalizeOrigin,
} from '../server/lib/connect-pairing.mjs';
import { relaySocketUrl } from '../server/lib/connect-hub.mjs';
import { resolveHarnessStateDir } from '../server/teharness-server.mjs';
import {
  clearRemoteHubConfig, createConnectHubProxy, openSshHubTunnel, parseSshTarget,
  probeUrlHealth, readRemoteHubConfig, validatePortNumber, writeRemoteHubConfig,
} from '../server/lib/remote-tui.mjs';
import {
  readViewPasskeyConfig,
  writeViewPasskeyConfig,
} from '../server/lib/passkey-sharing.mjs';

const HELP = `teharness connect — connect this computer to your ToolsEnabled account or remote hub

Usage:
  teharness connect                       Pair (if needed) and stay connected for your hub
  teharness connect --tui                 Pair (if needed) and open the local TUI against your remote hub
  teharness connect --ssh <host>          Save a remote hub over an automatic SSH port-forward (local TUI, zero lag)
  teharness connect --pair-only           Pair and exit
  teharness connect --status              Show whether this computer is connected (never prints the credential)
  teharness connect --disconnect          Forget this computer's Connect credential and saved remote hub
  teharness connect network <command>     Private device network: join | status | leave (see connect network --help)

Options:
  --name <name>          Name shown for this computer (default: its hostname)
  --allow-work           Let your hub run commands on this computer (needs --folder)
  --folder <dir>         The only folder hub commands may run in
  --share-passkey        Share this view computer's hardware FIDO2 passkey with your hub
  --no-share-passkey     Turn off hardware passkey sharing from this computer
  --passkey-targets <l>  Comma-separated target computer IDs/names allowed to use the passkey (default: all)
  --tui                  Open the Terminal UI locally against the connected remote hub
  --peer <name>          Select which connected remote hub to open with --tui
  --ssh <host>           Save an SSH host whose hub local TUI/app will tunnel to automatically (never remote PTY)
  --remote-port <port>   Remote hub port for --ssh (default: 45280)
  --local-port <port>    Optional preferred local loopback port for --ssh tunnel reuse
  --no-open              Do not open the browser; just print the link and code
  --origin <https-url>   Account service (default: ${DEFAULT_CONNECT_ORIGIN}, or TEHARNESS_CONNECT_ORIGIN)
  --relay <wss-url>      Relay (default: <origin>/v1/rendezvous) — for a self-hosted relay
  --json                 Machine-readable output for --status
`;

function parse(argv) {
  const out = { open: true };
  const value = flag => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value.`);
    argv.splice(i, 2);
    return v;
  };
  out.name = value('--name');
  out.folder = value('--folder');
  out.origin = value('--origin');
  out.relay = value('--relay');
  out.peer = value('--peer');
  out.ssh = value('--ssh');
  out.remotePort = value('--remote-port');
  out.localPort = value('--local-port');
  out.passkeyTargets = value('--passkey-targets');
  for (const token of argv) {
    if (token === '--help' || token === '-h') out.help = true;
    else if (token === '--pair-only') out.pairOnly = true;
    else if (token === '--status') out.status = true;
    else if (token === '--disconnect') out.disconnect = true;
    else if (token === '--allow-work') out.allowWork = true;
    else if (token === '--share-passkey') out.sharePasskey = true;
    else if (token === '--no-share-passkey') out.sharePasskey = false;
    else if (token === '--tui') out.tui = true;
    else if (token === '--no-open') out.open = false;
    else if (token === '--json') out.json = true;
    else throw new Error(`Unknown option ${token}. Run \`teharness connect --help\`.`);
  }
  return out;
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* the link is printed */ }
}

const IGNORED_PIPE_CODES = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ECONNRESET',
]);

export function guardBrokenPipeStream(stream) {
  if (!stream || typeof stream.on !== 'function' || stream.__teharnessPipeGuarded) return;
  Object.defineProperty(stream, '__teharnessPipeGuarded', { value: true, enumerable: false, configurable: true });
  const onStreamError = (err) => {
    if (IGNORED_PIPE_CODES.has(err?.code)) return;
    const listeners = typeof stream.listeners === 'function' ? stream.listeners('error') : [];
    const hasExternal = listeners.some((fn) => !fn?.__teharnessPipeGuard);
    const guards = listeners.filter((fn) => fn?.__teharnessPipeGuard);
    if (!hasExternal && (guards.length === 0 || guards[guards.length - 1] === onStreamError)) {
      throw err;
    }
  };
  onStreamError.__teharnessPipeGuard = true;
  stream.on('error', onStreamError);
}

function safeStreamWrite(stream, text) {
  if (!stream || stream.destroyed || stream.writableEnded || stream.writable === false) return false;
  try {
    stream.write(text);
    return true;
  } catch (err) {
    if (IGNORED_PIPE_CODES.has(err?.code)) return false;
    throw err;
  }
}


export function resolveConnectRemoteStateDir(connectDir, harnessStateDir, env = process.env) {
  const custom = (typeof env?.TEHARNESS_CONNECT_STATE_DIR === 'string' && env.TEHARNESS_CONNECT_STATE_DIR.trim())
    || (typeof env?.TESI_CONNECT_STATE_DIR === 'string' && env.TESI_CONNECT_STATE_DIR.trim());
  return custom ? connectDir : harnessStateDir;
}

export async function detectLocalHubHost({
  harnessStateDir,
  env = process.env,
  probeHealth = probeUrlHealth,
} = {}) {
  if (harnessStateDir) {
    for (const marker of ['harness-state.json', 'operator-token']) {
      try {
        if (fs.existsSync(path.join(harnessStateDir, marker))) {
          return { isHubHost: true, reason: `local hub state (${marker}) present` };
        }
      } catch { /* ignore */ }
    }
  }
  let localPort = 45280;
  try {
    localPort = validatePortNumber(env?.TEHARNESS_PORT || env?.PORT, 45280);
  } catch {
    localPort = 45280;
  }
  if (typeof probeHealth === 'function') {
    try {
      const res = await probeHealth(`http://127.0.0.1:${localPort}`, 400);
      if (res?.reachable || res?.ok) {
        return { isHubHost: true, reason: `local hub listening on 127.0.0.1:${localPort}` };
      }
    } catch { /* no local hub running */ }
  }
  return { isHubHost: false, reason: null };
}

export async function runConnectCommand(argv, { stdout = process.stdout, stderr = process.stderr, launchTui = null,
  tunnelOperatorToken = null, createConnectHostImpl = null, createMachineBridgeImpl = null,
  env = process.env, probeLocalHub = probeUrlHealth } = {}) {
  guardBrokenPipeStream(stdout);
  guardBrokenPipeStream(stderr);
  if (argv[0] === 'network') {
    const { runConnectNetworkCommand } = await import('./connect-network-command.mjs');
    return runConnectNetworkCommand(argv.slice(1), { stdout, stderr });
  }
  const opts = parse([...argv]);
  if (opts.help) { stdout.write(HELP); return 0; }
  const stateDir = connectStateDir(env);
  const harnessStateDir = resolveHarnessStateDir();
  const remoteStateDir = resolveConnectRemoteStateDir(stateDir, harnessStateDir, env);
  const origin = normalizeOrigin(opts.origin || env?.TEHARNESS_CONNECT_ORIGIN || DEFAULT_CONNECT_ORIGIN);

  const parsedTargets = opts.passkeyTargets !== undefined
    ? (opts.passkeyTargets.trim() === 'all' || opts.passkeyTargets.trim() === '*'
      ? []
      : opts.passkeyTargets.split(',').map((s) => s.trim()).filter(Boolean))
    : undefined;
  if (typeof opts.sharePasskey === 'boolean' || parsedTargets !== undefined) {
    const enabled = typeof opts.sharePasskey === 'boolean' ? opts.sharePasskey : true;
    writeViewPasskeyConfig(stateDir, { enabled, ...(parsedTargets !== undefined ? { allowedTargets: parsedTargets } : {}) });
    if (remoteStateDir !== stateDir) writeViewPasskeyConfig(remoteStateDir, { enabled, ...(parsedTargets !== undefined ? { allowedTargets: parsedTargets } : {}) });
  }

  if (opts.ssh) {
    const target = parseSshTarget(opts.ssh);
    const remotePort = validatePortNumber(opts.remotePort, 45280);
    const localPort = opts.localPort ? validatePortNumber(opts.localPort) : 0;
    const saved = writeRemoteHubConfig(remoteStateDir, {
      transport: 'ssh',
      sshHost: target.display,
      remotePort,
      localPort,
    });
    stdout.write(`Saved remote hub ${target.display}:${remotePort} (${saved.file}).\n`);
    stdout.write('Future `teharness` and `teharness tui` runs will keep the Terminal UI 100% local over an automatic SSH port-forward.\n');
    if (opts.tui) {
      if (typeof launchTui !== 'function') throw new Error('TUI launcher unavailable.');
      const tunnel = await openSshHubTunnel({ sshHost: target.display, remotePort, localPort });
      try {
        const tuiArgs = opts.sharePasskey === true ? ['--share-passkey'] : (opts.sharePasskey === false ? ['--no-share-passkey'] : []);
        const operatorToken = typeof tunnelOperatorToken === 'function'
          ? await tunnelOperatorToken(tunnel.url, tunnel.sshHost, tunnel.remotePort) : null;
        return await launchTui(tunnel.url, tuiArgs, { operatorToken });
      } finally {
        await tunnel.stop();
      }
    }
    return 0;
  }

  if (opts.status) {
    const status = await deviceStatus({ stateDir });
    const remoteHub = readRemoteHubConfig(remoteStateDir);
    const passkeyShare = readViewPasskeyConfig(stateDir);
    if (opts.json) stdout.write(JSON.stringify({ ...status, remoteHub, passkeyShare }) + '\n');
    else if (status.status === 'unpaired' && !remoteHub) stdout.write('This computer is not connected. Run `teharness connect`.\n');
    else {
      if (status.status !== 'unpaired') {
        stdout.write(`${status.name || 'This computer'}: ${status.status}${status.account ? ` (${status.account})` : ''} via ${status.origin}\n`);
      }
      if (remoteHub) {
        const desc = remoteHub.transport === 'ssh'
          ? `SSH tunnel ${remoteHub.sshHost}:${remoteHub.remotePort}`
          : (remoteHub.transport === 'url' ? remoteHub.url : `ToolsEnabled Connect${remoteHub.peer ? ` (${remoteHub.peer})` : ''}`);
        stdout.write(`Default local TUI remote hub: ${desc}\n`);
      }
      if (passkeyShare.enabled) {
        stdout.write(`Passkey sharing from this computer: ON${passkeyShare.allowedTargets.length ? ` (targets: ${passkeyShare.allowedTargets.join(', ')})` : ''}\n`);
      }
    }
    return (status.status === 'unpaired' && !remoteHub) || status.status === 'revoked' ? 1 : 0;
  }
  if (opts.disconnect) {
    const result = forgetLocalGrant({ stateDir });
    const clearedRemote = clearRemoteHubConfig(remoteStateDir);
    stdout.write(result.forgotten
      ? `Forgot this computer's credential (kept at ${result.kept}). Remove it from your account at ${origin}/connect/#connected-computers.\n`
      : (clearedRemote ? 'Cleared saved remote hub configuration.\n' : 'This computer was not connected.\n'));
    return 0;
  }
  if (opts.allowWork && !opts.folder) throw new Error('--allow-work needs --folder <dir>: the only folder your hub may run commands in.');

  let grant = readGrant({ stateDir });
  if (grant && grant.origin !== origin) {
    safeStreamWrite(stderr, `This computer is connected to ${grant.origin}, not ${origin}. Run \`teharness connect --disconnect\` first to switch.\n`);
    return 1;
  }
  if (!grant) {
    const claim = await startClaim({ origin, stateDir, name: opts.name });
    const pretty = claim.code.replace(/^(.{4})(.{4})$/, '$1-$2');
    stdout.write(`\n  Connect "${claim.deviceName}" to your ToolsEnabled account\n\n`
      + `  1. Open   ${claim.approveUrl}\n`
      + `  2. Sign in (or sign up) and check the code shows   ${pretty}\n`
      + `  3. Approve.  This code expires in ${Math.round((claim.expiresAtMs - Date.now()) / 60000)} minutes.\n\n`);
    if (opts.open) openBrowser(claim.approveUrl);
    stdout.write('  Waiting for approval…\n');
    const outcome = await waitForApproval(claim, { stateDir });
    if (outcome.state !== 'granted') {
      stderr.write(outcome.state === 'declined' ? 'The connection was declined.\n' : 'The code expired. Run `teharness connect` again.\n');
      return 1;
    }
    grant = outcome.grant;
    stdout.write(`  Connected "${grant.name}"${grant.account ? ` to ${grant.account}` : ''}.\n`);
  } else {
    safeStreamWrite(stdout, `"${grant.name}" is already connected${grant.account ? ` to ${grant.account}` : ''}.\n`);
  }
  // Automatically configure local-TUI-over-Connect on client computers only (never clobber a local hub host or
  // overwrite an explicit SSH/URL hub, and keep remote-hub.json under TEHARNESS_CONNECT_STATE_DIR when set).
  const existingRemote = readRemoteHubConfig(remoteStateDir);
  if ((!existingRemote || existingRemote.transport === 'connect') && (!opts.allowWork || opts.tui)) {
    const localHub = await detectLocalHubHost({ harnessStateDir, env, probeHealth: probeLocalHub });
    if (localHub.isHubHost) {
      safeStreamWrite(stdout, `  Local TEHarness hub detected (${localHub.reason}); keeping local hub mode unchanged (run \`teharness tui --connect\` to open a remote hub).\n`);
    } else {
      try {
        writeRemoteHubConfig(remoteStateDir, {
          transport: 'connect',
          peer: opts.peer || existingRemote?.peer || null,
          origin,
          relayUrl: opts.relay ? relaySocketUrl(opts.relay) : (existingRemote?.relayUrl || null),
        });
        stdout.write('  Local TUI auto-configured: run `teharness tui` (or `teharness tui --connect`) for zero-lag local typing against your hub.\n');
      } catch { /* best-effort */ }
    }
  }
  if (opts.pairOnly) return 0;

  // Stay connected. Imported lazily so pairing works on any supported Node; the relay transport needs Node 22+.
  // createConnectHost supervises its own peer-list polling, lease renewal, and per-session reconnect backoff.
  const relayMod = (!createConnectHostImpl || !createMachineBridgeImpl)
    ? await import('../server/lib/connect-relay.mjs')
    : null;
  const makeHost = createConnectHostImpl || relayMod.createConnectHost;
  const makeBridge = createMachineBridgeImpl || relayMod.createMachineBridge;
  const logLine = (line) => { safeStreamWrite(stderr, `[connect] ${line}\n`); };
  const bridge = makeBridge({
    allowWork: Boolean(opts.allowWork),
    folder: opts.folder,
    name: grant.name,
    passkeyShare: () => readViewPasskeyConfig(stateDir),
  });
  const host = makeHost({
    stateDir,
    accountOrigin: origin,
    relayUrl: opts.relay ? relaySocketUrl(opts.relay) : undefined,
    bridge,
    log: logLine,
  });
  await host.start();
  if (opts.tui) {
    if (typeof launchTui !== 'function') {
      await host.stop();
      throw new Error('TUI launcher unavailable.');
    }
    let proxy = null;
    try {
      proxy = await createConnectHubProxy({ host, peerSelector: opts.peer || null });
      const tuiArgs = opts.sharePasskey === true ? ['--share-passkey'] : (opts.sharePasskey === false ? ['--no-share-passkey'] : []);
      return await launchTui(proxy.url, tuiArgs, { operatorToken: proxy.operatorToken });
    } finally {
      if (proxy) await proxy.close().catch(() => {});
      await host.stop().catch(() => {});
    }
  }

  const pkCfg = readViewPasskeyConfig(stateDir);
  safeStreamWrite(stdout, `  Staying connected through ${host.self.relayUrl}${opts.allowWork ? ` · work allowed in ${opts.folder}` : ' · work not allowed (probe only)'}${pkCfg.enabled ? ' · sharing hardware passkey' : ''}. Ctrl+C to stop.\n`);

  let stopping = false;
  let wakeStop = null;
  const onStopSignal = () => {
    stopping = true;
    if (wakeStop) {
      const fn = wakeStop;
      wakeStop = null;
      fn();
    }
  };
  process.on('SIGINT', onStopSignal);
  process.on('SIGTERM', onStopSignal);
  try {
    await new Promise((resolve) => {
      wakeStop = resolve;
      if (stopping) resolve();
    });
  } finally {
    wakeStop = null;
    process.off('SIGINT', onStopSignal);
    process.off('SIGTERM', onStopSignal);
    await Promise.resolve(host.stop()).catch(() => {});
  }
  return 0;
}
