/**
 * fleet-hub-supervisor.mjs — runs the TEHarness Fleet V6 hub on its own lifecycle.
 *
 * Fleet's own design (vendor/fleet/runtime/src/lib/fleet-hub.js, header): "A hub is that same root
 * server, started detached (its own session, no stdin), so no CLI owns it." Workers are children of
 * the hub. TEHarness used to run `fleetV6.js hub run` as its own child inside its own service, so
 * every TEHarness restart (a release switch, a crash, systemd KillMode=mixed) killed the hub and
 * every running Fleet worker with it. Standalone hubs (Claude Code `fleetV5/V6 serve --hub`, standalone
 * FleetV5 and FleetV2 hub units) never had that coupling.
 *
 * This module gives the hub the same independence on every platform an npm install supports:
 *   - Linux with a systemd user manager: the supervisor starts in its own transient scope
 *     (`systemd-run --user --scope`), a cgroup outside the TEHarness service, so stopping or
 *     restarting the TEHarness unit never signals the hub or its workers.
 *   - Everywhere else (macOS, Windows, Linux without systemd): a detached process in its own
 *     session / process group, so terminal hangups, Ctrl-C and a parent exit do not reach it.
 * The supervisor process only relays the hub's output into the rate-limited fleet-hub.log,
 * forwards an explicit stop (SIGTERM/SIGINT) to the hub, and exits with it. TEHarness attaches to
 * the running hub after a restart and never stops it at shutdown.
 *
 * Run as: node fleet-hub-supervisor.mjs --spec <0600 spec.json>
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createRateLimitedHubLogger } from './fleet-hub-log.mjs';

const requireFromHere = createRequire(import.meta.url);
let vendoredProcessStartTime = null;
try {
  const pg = requireFromHere('../vendor/fleet/runtime/src/lib/proc/process-group.js');
  if (typeof pg?.processStartTime === 'function') vendoredProcessStartTime = pg.processStartTime;
} catch { /* fallback to /proc on linux */ }

export const SUPERVISOR_SCRIPT = fileURLToPath(import.meta.url);
export const SUPERVISOR_SPEC_SCHEMA = 'ai.toolsenabled/teharness-fleet-hub-supervisor-spec/v1';
export const SUPERVISOR_RECORD_SCHEMA = 'ai.toolsenabled/teharness-fleet-hub-supervisor/v1';

// Environment that decides what the hub and its workers can reach. A change restarts the hub only
// once it is idle (see the bridge). Values never leave this process; only their hash is stored.
const HUB_ENV_FINGERPRINT = /^(TOOLSENABLED_|FLEET_|TELOGINS_|TEHARNESS_|PATH$|HOME$)/;
const SYSTEMD_PROPERTY = /^[A-Z][A-Za-z]+=[^\s;]+$/;

/**
 * 'independent' (default): the hub outlives TEHarness restarts.
 * 'child': legacy coupling; the hub is a child of TEHarness and stops with it. Kept for test
 * harnesses (NODE_TEST_CONTEXT) and for operators who set TEHARNESS_FLEET_HUB_LIFECYCLE=child.
 */
export function resolveHubLifecycle(value, env = process.env) {
  const raw = String(value ?? env.TEHARNESS_FLEET_HUB_LIFECYCLE ?? '').trim().toLowerCase();
  if (raw === 'child' || raw === 'owned') return 'child';
  if (raw === 'independent' || raw === 'detached') return 'independent';
  return env.NODE_TEST_CONTEXT ? 'child' : 'independent';
}

