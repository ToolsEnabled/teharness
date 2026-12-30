/**
 * remote-shell.mjs — run a lead's CLI on another computer over SSH.
 *
 * One rule for everything that crosses to the other side: every value is quoted for the remote
 * shell by `shellQuote`, and the whole command line travels as ONE argument after `--`:
 *
 *   ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ForwardAgent=no -x <target> -- '<command>'
 *
 * The remote wrapper owns a dedicated process session. stderr carries a launch receipt,
 * and the wrapper strips hub heartbeats so the CLI receives its usual JSON stream.
 *
 * BatchMode means ssh never prompts: a missing key or an unknown host key is an error, not a
 * question. Nothing here copies credentials to the other computer.
 */
import { randomBytes } from 'node:crypto';
import { DEFAULT_SENSITIVE_ENV_NAMES, RUN_OUTCOME, runProcess, scrubEnvForSubscriptionCli } from './safety-guard.mjs';
import { REMOTE_LEASE_WRAPPER, REMOTE_STOP_SCRIPT, validRemoteLease } from './remote-lease.mjs';
import { resourceReading } from './resource-admission.mjs';

export const SSH_CONNECT_TIMEOUT_SEC = 10;
export const REMOTE_PID_MARKER = 'TEHARNESS_REMOTE_PID=';
export const PROBE_SENTINEL = 'teharness-probe-v1';
export const REMOTE_CLI_BINS = Object.freeze(['claude', 'codex', 'grok', 'agy']);

const TARGET_RE = /^[A-Za-z0-9._@-]{1,255}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PATH_ENV_NAMES = new Set([
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GROK_HOME',
  'GEMINI_CLI_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
]);
const REMOTE_PATH_FALLBACK = 'PATH="$PATH:/usr/local/bin:$HOME/.local/bin"';

/**
 * Quote one value for the other computer's login shell (sh, bash, zsh, dash, fish).
 * No backslash is left inside the quotes: POSIX shells keep it literal there, but fish reads \' and \\
 * inside single quotes as escapes, so a value holding a backslash could close the quotes early and run
 * as a command. Outside quotes every one of these shells reads \\ as one backslash and \' as one quote.
 */
export function shellQuote(value) {
  const s = String(value ?? '');
  if (s.includes('\0')) throw new Error('A value sent to another computer cannot contain a NUL byte.');
  return `'${s.replace(/[\\']/g, (c) => (c === "'" ? `'\\''` : `'\\\\'`))}'`;
}

/** An SSH target is an alias from the user's ssh configuration or user@host: letters, digits, . _ - @. */
export function validateSshTarget(raw) {
  const target = typeof raw === 'string' ? raw.trim() : '';
  if (!target) return { ok: false, error: 'ssh_target_required', message: 'Enter an SSH target: an alias from your ssh configuration or user@host.' };
  if (target.startsWith('-')) return { ok: false, error: 'ssh_target_invalid', message: 'An SSH target cannot start with "-".' };
  if (!TARGET_RE.test(target)) return { ok: false, error: 'ssh_target_invalid', message: 'An SSH target may use only letters, digits, ".", "_", "-" and "@".' };
  if ((target.match(/@/g) || []).length > 1 || target.startsWith('@') || target.endsWith('@')) {
    return { ok: false, error: 'ssh_target_invalid', message: 'Write the SSH target as host, alias or user@host.' };
  }
  return { ok: true, target };
}

/**
 * A folder on the other computer as a shell word. "~" and "~/…" are relative to the remote home
 * (expanded by the remote shell through $HOME); everything else is quoted literally.
 */
export function remotePathWord(rawPath) {
  const p = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!p || p === '~') return '"$HOME"';
  if (p.startsWith('~/')) {
    const rest = p.slice(2);
    return rest ? `"$HOME"/${shellQuote(rest)}` : '"$HOME"';
  }
  return shellQuote(p);
}

/** ssh's own arguments. `command` is passed as a single argument and is never split locally. */
export function sshArgv(target, command) {
  const v = validateSshTarget(target);
  if (!v.ok) throw new Error(v.message);
  return [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SEC}`,
    '-o', 'ForwardAgent=no',
    '-o', 'StrictHostKeyChecking=yes',
    // Port forwards written in the user's ssh configuration are for their own sessions, not these.
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-x',
    v.target,
    '--',
    String(command),
  ];
}

