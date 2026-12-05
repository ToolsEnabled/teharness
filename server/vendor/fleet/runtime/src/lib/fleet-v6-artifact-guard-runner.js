'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

function executable(name) {
  for (const folder of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(folder, name);
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch {}
  }
  return null;
}
function checkedWorkspaceRoot(value) {
  if (process.platform !== 'linux' || typeof value !== 'string' || !path.isAbsolute(value))
    throw new Error('guard filesystem isolation requires an absolute Linux workspace root');
  const root = path.resolve(value);
  let real;
  try { real = fs.realpathSync(root); } catch { throw new Error('authorized workspace root is unavailable'); }
  if (real !== root || !fs.statSync(root).isDirectory() || root === '/')
    throw new Error('authorized workspace root must be an existing non-symlink directory');
  const systemRoots = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/proc', '/dev'];
  if (systemRoots.some(system => root === system || root.startsWith(`${system}/`)))
    throw new Error('authorized workspace overlaps a system mount');
  return root;
}
function addParents(args, target) {
  const parents = [];
  for (let parent = path.dirname(target); parent !== '/'; parent = path.dirname(parent)) parents.push(parent);
  for (const parent of parents.reverse()) args.push('--dir', parent);
}
function mountArgs(workspaceRoot, viewRoot, command, backingRoot = null) {
  const args = ['--unshare-all', '--die-with-parent', '--new-session'];
  for (const system of ['/usr', '/lib', '/lib64', '/etc']) {
    if (fs.existsSync(system)) args.push('--ro-bind', system, system);
  }
  args.push('--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin');
  args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');
  if (backingRoot) {
    addParents(args, backingRoot);
    args.push('--ro-bind', workspaceRoot, backingRoot);
  }
  addParents(args, workspaceRoot);
  const nodePath = fs.realpathSync(process.execPath);
  const boundRoots = new Set(['/usr', '/lib', '/lib64', '/etc']);
  const bindReadOnlyTree = candidate => {
    if (!candidate || !fs.existsSync(candidate)) return;
    let real;
    try { real = fs.realpathSync(candidate); } catch { return; }
    if ([...boundRoots].some(r => real === r || real.startsWith(`${r}/`))) return;
    addParents(args, real);
    args.push('--ro-bind', real, real);
    boundRoots.add(real);
    if (candidate !== real && ![...boundRoots].some(r => candidate === r || candidate.startsWith(`${r}/`))) {
      addParents(args, candidate);
      args.push('--ro-bind', real, candidate);
      boundRoots.add(candidate);
    }
  };
  if (fs.existsSync('/opt/tesi/runtime')) bindReadOnlyTree('/opt/tesi/runtime');
  const nodeInstallRoot = path.dirname(path.dirname(nodePath));
  if (nodeInstallRoot.startsWith('/opt/')) bindReadOnlyTree(nodeInstallRoot);
  else if (![...boundRoots].some(prefix => nodePath.startsWith(`${prefix}/`))) {
    addParents(args, nodePath);
    args.push('--ro-bind', nodePath, nodePath);
  }
  const bundledToolsets = path.resolve(__dirname, '../../../../first-party-toolsets');
  if (fs.existsSync(bundledToolsets)) bindReadOnlyTree(bundledToolsets);
  const pathDirs = [
    path.dirname(process.execPath),
    path.dirname(nodePath),
    fs.existsSync(path.join(bundledToolsets, 'bin', 'tesi-tool')) ? path.join(bundledToolsets, 'bin') : null,
    '/opt/tesi/runtime/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].filter(Boolean);
  const guardPath = [...new Set(pathDirs)].join(':');
  args.push('--ro-bind', viewRoot, workspaceRoot, '--chdir', workspaceRoot,
    '--setenv', 'PWD', workspaceRoot,
    '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'TMP', '/tmp', '--setenv', 'TEMP', '/tmp',
    '--setenv', 'PATH', guardPath,
    ...(fs.existsSync(path.join(bundledToolsets, 'bin', 'tesi-tool')) ? ['--setenv', 'TESI_TOOL_BIN', path.join(bundledToolsets, 'bin', 'tesi-tool')] : []),
    '--unsetenv', 'NODE_OPTIONS', '--unsetenv', 'NODE_PATH', '--unsetenv', 'LD_PRELOAD', '--unsetenv', 'LD_LIBRARY_PATH');
  if (command === undefined) args.push('--', '/usr/bin/true');
  else args.push('--', '/usr/bin/sh', '-c', command);
  return args;
}
function probe(workspaceRoot) {
  const root = checkedWorkspaceRoot(workspaceRoot), bwrap = executable('bwrap');
  if (!bwrap) throw new Error('bubblewrap is unavailable');
  const result = spawnSync(bwrap, mountArgs(root, root), { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error || result.status !== 0)
    throw new Error(`bubblewrap cannot establish graph guard isolation${result.stderr ? `: ${result.stderr.trim().slice(-300)}` : ''}`);
  return { bwrap, workspaceRoot: root };
}
function run(snapshotRoot, snapshotId, command, workspaceRoot) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('invalid snapshot guard request');
  const hubRoot = checkedWorkspaceRoot(workspaceRoot);
  if (typeof snapshotRoot !== 'string' || !snapshotRoot || !/^[a-f0-9]{32}$/.test(snapshotId))
    throw new Error('checked snapshot is unavailable or unverified');
  const allowed = path.join(os.tmpdir(), `fleet-v6-snapshot-${snapshotId}`);
  const rootStat = fs.lstatSync(snapshotRoot, { throwIfNoEntry: false });
  let realRoot = null, identity = null, ready = null;
  if (rootStat && rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
    try {
      realRoot = fs.realpathSync(snapshotRoot);
      identity = fs.readFileSync(path.join(allowed, 'identity'), 'utf8');
      ready = fs.readFileSync(path.join(allowed, 'view.ready'), 'utf8');
    } catch {}
  }
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()
      || realRoot !== allowed || identity !== snapshotId || ready !== snapshotId)
    throw new Error('checked snapshot is unavailable or unverified');
  const viewRoot = path.join(allowed, 'view');
  const viewStat = fs.lstatSync(viewRoot, { throwIfNoEntry: false });
  if (!viewStat || !viewStat.isDirectory() || viewStat.isSymbolicLink())
    throw new Error('checked snapshot is unavailable or unverified');
  let cwdRoot = null;
  try { cwdRoot = checkedWorkspaceRoot(fs.realpathSync(process.cwd())); } catch {}
  const backingCandidate = path.join(allowed, 'backing');
  const backingStat = fs.lstatSync(backingCandidate, { throwIfNoEntry: false });
  let effectiveRoot = hubRoot;
  let backingRoot = null;
  if (backingStat) {
    if (!backingStat.isSymbolicLink())
      throw new Error('snapshot backing entry must be a symlink');
    const capturedRoot = checkedWorkspaceRoot(fs.readlinkSync(backingCandidate));
    const workspaceMarker = path.join(allowed, 'workspace');
    if (fs.existsSync(workspaceMarker)) {
      let recorded = null;
      try { recorded = fs.readFileSync(workspaceMarker, 'utf8'); } catch {}
      if (recorded !== capturedRoot)
        throw new Error('snapshot workspace marker mismatch');
    }
    if (capturedRoot !== hubRoot && capturedRoot !== cwdRoot)
      throw new Error('snapshot backing workspace does not match guard execution workspace');
    effectiveRoot = capturedRoot;
    backingRoot = backingCandidate;
  }
  const bwrap = executable('bwrap');
  if (!bwrap) throw new Error('bubblewrap is unavailable');
  const result = spawnSync(bwrap, mountArgs(effectiveRoot, viewRoot, command, backingRoot), { encoding: 'utf8', stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status === null ? 1 : result.status;
}

if (require.main === module) {
  try {
    run(process.argv[2], process.argv[3], Buffer.from(process.argv[4] || '', 'base64').toString('utf8'),
      Buffer.from(process.argv[5] || '', 'base64').toString('utf8'));
  } catch (error) { process.stderr.write(`FLEET_V6_SNAPSHOT_GUARD_REFUSED:${error.message}\n`); process.exitCode = 24; }
}
module.exports = { probe, run, mountArgs };
