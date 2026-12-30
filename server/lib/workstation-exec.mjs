// Direct 0-LLM-token shell execution for `workstation_run` and `kind=exec`.
//
// Runs a single shell command directly on the target designated workstation without
// spawning an AI CLI worker, creating a DAG node, or consuming model tokens:
//   - local:         /bin/sh -c <cmd> (POSIX) or cmd.exe /d /s /c <cmd> (Windows)
//   - ssh:           ssh -T -o BatchMode=yes ... <target> -- 'cd -- <folder> && /bin/sh -c <cmd>'
//   - connect-relay: Connect Host POST /teharness/v1/exec (sealed relay bridge)
//
// Never falls back silently to an AI worker. If a peer lacks direct exec transport,
// callers receive an explicit `direct_exec_unavailable` refusal so they can choose
// `workstation_task` intentionally or use the workspace Mirror Repo locally.

import { spawn } from 'node:child_process';
import { DEFAULT_SENSITIVE_ENV_NAMES, scrubSecrets } from './safety-guard.mjs';
import { remotePathWord, shellQuote, sshArgv } from './remote-shell.mjs';

export const EXEC_MAX_OUTPUT_CHARS = 16_000;
export const EXEC_MAX_BUFFER_BYTES = 64 * 1024;
export const EXEC_DEFAULT_TIMEOUT_SEC = 120;
export const EXEC_MAX_TIMEOUT_SEC = 300;
export const EXEC_MAX_COMMAND_CHARS = 32_768;

const EXTRA_STRIPPED_ENV = Object.freeze([
  'TEHARNESS_RUN_TOKEN',
  'TEHARNESS_OPERATOR_TOKEN',
  'TEHARNESS_HUB_TOKEN',
  'TEHARNESS_HUB_AUTHORIZATION',
  'TEHARNESS_BRIDGE_TOKEN',
  'TEHARNESS_MIRROR_TOKEN',
]);

export function clampExecTimeoutSec(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return EXEC_DEFAULT_TIMEOUT_SEC;
  return Math.min(EXEC_MAX_TIMEOUT_SEC, Math.max(1, Math.round(n)));
}

export function buildDirectExecEnv(baseEnv = process.env) {
  const out = { ...(baseEnv || {}) };
  for (const name of DEFAULT_SENSITIVE_ENV_NAMES) delete out[name];
  for (const name of EXTRA_STRIPPED_ENV) delete out[name];
  return out;
}

function finalizeStream(chunks, limitChars = EXEC_MAX_OUTPUT_CHARS) {
  const raw = scrubSecrets(Buffer.concat(chunks).toString('utf8'));
  if (raw.length <= limitChars) return { text: raw, truncated: false };
  return { text: raw.slice(0, limitChars), truncated: true };
}

function runChildBounded({
  cmd,
  args,
  cwd,
  env,
  timeoutSec,
  transport,
  spawnImpl = spawn,
}) {
  const started = Date.now();
  const limitMs = clampExecTimeoutSec(timeoutSec) * 1000;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cmd, args, {
        ...(cwd ? { cwd } : {}),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return resolve({
        ok: false,
        error: 'exec_spawn_failed',
        message: scrubSecrets(String(err?.message || 'Failed to spawn command.')),
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: false,
        elapsedMs: Date.now() - started,
        transport,
        directExec: true,
        llmTokens: 0,
      });
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let bufferTruncated = false;
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(payload);
    };

    const collect = (chunks, getBytes, setBytes) => (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const room = EXEC_MAX_BUFFER_BYTES - getBytes();
      if (room <= 0) {
        bufferTruncated = true;
        return;
      }
      if (buf.length > room) {
        chunks.push(buf.subarray(0, room));
        setBytes(EXEC_MAX_BUFFER_BYTES);
        bufferTruncated = true;
      } else {
        chunks.push(buf);
        setBytes(getBytes() + buf.length);
      }
    };

    child.stdout?.on('data', collect(stdoutChunks, () => stdoutBytes, (v) => { stdoutBytes = v; }));
    child.stderr?.on('data', collect(stderrChunks, () => stderrBytes, (v) => { stderrBytes = v; }));

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 2000);
      killTimer.unref?.();
    }, limitMs);
    timeoutTimer.unref?.();

    child.on('error', (err) => {
      const out = finalizeStream(stdoutChunks);
      const errOut = finalizeStream(stderrChunks);
      finish({
        ok: false,
        error: 'exec_spawn_failed',
        message: scrubSecrets(String(err?.message || 'Command failed to start.')),
        exitCode: null,
        signal: null,
        stdout: out.text,
        stderr: errOut.text,
        truncated: bufferTruncated || out.truncated || errOut.truncated,
        timedOut,
        elapsedMs: Date.now() - started,
        transport,
        directExec: true,
        llmTokens: 0,
      });
    });

    child.on('close', (code, signal) => {
      const out = finalizeStream(stdoutChunks);
      const errOut = finalizeStream(stderrChunks);
      finish({
        ok: true,
        exitCode: typeof code === 'number' ? code : (timedOut ? 124 : null),
        signal: signal || null,
        stdout: out.text,
        stderr: errOut.text,
        truncated: bufferTruncated || out.truncated || errOut.truncated,
        timedOut,
        elapsedMs: Date.now() - started,
        transport,
        directExec: true,
        llmTokens: 0,
      });
    });
  });
}