/**
 * The one command line that runs the CLI on the other computer:
 *   cd -- <folder> && exec setsid --wait bash -c <wrapper> … env -u <key>… K=V… <cli> <args>…
 * `-u` removes the metered API keys a local launch also strips, so the remote CLI uses its own
 * sign-in. `env` sets only the variables the local launch sets explicitly (profile folders and
 * similar); the rest of the environment is the other computer's own.
 */
export function buildRemoteCliCommand({ cwd, env = {}, command, args = [], unsetEnv = DEFAULT_SENSITIVE_ENV_NAMES, token = randomBytes(16).toString('hex'), leaseSec = null, singleLineStdin = false }) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('A command is required.');
  const extraHomeUnsets = (env && Object.hasOwn(env, 'HOME'))
    ? ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'].filter((k) => !Object.hasOwn(env, k))
    : [];
  const singleStdinUnsets = singleLineStdin ? ['TEHARNESS_REMOTE_SINGLE_LINE_STDIN'] : [];
  const unset = [...new Set([...unsetEnv, ...extraHomeUnsets, ...singleStdinUnsets])].filter((n) => ENV_NAME_RE.test(n));
  const assigns = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`Invalid environment variable name: ${k}`);
    if (v === undefined || v === null) continue;
    const strVal = String(v);
    if (PATH_ENV_NAMES.has(k) && (strVal === '~' || strVal.startsWith('~/'))) {
      assigns.push(`${k}=${remotePathWord(strVal)}`);
    } else {
      assigns.push(shellQuote(`${k}=${strVal}`));
    }
  }
  const words = [
    'exec setsid --wait bash -c', shellQuote(REMOTE_LEASE_WRAPPER), 'teharness-lease', shellQuote(token), 'env',
    ...unset.flatMap((n) => ['-u', n]),
    ...assigns,
    shellQuote(command),
    ...args.map(shellQuote),
  ];
  const realHomeExport = env && Object.hasOwn(env, 'HOME') && !Object.hasOwn(env, 'TEHARNESS_REAL_HOME')
    ? ' && export TEHARNESS_REAL_HOME="$HOME"'
    : '';
  const leaseExport = Number.isFinite(Number(leaseSec)) && Number(leaseSec) > 0
    ? ` && export TEHARNESS_REMOTE_LEASE_SEC=${Math.round(Number(leaseSec))}`
    : '';
  const singleStdinExport = singleLineStdin
    ? ' && export TEHARNESS_REMOTE_SINGLE_LINE_STDIN=1'
    : '';
  return `${REMOTE_PATH_FALLBACK}${realHomeExport}${leaseExport}${singleStdinExport} && cd -- ${remotePathWord(cwd)} && ${words.join(' ')}`;
}

