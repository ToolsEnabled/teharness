/**
 * lead-openshell.mjs — Generic per-lead OpenShell container lifecycle & exec wrapper.
 *
 * Isolates ONLY the specific lead that enables `/open-shell` into its own dedicated
 * OpenShell sandbox (`teharness-lead-<sanitized>`), leaving all sibling leads untouched
 * and preserving conversation history and session continuity.
 *
 * Strictly generic (zero personal names, emails, paths, or host IPs).
 */
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const OPENSHELL_DEFAULT_WORKDIR = '/sandbox/work';
// NVIDIA OpenShell 0.1.2 enforces a hard 19-character maximum sandbox name length (`[a-z0-9-]`).
export const OPENSHELL_MAX_NAME_LEN = 19;
export const OPENSHELL_NAME_PREFIX = 'teh-';

const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function sanitizeSandboxName(leadId) {
  const raw = String(leadId || '').trim().toLowerCase();
  const stripped = raw.startsWith(OPENSHELL_NAME_PREFIX)
    ? raw.slice(OPENSHELL_NAME_PREFIX.length)
    : (raw.startsWith('teharness-lead-') ? raw.slice('teharness-lead-'.length) : raw);
  const cleaned = stripped
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const suffix = cleaned || 'default';
  const maxBody = OPENSHELL_MAX_NAME_LEN - OPENSHELL_NAME_PREFIX.length; // 15 chars
  if (suffix.length <= maxBody) {
    return `${OPENSHELL_NAME_PREFIX}${suffix}`;
  }
  const hash6 = crypto.createHash('sha256').update(raw || suffix).digest('hex').slice(0, 6);
  const head = suffix.slice(0, Math.max(1, maxBody - 7)).replace(/-+$/g, '') || 'l';
  return `${OPENSHELL_NAME_PREFIX}${head}-${hash6}`.slice(0, OPENSHELL_MAX_NAME_LEN).replace(/-+$/g, '');
}

export function sanitizeWorkdir(workdir) {
  const raw = typeof workdir === 'string' ? workdir.trim() : '';
  if (!raw || !raw.startsWith('/')) return OPENSHELL_DEFAULT_WORKDIR;
  if (/[\0\r\n]/.test(raw)) return OPENSHELL_DEFAULT_WORKDIR;
  return raw;
}

export function shellQuote(value) {
  const str = String(value ?? '');
  if (!str) return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(str)) return str;
  return `'${str.replace(/'/g, "'\\''")}'`;
}

function buildTransportLaunch(bin, args, { sshTarget = null, sshCommand = 'ssh' } = {}) {
  const target = typeof sshTarget === 'string' ? sshTarget.trim() : '';
  if (!target) {
    return { command: bin, args: [...args] };
  }
  const remoteLine = [bin, ...args].map(shellQuote).join(' ');
  return {
    command: sshCommand || 'ssh',
    args: [
      '-n',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      target,
      remoteLine,
    ],
  };
}

export function defaultExecImpl(command, args, { timeoutMs = 30_000, env = process.env, cwd = undefined } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child?.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child?.kill('SIGKILL'); } catch {} }, 1500).unref?.();
      finish({
        ok: false,
        exitCode: 124,
        stdout,
        stderr: `${stderr}\nCommand timed out after ${Math.round(timeoutMs / 1000)}s`.trim(),
        timedOut: true,
        error: `Timed out after ${Math.round(timeoutMs / 1000)}s`,
      });
    }, Math.max(1000, Number(timeoutMs) || 30_000));
    timer.unref?.();

    try {
      // CRITICAL: always close stdin (`ignore`) — openshell sandbox exec --no-tty waits for stdin EOF otherwise.
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({
        ok: false,
        exitCode: 127,
        stdout: '',
        stderr: err?.message || String(err),
        timedOut: false,
        error: err?.message || String(err),
      });
      return;
    }

    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: err?.code === 'ENOENT' ? 127 : 1,
        stdout,
        stderr: stderr || err?.message || String(err),
        timedOut: false,
        error: err?.message || String(err),
      });
    });
    child.on('close', (code) => {
      const exitCode = typeof code === 'number' ? code : 1;
      finish({
        ok: exitCode === 0 && !timedOut,
        exitCode,
        stdout,
        stderr,
        timedOut,
        error: exitCode === 0 ? null : (stderr || stdout || `Exited with code ${exitCode}`).trim().slice(0, 400),
      });
    });
  });
}