export async function execLocalCommand({
  command,
  cwd,
  platform = process.platform,
  timeoutSec = EXEC_DEFAULT_TIMEOUT_SEC,
  env = process.env,
  spawnImpl = spawn,
} = {}) {
  const isWin = String(platform || '').startsWith('win');
  const cmd = isWin ? (env?.ComSpec || 'cmd.exe') : '/bin/sh';
  const args = isWin ? ['/d', '/s', '/c', String(command)] : ['-c', String(command)];
  return runChildBounded({
    cmd,
    args,
    cwd,
    env: buildDirectExecEnv(env),
    timeoutSec,
    transport: 'local',
    spawnImpl,
  });
}

export async function execSshCommand({
  sshTarget,
  command,
  folder = '~',
  timeoutSec = EXEC_DEFAULT_TIMEOUT_SEC,
  env = process.env,
  spawnImpl = spawn,
} = {}) {
  const remoteCmd = `cd -- ${remotePathWord(folder || '~')} && /bin/sh -c ${shellQuote(String(command))}`;
  let args;
  try {
    args = sshArgv(sshTarget, remoteCmd);
  } catch (err) {
    return {
      ok: false,
      error: 'ssh_target_invalid',
      message: String(err?.message || 'Invalid SSH target.'),
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      timedOut: false,
      elapsedMs: 0,
      transport: 'ssh',
      directExec: true,
      llmTokens: 0,
    };
  }
  return runChildBounded({
    cmd: 'ssh',
    args,
    cwd: undefined,
    env: buildDirectExecEnv(env),
    timeoutSec,
    transport: 'ssh',
    spawnImpl,
  });
}

export async function execConnectRelayCommand({
  connectHost,
  relayPairId,
  command,
  folder,
  platform = 'linux',
  timeoutSec = EXEC_DEFAULT_TIMEOUT_SEC,
  executionEnv = 'native',
  mirrorRef = null,
} = {}) {
  if (!connectHost || typeof connectHost.exec !== 'function' || !relayPairId) {
    return {
      ok: false,
      error: 'direct_exec_unavailable',
      message: 'Connect relay host is not available for this computer.',
      transport: 'connect-relay',
      directExec: true,
      llmTokens: 0,
    };
  }
  const useLinuxVm = executionEnv === 'linux-vm';
  const isWin = !useLinuxVm && String(platform || '').startsWith('win');
  const argv = isWin ? ['cmd.exe', '/d', '/s', '/c', String(command)] : ['/bin/sh', '-c', String(command)];
  const started = Date.now();
  try {
    const reply = await connectHost.exec(relayPairId, {
      argv,
      ...(folder ? { cwd: folder } : {}),
      timeoutSec: clampExecTimeoutSec(timeoutSec),
      ...(useLinuxVm ? { executionEnv: 'linux-vm' } : {}),
      ...(mirrorRef && typeof mirrorRef === 'object' ? { mirrorRef } : {}),
    });
    const val = reply?.value || {};
    if (reply?.status !== 200) {
      return {
        ok: false,
        error: val.error || 'connect_exec_refused',
        message: scrubSecrets(val.message || val.error || `Remote computer refused direct exec (HTTP ${reply?.status || 0}).`),
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: false,
        elapsedMs: Date.now() - started,
        transport: 'connect-relay',
        directExec: true,
        llmTokens: 0,
      };
    }
    const rawOut = scrubSecrets(String(val.stdout || ''));
    const rawErr = scrubSecrets(String(val.stderr || ''));
    const outTrunc = rawOut.length > EXEC_MAX_OUTPUT_CHARS;
    const errTrunc = rawErr.length > EXEC_MAX_OUTPUT_CHARS;
    return {
      ok: true,
      exitCode: typeof val.code === 'number' ? val.code : (val.timedOut ? 124 : null),
      signal: val.signal || null,
      stdout: outTrunc ? rawOut.slice(0, EXEC_MAX_OUTPUT_CHARS) : rawOut,
      stderr: errTrunc ? rawErr.slice(0, EXEC_MAX_OUTPUT_CHARS) : rawErr,
      truncated: Boolean(val.truncated || outTrunc || errTrunc),
      timedOut: Boolean(val.timedOut),
      elapsedMs: typeof val.elapsedMs === 'number' ? val.elapsedMs : (Date.now() - started),
      transport: 'connect-relay',
      directExec: true,
      llmTokens: 0,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.code || 'connect_exec_failed',
      message: scrubSecrets(String(err?.message || 'Direct exec over Connect relay failed.')),
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      timedOut: false,
      elapsedMs: Date.now() - started,
      transport: 'connect-relay',
      directExec: true,
      llmTokens: 0,
    };
  }
}