export function findExecutable(name, env = process.env, { exists = fs.existsSync } = {}) {
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function isSocket(file) {
  try { return fs.statSync(file).isSocket(); } catch { return false; }
}

/**
 * How to give the hub its own cgroup on Linux. systemd-run --scope needs the user bus; a service
 * may hide it on purpose (a service unit may set DBUS_SESSION_BUS_ADDRESS to a nonexistent path so
 * agents cannot raise desktop notifications), so the bus address is given to systemd-run alone and
 * the supervisor restores the original value before the hub starts.
 */
export function systemdScopePlan({ env = process.env, platform = process.platform, exists = fs.existsSync, socketCheck = isSocket } = {}) {
  if (platform !== 'linux') return null;
  if (env.TEHARNESS_FLEET_HUB_SYSTEMD === '0') return null;
  const systemdRun = findExecutable('systemd-run', env, { exists });
  if (!systemdRun) return null;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir) return null;
  const userBus = path.join(runtimeDir, 'bus');
  const current = env.DBUS_SESSION_BUS_ADDRESS;
  const currentPath = typeof current === 'string' && current.startsWith('unix:path=') ? current.slice('unix:path='.length).split(',')[0] : null;
  let busAddress = null;
  if (currentPath && socketCheck(currentPath)) busAddress = current;
  else if (socketCheck(userBus)) busAddress = `unix:path=${userBus}`;
  if (!busAddress) return null;
  const properties = String(env.TEHARNESS_FLEET_HUB_SCOPE_PROPERTIES || '')
    .split(/[\s;]+/).map(s => s.trim()).filter(s => SYSTEMD_PROPERTY.test(s));
  return {
    systemdRun,
    busAddress,
    restoreEnv: { DBUS_SESSION_BUS_ADDRESS: current === undefined ? null : current },
    properties,
  };
}

export function scopeUnitName(fleetStateRoot, treeKey, now = Date.now()) {
  const id = crypto.createHash('sha256').update(`${path.resolve(fleetStateRoot)}\0${treeKey}`).digest('hex').slice(0, 12);
  return `teharness-fleet-hub-${id}-${now.toString(36)}`;
}

/** The command that starts the supervisor, isolated from the caller's lifecycle. */
export function buildSupervisorLaunch({ nodePath, specFile, scope = null, unit = null, supervisorScript = SUPERVISOR_SCRIPT }) {
  const supervisor = [nodePath, supervisorScript, '--spec', specFile];
  if (!scope) return { command: supervisor[0], args: supervisor.slice(1), isolation: 'session', envOverrides: {} };
  return {
    command: scope.systemdRun,
    args: ['--user', '--scope', '--quiet', '--collect', ...(unit ? [`--unit=${unit}`] : []),
      '--description=TEHarness Fleet V6 hub (independent of the TEHarness service)',
      ...scope.properties.map(p => `--property=${p}`), '--', ...supervisor],
    isolation: 'systemd-scope',
    envOverrides: { DBUS_SESSION_BUS_ADDRESS: scope.busAddress },
  };
}

function statFingerprint(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch { return 'missing'; }
}

function runtimeVersion(fleetCli) {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(fleetCli)), 'package.json'), 'utf8')).version || null;
  } catch { return null; }
}

function realOrSelf(file) {
  try { return fs.realpathSync(file); } catch { return path.resolve(String(file || '')); }
}

/**
 * Identity of the hub a TEHarness release would start: runtime location, version and entry file,
 * node binary, cwd, arguments and the hub-relevant environment. An in-place npm upgrade keeps the
 * path but changes version/size/mtime, so it is still detected.
 */
export function hubSpecHash({ nodePath, fleetCli, args = [], cwd = process.cwd(), env = process.env }) {
  const envPairs = Object.keys(env).filter(k => HUB_ENV_FINGERPRINT.test(k)).sort().map(k => [k, String(env[k])]);
  return crypto.createHash('sha256').update(JSON.stringify({
    fleetCli: realOrSelf(fleetCli),
    version: runtimeVersion(fleetCli),
    entry: statFingerprint(fleetCli),
    nodePath: realOrSelf(nodePath),
    cwd: realOrSelf(cwd),
    args,
    env: envPairs,
  })).digest('hex');
}

export function readProcessStartIdentity(pid, { platform = process.platform, readStartTime = vendoredProcessStartTime } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const val = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      return /^\d+$/.test(val) ? val : undefined;
    } catch { return undefined; }
  }
  if (typeof readStartTime === 'function') {
    try {
      const val = readStartTime(pid);
      return val !== null && val !== undefined && String(val).trim() ? String(val).trim() : undefined;
    } catch { return undefined; }
  }
  return undefined;
}

export function readProcessStartTicks(pid, platform = process.platform) {
  return readProcessStartIdentity(pid, { platform });
}

/**
 * Check whether pid is still the exact same process recorded with startTicks.
 * Uses /proc start ticks on Linux and vendored Fleet processStartIdentity on win32/darwin.
 * Returns { alive, verified }: verified=false when no start identity could be checked
 * (missing startTicks or unsupported platform), so callers can treat an unresponsive record as stale.
 */
