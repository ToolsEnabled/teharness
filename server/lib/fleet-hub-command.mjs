/**
 * `teharness fleet-hub <status|stop> [--state-dir <dir>] [--json]`
 *
 * The Fleet hub runs on its own lifecycle (fleet-hub-supervisor.mjs) and outlives TEHarness, so
 * turning the bridge off (TEHARNESS_FLEET_HUB=0), rolling back to a release with the older child
 * hub, or removing the npm package does not stop it. This is the operator's control for it:
 *   status  read-only: is a hub serving this state, is it idle, how many workers and leads.
 *   stop    stop it through Fleet itself (`fleetV6 hub stop` with the runtime that serves it).
 *           Running workers stop with it; contracts stay queued in Fleet's state and the next
 *           hub start admits them. Without --force a busy hub is left running.
 * Nothing here prints Fleet's hub token.
 */
import { createFleetHubBridge } from './fleet-hub-bridge.mjs';

const USAGE = 'Usage: teharness fleet-hub <status|stop> [--state-dir <dir>] [--force] [--json]';

export async function runFleetHubCommand(argv, { stateDir: defaultStateDir, out = console.log, createBridge = createFleetHubBridge } = {}) {
  const args = [...argv];
  let json = false;
  let force = false;
  let stateDir = defaultStateDir;
  const positional = [];
  while (args.length) {
    const arg = args.shift();
    if (arg === '--json') json = true;
    else if (arg === '--force') force = true;
    else if (arg === '--state-dir') {
      stateDir = args.shift();
      if (!stateDir || stateDir.startsWith('--')) throw new Error(USAGE);
    } else if (arg === '--help' || arg === '-h') { out(USAGE); return 0; }
    else if (arg.startsWith('--')) throw new Error(`${USAGE}\nUnknown option ${arg}`);
    else positional.push(arg);
  }
  const action = positional[0] || 'status';
  if (positional.length > 1 || !['status', 'stop'].includes(action)) throw new Error(USAGE);
  if (!stateDir) throw new Error('No TEHarness state directory; pass --state-dir <dir>.');

  // enabled:false: this process never starts a hub; it only reads or stops the one that serves.
  const bridge = createBridge({ stateDir, enabled: false, connectConfig: {}, hubLifecycle: 'independent' });
  const print = (value, text) => out(json ? JSON.stringify(value) : text);
  try {
    const before = await bridge.inspectHub();
    if (action === 'status') {
      print({ stateDir, ...before }, before.running
        ? `Fleet hub ${before.pid} (${before.isolation}${before.unit ? ` ${before.unit}` : ''}) since ${before.since || 'unknown'}: `
          + `${before.answersStatus ? (before.idle ? 'idle' : `busy, ${before.activeWorkers} active worker(s), ${before.attachedLeads} attached lead(s)`) : 'does not answer status'}`
          + `${before.verified ? '' : ' [identity not verifiable on this platform]'}${before.upgradeReason ? `; replacement pending (${before.upgradeReason})` : ''}`
        : `No Fleet hub is serving ${stateDir}.`);
      return 0;
    }
    if (!before.running) {
      print({ stateDir, stopped: false, running: false }, `No Fleet hub is serving ${stateDir}; nothing to stop.`);
      return 0;
    }
    if (!force && !before.idle) {
      print({ stateDir, stopped: false, ...before },
        `Fleet hub ${before.pid} is busy (${before.activeWorkers} active worker(s), ${before.attachedLeads} attached lead(s)); left running. `
        + 'Stopping it stops those workers; their contracts stay queued. Pass --force to stop it anyway.');
      return 3;
    }
    const stopped = await bridge.stopHub();
    print({ stateDir, stopped: Boolean(stopped), pid: before.pid }, stopped
      ? `Fleet hub ${before.pid} stopped through Fleet.` : `Fleet hub ${before.pid} was not stopped.`);
    return stopped ? 0 : 1;
  } finally {
    await bridge.stop().catch(() => {});
  }
}