/**
 * Direct 0-LLM-token shell execution through the authenticated ToolsEnabled Connect
 * device broker (`op: 'work', method: 'exec'`). Supports both native peer execution and
 * `executionEnv: 'linux-vm'` + `mirrorRef` ext4 worktree execution on Windows/macOS peers.
 * Fails closed with `direct_exec_unavailable` if the peer runtime predates `exec`.
 */
export async function execConnectBrokerCommand({
  brokerCall,
  pairId,
  command,
  folder,
  timeoutSec = EXEC_DEFAULT_TIMEOUT_SEC,
  executionEnv = 'native',
  mirrorRef = null,
} = {}) {
  if (typeof brokerCall !== 'function' || !pairId) {
    return {
      ok: false,
      error: 'direct_exec_unavailable',
      message: 'Connect device broker is not available for this computer.',
      transport: 'connect-broker',
      directExec: true,
      llmTokens: 0,
    };
  }
  const started = Date.now();
  const clampedTimeout = clampExecTimeoutSec(timeoutSec);
  try {
    const val = await brokerCall({
      op: 'work',
      pairId,
      timeoutMs: Math.min(120_000, (clampedTimeout + 5) * 1000),
      params: {
        method: 'exec',
        args: {
          command: String(command),
          ...(folder ? { cwd: folder } : {}),
          timeoutSec: clampedTimeout,
          ...(executionEnv === 'linux-vm' ? { executionEnv: 'linux-vm' } : {}),
          ...(mirrorRef && typeof mirrorRef === 'object' ? { mirrorRef } : {}),
        },
      },
    });
    if (!val || typeof val !== 'object' || val.ok === false) {
      const errCode = String(val?.error || 'connect_exec_failed');
      const mapped = errCode === 'work_request_invalid' || errCode === 'op_unsupported'
        ? 'direct_exec_unavailable'
        : errCode;
      return {
        ok: false,
        error: mapped,
        message: scrubSecrets(String(val?.message || mapped)),
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: false,
        elapsedMs: Date.now() - started,
        transport: 'connect-broker',
        directExec: true,
        llmTokens: 0,
      };
    }
    const rawOut = scrubSecrets(String(val.stdout || ''));
    const rawErr = scrubSecrets(String(val.stderr || ''));
    const outTrunc = rawOut.length > EXEC_MAX_OUTPUT_CHARS;
    const errTrunc = rawErr.length > EXEC_MAX_OUTPUT_CHARS;
    return {
      ok: true,
      exitCode: typeof val.exitCode === 'number' ? val.exitCode : (typeof val.code === 'number' ? val.code : (val.timedOut ? 124 : null)),
      signal: val.signal || null,
      stdout: outTrunc ? rawOut.slice(0, EXEC_MAX_OUTPUT_CHARS) : rawOut,
      stderr: errTrunc ? rawErr.slice(0, EXEC_MAX_OUTPUT_CHARS) : rawErr,
      truncated: Boolean(val.truncated || outTrunc || errTrunc),
      timedOut: Boolean(val.timedOut),
      elapsedMs: typeof val.elapsedMs === 'number' ? val.elapsedMs : (Date.now() - started),
      transport: val.executionEnv === 'linux-vm' ? 'connect-linux-vm' : 'connect-broker',
      executionEnv: val.executionEnv || executionEnv || 'native',
      ...(val.worktreeRunId ? { worktreeRunId: val.worktreeRunId } : {}),
      directExec: true,
      llmTokens: 0,
    };
  } catch (err) {
    const code = String(err?.code || 'connect_exec_failed');
    const mapped = (code === 'work_request_invalid' || code === 'op_unsupported')
      ? 'direct_exec_unavailable'
      : code;
    return {
      ok: false,
      error: mapped,
      message: scrubSecrets(String(err?.message || 'Direct exec over Connect broker failed.')),
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      timedOut: false,
      elapsedMs: Date.now() - started,
      transport: 'connect-broker',
      directExec: true,
      llmTokens: 0,
    };
  }
}