export function checkSameProcessAlive(pid, startTicks, { platform = process.platform, readStartTime = vendoredProcessStartTime } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return { alive: false, verified: true };
  try { process.kill(pid, 0); } catch (err) { if (err?.code !== 'EPERM') return { alive: false, verified: true }; }
  if (startTicks === undefined || startTicks === null || startTicks === '') return { alive: true, verified: false };
  const now = readProcessStartIdentity(pid, { platform, readStartTime });
  if (now === undefined) return { alive: true, verified: false };
  return { alive: String(now) === String(startTicks), verified: true };
}

/** Same process, not merely the same pid: start identity must match where the platform has it. */
export function sameProcessAlive(pid, startTicks, opts = {}) {
  return checkSameProcessAlive(pid, startTicks, opts).alive;
}

export function readPrivateJson(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
}

export function writePrivateJson(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(tmp, file); } catch (err) { try { fs.unlinkSync(tmp); } catch {} throw err; }
}

function validSpec(spec) {
  return spec && spec.schema === SUPERVISOR_SPEC_SCHEMA
    && typeof spec.nodePath === 'string' && typeof spec.fleetCli === 'string'
    && Array.isArray(spec.args) && spec.args.every(a => typeof a === 'string')
    && typeof spec.logFile === 'string' && typeof spec.recordFile === 'string'
    && typeof spec.cwd === 'string';
}