function parseSandboxPhase(output) {
  const txt = String(output || '').trim();
  if (!txt) return null;
  try {
    const parsed = JSON.parse(txt);
    const phase = parsed?.phase || parsed?.status?.phase || parsed?.state || parsed?.sandbox?.phase || null;
    if (typeof phase === 'string' && phase.trim()) return phase.trim();
  } catch {}
  const m = txt.match(/\bPhase:\s*([A-Za-z0-9_-]+)/i) || txt.match(/"phase"\s*:\s*"([^"]+)"/i);
  return m ? m[1].trim() : null;
}

export async function probeOpenShell({
  sshTarget = null,
  sshCommand = 'ssh',
  openshellBin = 'openshell',
  execImpl = defaultExecImpl,
  timeoutMs = 10_000,
} = {}) {
  const host = typeof sshTarget === 'string' && sshTarget.trim() ? sshTarget.trim() : 'local';
  const verLaunch = buildTransportLaunch(openshellBin, ['--version'], { sshTarget, sshCommand });
  const verRes = await execImpl(verLaunch.command, verLaunch.args, { timeoutMs });
  if (!verRes?.ok) {
    return {
      available: false,
      connected: false,
      version: null,
      host,
      detail: 'openshell CLI unavailable',
      error: verRes?.error || verRes?.stderr || 'openshell not found',
    };
  }
  const verText = `${verRes.stdout || ''} ${verRes.stderr || ''}`.trim();
  const verMatch = verText.match(/(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)/);
  const version = verMatch ? verMatch[1] : verText.slice(0, 40);

  const statusLaunch = buildTransportLaunch(openshellBin, ['status', '--color', 'never'], { sshTarget, sshCommand });
  const statusRes = await execImpl(statusLaunch.command, statusLaunch.args, { timeoutMs });
  const statusText = `${statusRes?.stdout || ''}\n${statusRes?.stderr || ''}`.trim();
  const connected = Boolean(statusRes?.ok) && !/\b(disconnected|offline|not running|unreachable|failed)\b/i.test(statusText);

  return {
    available: connected,
    connected,
    version,
    host,
    detail: connected
      ? `openshell ${version} · gateway connected (${host})`
      : `openshell ${version} · gateway unavailable (${statusText.split(/\r?\n/)[0] || 'not connected'})`,
    error: connected ? null : (statusRes?.error || statusText.slice(0, 240) || 'OpenShell gateway not connected'),
  };
}