function squashHost(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * If a Connect peer (e.g. `pair-...` for a Linux desktop) matches an attached online SSH
 * computer in the same workspace by roster row, deduplicated alias, or host name, return
 * that SSH computer so direct exec can run immediately in 0 LLM tokens over SSH without
 * spawning an AI worker.
 */
export function findMatchingSshComputer(targetRow, roster = [], sshComputers = []) {
  if (!targetRow || targetRow.kind !== 'connect') return null;
  const targetKey = squashHost(targetRow.name);
  const aliasKeys = new Set(
    [...(targetRow.aliases || [])]
      .map((a) => String(a || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const aliasSquashed = new Set(
    [...(targetRow.aliases || [])]
      .map(squashHost)
      .filter((k) => k.length >= 3),
  );

  // 1) Explicit online SSH row still present in roster
  const rosterSsh = (roster || []).filter((r) => r && r.kind === 'ssh' && r.workTarget && r.online);
  if (targetKey && targetKey.length >= 3) {
    for (const row of rosterSsh) {
      const keys = [row.name, row.id, ...(row.aliases || [])].map(squashHost).filter(Boolean);
      if (keys.includes(targetKey)) {
        const comp = (sshComputers || []).find((c) => c && c.id === row.id && c.sshTarget);
        if (comp) return { row, comp, matchedByAlias: false };
      }
    }
  }

  // 2) Deduplicated SSH peer: workstationRoster() merges an online SSH peer into the Connect
  //    row's aliases (preserving SSH computer id & sshTarget). Match directly against eligible
  //    reachable SSH peers so direct exec still works after roster deduplication.
  const eligibleSsh = (sshComputers || [])
    .filter((c) => c && c.sshTarget && c.allowWorkers !== false && c.probe?.reachable !== false)
    .sort((a, b) => Number(b.probe?.reachable === true) - Number(a.probe?.reachable === true));

  for (const comp of eligibleSsh) {
    const idLow = String(comp.id || '').trim().toLowerCase();
    const tgtLow = String(comp.sshTarget || '').trim().toLowerCase();
    const matchedByAlias = Boolean(
      (idLow && aliasKeys.has(idLow))
      || (tgtLow && aliasKeys.has(tgtLow)),
    );
    const compKeys = [comp.name, comp.id, comp.sshTarget].map(squashHost).filter(Boolean);
    const matchedByName = Boolean(
      (targetKey && targetKey.length >= 3 && compKeys.includes(targetKey))
      || compKeys.some((k) => aliasSquashed.has(k)),
    );
    if (matchedByAlias || matchedByName) {
      return {
        row: {
          id: comp.id,
          name: comp.name || targetRow.name || comp.id,
          folder: targetRow.folder || comp.folder || comp.probe?.home || '~',
        },
        comp,
        matchedByAlias,
      };
    }
  }
  return null;
}

export function formatDirectExecOutput(result) {
  if (!result || typeof result !== 'object') return 'Direct execution returned no output.';
  const exitPart = result.timedOut
    ? `Exit code: ${result.exitCode ?? 124} (timed out after ${result.elapsedMs ?? 0} ms)`
    : `Exit code: ${result.exitCode ?? 'null'}${result.signal ? ` (signal ${result.signal})` : ''}`;
  const metaBits = [
    result.computerName || result.computerId || null,
    result.transport || null,
    typeof result.elapsedMs === 'number' ? `${result.elapsedMs}ms` : null,
    'direct exec · 0 LLM tokens',
  ].filter(Boolean);
  const lines = [
    `${exitPart} [${metaBits.join(' · ')}]`,
    '',
    'stdout:',
    '```text',
    String(result.stdout || ''),
    '```',
  ];
  if (result.stderr) {
    lines.push('', 'stderr:', '```text', String(result.stderr), '```');
  }
  if (result.truncated) {
    lines.push('', '(output truncated to safety limit)');
  }
  return lines.join('\n');
}