'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const LIMIT = 3072;
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function removeTree(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) fs.unlinkSync(target);
  else fs.rmSync(target, { recursive: true, force: true });
}
function components(relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 240 || path.isAbsolute(relative)
      || relative.includes('\0') || relative.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.includes(':')))
    throw new Error('invalid output binding');
  return relative.split(/[\\/]/);
}
function walkOverlay(source, destination, bindings, backing, prefix = '') {
  fs.mkdirSync(destination, { recursive: false, mode: 0o700 });
  for (const name of fs.readdirSync(source)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (bindings.some(binding => binding.path === rel)) continue;
    const descendants = bindings.some(binding => binding.path.startsWith(`${rel}/`));
    const src = path.join(source, name), dst = path.join(destination, name), stat = fs.lstatSync(src);
    if (!descendants) { fs.symlinkSync(path.join(backing, rel), dst, stat.isDirectory() ? 'dir' : 'file'); continue; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`artifact parent is not a real directory: ${rel}`);
    walkOverlay(src, dst, bindings, backing, rel);
  }
}
function main() {
  const spec = JSON.parse(Buffer.from(process.argv[2] || '', 'base64').toString('utf8'));
  if (process.platform === 'win32') return require('./fleet-v6-artifact-ntfs').capture(spec);
  if (!spec || !/^[a-f0-9]{32}$/.test(spec.snapshotId) || !Array.isArray(spec.bindings) || !spec.bindings.length
      || !Number.isSafeInteger(spec.index) || spec.index < 0 || spec.index >= spec.bindings.length) throw new Error('invalid snapshot capture request');
  const bindings = spec.bindings.map(binding => ({ outputId: binding.outputId, path: binding.path, parts: components(binding.path) }));
  const current = bindings[spec.index];
  if (bindings.some(binding => typeof binding.outputId !== 'string' || !binding.outputId)
      || new Set(bindings.map(binding => binding.path)).size !== bindings.length) throw new Error('invalid snapshot manifest');
  const root = path.join(os.tmpdir(), `fleet-v6-snapshot-${spec.snapshotId}`);
  const statRoot = fs.lstatSync(root, { throwIfNoEntry: false });
  if (spec.index === 0) {
    if (statRoot) {
      if (statRoot.isSymbolicLink() || !statRoot.isDirectory()) throw new Error('snapshot root is not a private directory');
      const marker = path.join(root, 'identity');
      if (fs.readFileSync(marker, 'utf8') !== spec.snapshotId) throw new Error('snapshot identity collision');
      removeTree(root);
    }
    fs.mkdirSync(root, { mode: 0o700 });
    fs.writeFileSync(path.join(root, 'identity'), spec.snapshotId, { mode: 0o600, flag: 'wx' });
    fs.mkdirSync(path.join(root, 'captured'), { mode: 0o700 });
  } else if (!statRoot || statRoot.isSymbolicLink() || !statRoot.isDirectory()
      || fs.readFileSync(path.join(root, 'identity'), 'utf8') !== spec.snapshotId) throw new Error('snapshot capture sequence is incomplete');

  let source = process.cwd();
  for (let index = 0; index < current.parts.length; index++) {
    source = path.join(source, current.parts[index]);
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) throw new Error('symlink output refused');
    if (index < current.parts.length - 1 && !stat.isDirectory()) throw new Error('non-directory path component');
    if (index === current.parts.length - 1 && !stat.isFile()) throw new Error('output is not a regular file');
  }
  const workspace = fs.realpathSync(process.cwd());
  const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let bytes;
  try {
    const stat = fs.fstatSync(fd), actual = fs.realpathSync(`/proc/self/fd/${fd}`), relative = path.relative(workspace, actual);
    if (!stat.isFile() || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('out-of-workspace or non-regular artifact refused');
    if (stat.size > LIMIT) throw new Error(`output exceeds ${LIMIT} bytes`);
    bytes = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  if (bytes.length > LIMIT) throw new Error(`output exceeds ${LIMIT} bytes`);
  const receipt = { version: 1, outputId: current.outputId, path: current.path, size: bytes.length,
    sha256: hash(bytes), data: bytes.toString('base64') };
  const dataPath = path.join(root, 'captured', hash(current.outputId));
  fs.writeFileSync(dataPath, bytes, { mode: 0o400 });

  const backing = path.join(root, 'backing'), workspaceMarker = path.join(root, 'workspace');
  if (spec.index === 0) {
    removeTree(backing); fs.rmSync(workspaceMarker, { force: true });
    fs.symlinkSync(workspace, backing, 'dir');
    fs.writeFileSync(workspaceMarker, workspace, { mode: 0o600, flag: 'wx' });
  } else {
    const statBacking = fs.lstatSync(backing, { throwIfNoEntry: false });
    let recordedWorkspace = null;
    try { recordedWorkspace = fs.readFileSync(workspaceMarker, 'utf8'); } catch {}
    if (!statBacking || !statBacking.isSymbolicLink() || fs.readlinkSync(backing) !== workspace || recordedWorkspace !== workspace)
      throw new Error('snapshot workspace backing mismatch');
  }
  const view = path.join(root, 'view'), ready = `${view}.ready`;
  removeTree(view); fs.rmSync(ready, { force: true });
  walkOverlay(workspace, view, bindings, backing);
  for (const binding of bindings) {
    const captured = path.join(root, 'captured', hash(binding.outputId));
    if (!fs.existsSync(captured)) continue;
    const target = path.join(view, ...binding.parts);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(captured, target, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(target, 0o400);
  }
  if (spec.index === bindings.length - 1) fs.writeFileSync(ready, spec.snapshotId, { mode: 0o600, flag: 'wx' });
  process.stdout.write(`FLEET_V6_ARTIFACT:${Buffer.from(JSON.stringify(receipt)).toString('base64')}\n`);
}
function cleanup(snapshotId) {
  // Windows captures remain retained until a handle-bound cleanup/guard-view
  // lifecycle is separately qualified; never run Linux path deletion on them.
  if (process.platform === 'win32') return false;
  if (!/^[a-f0-9]{32}$/.test(snapshotId)) return false;
  const root = path.join(os.tmpdir(), `fleet-v6-snapshot-${snapshotId}`);
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return true;
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  try { if (fs.readFileSync(path.join(root, 'identity'), 'utf8') !== snapshotId) return false; }
  catch { return false; }
  removeTree(root); fs.rmSync(`${root}/view.ready`, { force: true });
  return true;
}
module.exports = Object.freeze({ cleanup });
if (require.main === module) {
  try { main(); } catch (error) { process.stderr.write(`FLEET_V6_ARTIFACT_REFUSED:${error.message}\n`); process.exitCode = 23; }
}