export async function ensureLeadOpenShell({
  leadId,
  sandbox = null,
  cwd = null,
  sshTarget = null,
  sshCommand = 'ssh',
  openshellBin = 'openshell',
  workdir = OPENSHELL_DEFAULT_WORKDIR,
  execImpl = defaultExecImpl,
  timeoutMs = 45_000,
  readyRetries = 6,
  readyDelayMs = 400,
} = {}) {
  const sandboxName = sanitizeSandboxName(sandbox || leadId);
  const cleanWorkdir = sanitizeWorkdir(workdir);
  const host = typeof sshTarget === 'string' && sshTarget.trim() ? sshTarget.trim() : 'local';
  const runOs = (osArgs, tMs = timeoutMs) => {
    const launch = buildTransportLaunch(openshellBin, osArgs, { sshTarget, sshCommand });
    return execImpl(launch.command, launch.args, { timeoutMs: tMs });
  };

  let reused = false;
  let phase = null;
  const getRes = await runOs(['sandbox', 'get', sandboxName, '-o', 'json', '--color', 'never'], Math.min(timeoutMs, 15_000));
  if (getRes?.ok) {
    reused = true;
    phase = parseSandboxPhase(getRes.stdout);
    if (phase && /^(stopped|exited|paused|inactive)$/i.test(phase)) {
      const startRes = await runOs(['sandbox', 'start', sandboxName, '--color', 'never'], timeoutMs);
      if (!startRes?.ok) {
        return {
          ok: false,
          enabled: false,
          sandbox: sandboxName,
          host,
          error: `Failed to start existing OpenShell sandbox "${sandboxName}": ${startRes?.error || startRes?.stderr || 'unknown error'}`,
        };
      }
      phase = parseSandboxPhase(startRes.stdout) || null;
    }
  } else {
    const createRes = await runOs(['sandbox', 'create', '--name', sandboxName, '--detach', '--color', 'never'], timeoutMs);
    const combinedCreate = `${createRes?.stdout || ''}\n${createRes?.stderr || ''}`;
    if (!createRes?.ok && !/already exists/i.test(combinedCreate)) {
      return {
        ok: false,
        enabled: false,
        sandbox: sandboxName,
        host,
        error: `Failed to create OpenShell sandbox "${sandboxName}": ${createRes?.error || createRes?.stderr || 'unknown error'}`,
      };
    }
    if (/already exists/i.test(combinedCreate)) reused = true;
    phase = parseSandboxPhase(createRes?.stdout);
  }

  let isReady = Boolean(phase && /^(ready|running)$/i.test(phase));
  const attempts = Math.max(1, Number(readyRetries) || 1);
  for (let i = 0; !isReady && i < attempts; i += 1) {
    const check = await runOs(['sandbox', 'get', sandboxName, '-o', 'json', '--color', 'never'], Math.min(timeoutMs, 12_000));
    phase = parseSandboxPhase(check?.stdout);
    if (check?.ok && (!phase || /^(ready|running)$/i.test(phase))) {
      isReady = true;
      break;
    }
    if (phase && /^(failed|error|terminated)$/i.test(phase)) {
      return {
        ok: false,
        enabled: false,
        sandbox: sandboxName,
        host,
        error: `OpenShell sandbox "${sandboxName}" entered phase "${phase}".`,
      };
    }
    if (i + 1 < attempts && readyDelayMs > 0) {
      await new Promise((r) => setTimeout(r, readyDelayMs));
    }
  }

  if (!isReady) {
    return {
      ok: false,
      enabled: false,
      sandbox: sandboxName,
      host,
      error: `OpenShell sandbox "${sandboxName}" did not reach Ready phase (last phase: ${phase || 'unknown'}).`,
    };
  }

  // Default ubuntu:24.04 sandbox image only has `/sandbox`; create `/sandbox/work` once before using `--workdir`.
  const mkdirRes = await runOs(
    ['sandbox', 'exec', '--name', sandboxName, '--no-tty', '--color', 'never', '--', '/bin/sh', '-c', `mkdir -p ${shellQuote(cleanWorkdir)}`],
    Math.min(timeoutMs, 15_000),
  );
  if (!mkdirRes?.ok) {
    return {
      ok: false,
      enabled: false,
      sandbox: sandboxName,
      host,
      error: `OpenShell sandbox "${sandboxName}" failed workdir init (${cleanWorkdir}): ${mkdirRes?.error || mkdirRes?.stderr || 'exec failed'}`,
    };
  }

  return {
    ok: true,
    enabled: true,
    sandbox: sandboxName,
    workdir: cleanWorkdir,
    host,
    sshTarget: typeof sshTarget === 'string' && sshTarget.trim() ? sshTarget.trim() : null,
    reused,
    sourceCwd: typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null,
    createdAt: new Date().toISOString(),
  };
}

