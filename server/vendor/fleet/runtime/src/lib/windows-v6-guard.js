'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const helper = path.resolve(__dirname, '../../tools/windows-v6-guard.ps1');
function request(spec) {
  if (process.platform !== 'win32') throw new Error('Windows guard requires native Windows');
  const child = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper], {
      input: JSON.stringify({ ...spec, runtimeSource: process.execPath }), encoding: 'utf8', windowsHide: true, timeout: 55000, maxBuffer: 1024 * 1024,
    });
  if (child.error || child.status !== 0) throw new Error(`native guard helper exit=${child.status}: ${child.error?.message || child.stderr}`);
  return JSON.parse(child.stdout.replace(/^\uFEFF/, ''));
}
function rootFor(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('invalid snapshot ID');
  return path.join(os.tmpdir(), `fleet-v6-snapshot-${id}`);
}
function base(id) { return { snapshotId: id, root: rootFor(id) }; }
function run(root, id, command, workspaceRoot) {
  if (path.resolve(root) !== rootFor(id) || typeof command !== 'string' || !command.trim()) throw new Error('invalid snapshot guard request');
  const result = request({ ...base(id), operation: 'run', workspace: path.resolve(workspaceRoot), command, timeoutMs: 30000 });
  process.stdout.write(`FLEET_V6_WINDOWS_GUARD:${Buffer.from(JSON.stringify(result)).toString('base64')}\n`);
  process.exitCode = result.exitCode;
  return result;
}
function probe(workspaceRoot) {
  if (!path.isAbsolute(workspaceRoot) || fs.realpathSync(workspaceRoot) !== path.resolve(workspaceRoot)) throw new Error('invalid Windows workspace');
  const result = request({ operation: 'probe', workspace: workspaceRoot });
  if (result.exitCode !== 0 || result.remaining !== 0) throw new Error('native Windows isolation probe failed');
  return result;
}
function capture(spec, receipt) {
  return request({ ...base(spec.snapshotId), operation: 'capture', workspace: process.cwd(), bindings: spec.bindings, index: spec.index, receipt });
}
function cleanup(id) { return request({ ...base(id), operation: 'cleanup' }).cleaned; }
module.exports = Object.freeze({ probe, run, capture, cleanup });
