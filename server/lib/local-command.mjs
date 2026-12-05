import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// npm cmd-shim templates. Match the complete forwarding script so a wrapper with
// extra arguments, conditions or environment setup is never run differently.
const npmHead = [
  '@echo off', 'goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b',
  ':start', 'setlocal', 'call :find_dp0',
].join('\n');
const nodeBody = [
  'if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"', ') else (',
  'set "_prog=node"', 'set pathext=%pathext:;.js;=;%', ')',
].join('\n');

function* windowsShim(shim, size) {
  if (size > 16384) return null;
  const source = yield ['readFile', shim, 'utf8'];
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const forward = lines.pop() || '';
  const header = lines.join('\n').toLowerCase();
  const dir = path.dirname(shim);
  if (header === npmHead + '\n' + nodeBody) {
    const target = /^endlocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%"\s+"%dp0%\\([^"%\r\n]+)"\s+%\*$/i.exec(forward);
    if (!target) return null;
    const script = path.resolve(dir, target[1]);
    const node = path.join(dir, 'node.exe');
    if (!(yield ['stat', script])?.isFile()) return null;
    const localNode = yield ['stat', node];
    return { executable: localNode?.isFile() ? node : process.execPath, prefix: [script] };
  }
  if (header !== npmHead && header !== '@echo off') return null;
  const target = /^"((?:%dp0%\\|%~dp0|[A-Z]:\\)[^"%\r\n]*\.exe)"\s+%\*$/i.exec(forward);
  if (!target) return null;
  const executable = path.resolve(dir, target[1].replace(/^%(?:dp0%\\|~dp0)/i, ''));
  return (yield ['stat', executable])?.isFile() ? { executable, prefix: [] } : null;
}

// Use the same resolution for discovery, version checks and real turns.
// User input is always passed as an argv array directly to the selected program.
function* lookup(command, env) {
  if (typeof command !== 'string' || !command) return null;
  const windows = process.platform === 'win32';
  const pathKey = windows ? Object.keys(env).find(k => k.toLowerCase() === 'path') : 'PATH';
  const absolute = path.isAbsolute(command);
  const bases = absolute ? [command] : (env[pathKey] || '').split(path.delimiter)
    .map(dir => windows ? dir.replace(/^"(.*)"$/, '$1') : dir)
    .filter(dir => dir && (!windows || path.isAbsolute(dir)))
    .map(dir => path.join(dir, command));
  const extensions = windows && !path.extname(command) ? ['.exe', '.com', '.cmd', '.bat'] : [''];
  for (const base of bases) {
    for (const ext of extensions) {
      const name = base + ext;
      try {
        const stat = yield ['stat', name];
        if (!stat?.isFile()) continue;
        if (!windows) {
          yield ['access', name, fs.constants.X_OK];
        } else if (/\.(cmd|bat)$/i.test(name)) {
          return yield* windowsShim(name, stat.size);
        } else if (!/\.(exe|com)$/i.test(name)) {
          continue;
        }
        return { executable: name, prefix: [] };
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) throw err;
      }
    }
  }
  return null;
}

export function resolveLocalCommand(command, env = process.env) {
  const search = lookup(command, env);
  let step = search.next();
  while (!step.done) {
    const [op, name, arg] = step.value;
    let value;
    try {
      value = op === 'stat' ? fs.statSync(name, { throwIfNoEntry: false }) : fs[op + 'Sync'](name, arg);
    } catch (err) { step = search.throw(err); continue; }
    step = search.next(value);
  }
  return step.value;
}

// The probe supplies bounded asynchronous filesystem reads. Keep discovery and
// execution on the same ordered lookup, including validation of complete shims.
export async function resolveLocalCommandAsync(command, env, read) {
  const search = lookup(command, env);
  let step = search.next();
  while (!step.done) {
    let value;
    try { value = await read(...step.value); }
    catch (err) { step = search.throw(err); continue; }
    step = search.next(value);
  }
  return step.value;
}

export function spawnLocalCommand(command, args, options) {
  if (process.platform !== 'win32') return spawn(command, args, options);
  const launch = resolveLocalCommand(command, options.env);
  if (!launch) throw Object.assign(new Error('No native executable or supported npm launcher for ' + command), { code: 'ENOENT' });
  return spawn(launch.executable, [...launch.prefix, ...args], { ...options, shell: false, windowsHide: true });
}