/** Reads the remote process id the command above prints on stderr. */
export function parseRemotePid(stderrText) {
  const m = String(stderrText || '').match(/TEHARNESS_REMOTE_PID=(\d{1,10})\b/);
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

/** Stop only a launch with a retained, exact session identity. */
export function buildRemoteStopCommand(identity) {
  if (!validRemoteLease(identity)) throw new Error('A verified remote lease identity is required.');
  return ['exec bash -c', shellQuote(REMOTE_STOP_SCRIPT), 'teharness-stop',
    ...[identity.pid, identity.startTime, identity.bootId, identity.command].map(shellQuote)].join(' ');
}

export async function stopRemoteLease({ sshTarget, sshCommand = 'ssh', identity, runImpl = runProcess, env }) {
  const result = { pid: identity?.pid || null, result: 'could-not-check', at: new Date().toISOString() };
  if (!validRemoteLease(identity)) return { ...result, result: 'identity-unknown' };
  try {
    const res = await runImpl(sshCommand, sshArgv(sshTarget, buildRemoteStopCommand(identity)), {
      env: env || scrubEnvForSubscriptionCli(process.env), timeoutMs: 20_000, maxOutputBytes: 4096,
    });
    const receipt = /^teharness-stop=(clean|left|not-ours|unverified)$/.exec(String(res.stdout || '').trim());
    if (res.outcome === RUN_OUTCOME.SUCCESS && receipt) result.result = receipt[1];
  } catch {
    // Keep the pending stop if the transport failed before providing proof.
  }
  return result;
}

// Linux reports guest time inside user/nice. The first eight counters therefore
// cover the complete interval once, with idle and I/O wait counted as non-busy.
// Read the aggregate row directly so even a pipefail shell on a many-core host
// never puts a short reader downstream of a producer writing all of /proc/stat.
const LINUX_CPU_PROBE = `LC_ALL=C awk '
  function sample(fields, line, n, i) {
    if ((getline line < "/proc/stat") <= 0) return 0
    close("/proc/stat")
    n = split(line, fields, " ")
    if (fields[1] != "cpu" || n < 9) return 0
    for (i = 2; i <= 9; i++) if (fields[i] !~ /^[0-9]+$/) return 0
    return 1
  }
  BEGIN {
    if (!sample(before) || system("sleep 0.25") != 0 || !sample(after)) exit
    for (i = 2; i <= 9; i++) {
      delta = after[i] - before[i]
      if (delta < 0) exit
      total += delta
      if (i != 5 && i != 6) busy += delta
    }
    if (total > 0) printf "cpuBusyPercent=%.6f\\n", 100 * busy / total
  }' 2>/dev/null || :`;

/** Read-only check of another computer: home folder, which CLIs exist, whether a folder exists. */
export function buildProbeCommand(folder) {
  const parts = [
    REMOTE_PATH_FALLBACK,
    `printf '%s\\n' ${shellQuote(PROBE_SENTINEL)}`,
    `printf 'home=%s\\n' "$HOME"`,
    `for c in ${REMOTE_CLI_BINS.join(' ')}; do if command -v "$c" >/dev/null 2>&1; then printf 'cli=%s\\n' "$c"; fi; done`,
  ];
  parts.push(
    LINUX_CPU_PROBE,
    `awk '/^MemAvailable: [ ]*[0-9]+ kB$/ {print "memAvailableKiB=" $2} /^MemTotal: [ ]*[0-9]+ kB$/ {print "memTotalKiB=" $2}' /proc/meminfo 2>/dev/null || :`,
    `awk 'NR==1 {print "load1m=" $1}' /proc/loadavg 2>/dev/null || :`,
    `cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null) && printf 'cores=%s\\n' "$cores" || :`,
  );
  if (typeof folder === 'string' && folder.trim()) {
    parts.push(`if [ -d ${remotePathWord(folder)} ]; then echo folder=yes; else echo folder=no; fi`);
  }
  parts.push(`printf 'end=%s\\n' ${shellQuote(PROBE_SENTINEL)}`);
  return parts.join('; ');
}

/** Parses the probe's answer. The answer must start and end with the sentinel, or nothing is claimed. */
export function parseProbeOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const start = lines.indexOf(PROBE_SENTINEL);
  const end = lines.indexOf(`end=${PROBE_SENTINEL}`);
  if (start < 0 || end < start) return { ok: false };
  const out = { ok: true, home: null, clis: Object.fromEntries(REMOTE_CLI_BINS.map((b) => [b, false])), folderExists: null };
  const values = new Map();
  for (const line of lines.slice(start + 1, end)) {
    const metric = /^(memAvailableKiB|memTotalKiB|load1m|cores|cpuBusyPercent)=(.*)$/.exec(line);
    if (metric) values.set(metric[1], values.has(metric[1]) ? null : metric[2]);
    if (line.startsWith('home=')) out.home = line.slice(5) || null;
    else if (line.startsWith('cli=')) {
      const b = line.slice(4);
      if (REMOTE_CLI_BINS.includes(b)) out.clis[b] = true;
    } else if (line === 'folder=yes') out.folderExists = true;
    else if (line === 'folder=no') out.folderExists = false;
  }
  const [available, total, load, cores] = ['memAvailableKiB', 'memTotalKiB', 'load1m', 'cores'].map((key) => values.get(key));
  if ([available, total, cores].every((value) => /^\d+$/.test(value)) && /^\d+(?:\.\d+)?$/.test(load)) {
    const busy = values.get('cpuBusyPercent');
    const cpuBusyPercent = /^\d+(?:\.\d+)?$/.test(busy) && Number(busy) <= 100 ? Number(busy) : undefined;
    out.resources = resourceReading(Number(available) * 1024, Number(total) * 1024, Number(load), Number(cores), cpuBusyPercent);
  }
  return out;
}