export async function stopLeadOpenShell({
  sandbox,
  sshTarget = null,
  sshCommand = 'ssh',
  openshellBin = 'openshell',
  deleteSandbox = false,
  execImpl = defaultExecImpl,
  timeoutMs = 30_000,
} = {}) {
  const sandboxName = sanitizeSandboxName(sandbox);
  const subcmd = deleteSandbox ? 'delete' : 'stop';
  const launch = buildTransportLaunch(openshellBin, ['sandbox', subcmd, sandboxName, '--color', 'never'], {
    sshTarget,
    sshCommand,
  });
  const res = await execImpl(launch.command, launch.args, { timeoutMs });
  const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`.trim();
  const benignMissing = /not found|no such sandbox|already stopped|does not exist/i.test(combined);
  if (!res?.ok && !benignMissing) {
    return {
      ok: false,
      sandbox: sandboxName,
      deleted: false,
      stopped: false,
      error: res?.error || combined.slice(0, 300) || `openshell sandbox ${subcmd} failed`,
    };
  }
  return {
    ok: true,
    sandbox: sandboxName,
    deleted: Boolean(deleteSandbox),
    stopped: !deleteSandbox,
    detail: benignMissing ? `Sandbox "${sandboxName}" already absent/stopped.` : `Sandbox "${sandboxName}" ${deleteSandbox ? 'deleted' : 'stopped'}.`,
  };
}

export function buildOpenShellExecArgs({
  sandbox,
  workdir = OPENSHELL_DEFAULT_WORKDIR,
  command,
  args = [],
  env = null,
  timeoutSec = null,
  sshTarget = null,
  sshCommand = 'ssh',
  openshellBin = 'openshell',
  noLoginShell = false,
} = {}) {
  const sandboxName = sanitizeSandboxName(sandbox);
  const cmd = typeof command === 'string' && command.trim() ? command.trim() : '/bin/sh';
  const cleanWorkdir = workdir ? sanitizeWorkdir(workdir) : null;
  const osArgs = ['sandbox', 'exec', '--name', sandboxName, '--no-tty'];
  if (cleanWorkdir) {
    osArgs.push('--workdir', cleanWorkdir);
  }
  if (Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0) {
    osArgs.push('--timeout', String(Math.max(1, Math.round(Number(timeoutSec)))));
  }
  if (noLoginShell) {
    osArgs.push('--no-login-shell');
  }
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (!SAFE_ENV_KEY_RE.test(k) || v === undefined || v === null) continue;
      osArgs.push('--env', `${k}=${String(v)}`);
    }
  }
  osArgs.push('--color', 'never', '--', cmd, ...(Array.isArray(args) ? args.map(String) : []));
  const launch = buildTransportLaunch(openshellBin, osArgs, { sshTarget, sshCommand });
  return {
    command: launch.command,
    args: launch.args,
    sandbox: sandboxName,
    workdir: cleanWorkdir || OPENSHELL_DEFAULT_WORKDIR,
    sshTarget: typeof sshTarget === 'string' && sshTarget.trim() ? sshTarget.trim() : null,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
}

export function normalizeLeadOpenShell(raw) {
  if (!raw || typeof raw !== 'object' || !raw.enabled || !raw.sandbox) return null;
  return {
    enabled: true,
    sandbox: sanitizeSandboxName(raw.sandbox),
    workdir: sanitizeWorkdir(raw.workdir),
    host: typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : 'local',
    sshTarget: typeof raw.sshTarget === 'string' && raw.sshTarget.trim() ? raw.sshTarget.trim() : null,
    ...(raw.wrapCli === true ? { wrapCli: true } : {}),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export function parseOpenShellArgs(rawArg = '') {
  const s = String(rawArg || '').trim().toLowerCase();
  if (!s || s === 'on' || s === 'enable' || s === 'start') {
    return { ok: true, action: 'confirm', mode: 'enable', deleteSandbox: false };
  }
  if (s === 'status' || s === 'info') {
    return { ok: true, action: 'status' };
  }
  if (s === 'off' || s === 'exit' || s === 'disable' || s === 'stop') {
    return { ok: true, action: 'confirm', mode: 'disable', deleteSandbox: false };
  }
  if (s === 'delete' || s === 'destroy' || s === 'off --delete' || s === 'exit --delete') {
    return { ok: true, action: 'confirm', mode: 'disable', deleteSandbox: true };
  }
  return {
    ok: false,
    error: 'Usage: /open-shell [status | off | exit | delete] (bare opens the per-lead OpenShell confirm dialog)',
  };
}

export function buildOpenShellPromptHint(openShell) {
  const cfg = normalizeLeadOpenShell(openShell);
  if (!cfg) return '';
  return [
    `OpenShell Sandbox Active (this lead only): container "${cfg.sandbox}" (host: ${cfg.host}, workdir: ${cfg.workdir}).`,
    `Run shell commands inside this isolated OpenShell container (openshell sandbox exec --name ${cfg.sandbox} --no-tty --workdir ${cfg.workdir} --color never -- ... with stdin closed). Sibling leads remain outside this container.`,
  ].join('\n');
}