async function main(argv) {
  const at = argv.indexOf('--spec');
  const specFile = at >= 0 ? argv[at + 1] : null;
  const spec = specFile ? readPrivateJson(specFile) : null;
  if (!validSpec(spec)) {
    process.exitCode = 2;
    return;
  }
  for (const [key, value] of Object.entries(spec.restoreEnv || {})) {
    if (value === null) delete process.env[key];
    else if (typeof value === 'string') process.env[key] = value;
  }
  // Another starter won: one hub per state root, and its supervisor record is left untouched.
  // When the caller already proved an unverified record does not answer status (ignoreUnverifiedHub),
  // proceed so Fleet's own hub run can safely reclaim the stale hub.json.
  const live = typeof spec.hubRecordFile === 'string' ? readPrivateJson(spec.hubRecordFile) : null;
  if (live && Number.isSafeInteger(live.pid)) {
    const check = checkSameProcessAlive(live.pid, live.startTime);
    if (check.alive && (check.verified || !spec.ignoreUnverifiedHub)) {
      process.exitCode = 0;
      return;
    }
  }
  const logger = createRateLimitedHubLogger(spec.logFile);
  const base = {
    schema: SUPERVISOR_RECORD_SCHEMA,
    pid: process.pid,
    startTicks: readProcessStartTicks(process.pid) ?? null,
    startedAt: new Date().toISOString(),
    specHash: spec.specHash || null,
    fleetCli: spec.fleetCli,
    nodePath: spec.nodePath,
    isolation: spec.isolation || 'session',
    unit: spec.unit || null,
  };
  const autoRestart = spec.autoRestart !== false;
  const maxRestarts = Number.isInteger(spec.maxRestarts) && spec.maxRestarts >= 0 ? spec.maxRestarts : 5;
  const healthyResetMs = Number.isFinite(Number(spec.healthyResetMs)) ? Math.max(1000, Number(spec.healthyResetMs)) : 30_000;
  const baseBackoffMs = Number.isFinite(Number(spec.restartBackoffMs)) ? Math.max(50, Number(spec.restartBackoffMs)) : 400;
  let restartCount = 0;
  let consecutiveCrashes = 0;
  let lastCrashAt = null;
  let activeHub = null;
  let stopSignal = null;
  let abortSleep = null;

  const record = (fields) => {
    try { writePrivateJson(spec.recordFile, { ...base, restartCount, lastCrashAt, ...fields }); } catch {}
  };
  const forward = (signal) => {
    stopSignal = signal;
    if (abortSleep) { const fn = abortSleep; abortSleep = null; fn(); }
    try { activeHub?.kill(signal); } catch {}
  };
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGINT', () => forward('SIGINT'));
  // A hangup (terminal closed, parent session gone) is exactly what this process must survive.
  process.on('SIGHUP', () => {});

  record({ phase: 'starting', hubPid: null });
  logger.writeLine(`[teharness] Fleet hub supervisor ${process.pid} starting (${base.isolation}${base.unit ? ` ${base.unit}` : ''})`);

  let lastCode = null;
  let lastSignal = null;
  let lastHubPid = null;
  let everReady = false;

  for (;;) {
    const launchAt = Date.now();
    const hub = spawn(spec.nodePath, [spec.fleetCli, ...spec.args], {
      cwd: spec.cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    activeHub = hub;
    lastHubPid = hub.pid || null;
    logger.attach(hub, { closeOnExit: false });
    if (hub.pid) {
      record({ phase: 'running', hubPid: hub.pid, hubStartTicks: readProcessStartTicks(hub.pid) ?? null });
    }

    // Track whether this hub process ever became ready (hub.json recorded its pid or ran > 2s),
    // so an immediate broken-CLI startup error fails fast instead of masking errors in a restart loop.
    let becameReady = false;
    const readyPoll = setInterval(() => {
      if (becameReady || !hub.pid) return;
      if (typeof spec.hubRecordFile === 'string') {
        const rec = readPrivateJson(spec.hubRecordFile);
        if (rec && rec.pid === hub.pid) { becameReady = true; everReady = true; }
      }
    }, 100);
    readyPoll.unref?.();

    const { code, signal } = await new Promise((resolve) => {
      hub.once('close', (c, s) => resolve({ code: c, signal: s }));
      // A hub that cannot be spawned at all (missing node, EACCES) may never emit 'close'.
      hub.once('error', (err) => {
        logger.writeLine(`[teharness] Fleet hub could not start: ${err?.message || err}`);
        if (!hub.pid) resolve({ code: 127, signal: null });
      });
    });
    clearInterval(readyPoll);
    activeHub = null;
    lastCode = code;
    lastSignal = signal;

    const uptimeMs = Date.now() - launchAt;
    if (uptimeMs >= 2000) { becameReady = true; everReady = true; }
    if (!becameReady && typeof spec.hubRecordFile === 'string') {
      const rec = readPrivateJson(spec.hubRecordFile);
      if (rec && rec.pid === hub.pid) { becameReady = true; everReady = true; }
    }

    logger.writeLine(`[teharness] Fleet hub exited (code ${code ?? 'none'}, signal ${signal ?? 'none'}${stopSignal ? `, stop requested by ${stopSignal}` : ''})`);

    // Clean stop (explicit SIGTERM/SIGINT or fleet hub stop exit 0) exits cleanly with zero restart.
    const cleanExit = Boolean(stopSignal) || (code === 0 && !signal);
    if (cleanExit || !autoRestart || !everReady) break;

    // Unexpected crash of a previously healthy Fleet hub: auto-restart within bounded crash budget.
    if (uptimeMs >= healthyResetMs) consecutiveCrashes = 0;
    consecutiveCrashes += 1;
    lastCrashAt = new Date().toISOString();
    if (consecutiveCrashes > maxRestarts) {
      logger.writeLine(`[teharness] Fleet hub crash budget exhausted (${consecutiveCrashes - 1}/${maxRestarts} restarts); stopping supervisor.`);
      break;
    }
    restartCount += 1;
    const delayMs = Math.min(5000, baseBackoffMs * (2 ** Math.min(4, consecutiveCrashes - 1)));
    record({
      phase: 'restarting',
      hubPid: null,
      lastExitCode: code ?? null,
      lastExitSignal: signal ?? null,
      nextRestartInMs: delayMs,
    });
    logger.writeLine(`[teharness] Fleet hub crashed unexpectedly; auto-restarting in ${delayMs}ms (attempt ${consecutiveCrashes}/${maxRestarts}, total restarts ${restartCount}).`);
    await new Promise((resolve) => {
      const t = setTimeout(() => { abortSleep = null; resolve(); }, delayMs);
      abortSleep = () => { clearTimeout(t); resolve(); };
    });
    if (stopSignal) break;
  }

  logger.close();
  // Keep the record only while it is still ours: a newer supervisor may already have replaced it.
  if (readPrivateJson(spec.recordFile)?.pid === process.pid) {
    record({ phase: 'exited', hubPid: lastHubPid, exitCode: lastCode ?? null, exitSignal: lastSignal ?? null, endedAt: new Date().toISOString() });
  }
  process.exitCode = Number.isInteger(lastCode) ? lastCode : (stopSignal ? 0 : 1);
}

const invokedDirectly = (() => {
  try { return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SUPERVISOR_SCRIPT); } catch { return false; }
})();
if (invokedDirectly) {
  main(process.argv.slice(2)).catch(() => { process.exitCode = 1; });
}
