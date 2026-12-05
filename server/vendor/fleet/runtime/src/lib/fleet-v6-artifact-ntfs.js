'use strict';
// Checked-byte capture only. It does not imply Windows execution isolation:
// the Linux overlay/bubblewrap runner retains its separate fail-closed gate.
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const ntfs = require('./windows-v6-custody');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function read(workspace, relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 240 || path.isAbsolute(relative)
      || relative.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.includes(':')))
    throw new Error('invalid output binding');
  return ntfs.read(path.join(workspace, ...relative.split(/[\\/]/)), workspace, 3072);
}
function capture(spec) {
  if (!spec || !/^[a-f0-9]{32}$/.test(spec.snapshotId) || !Array.isArray(spec.bindings) || !spec.bindings.length
      || spec.bindings.length > 128 || !Number.isSafeInteger(spec.index) || spec.index < 0 || spec.index >= spec.bindings.length
      || spec.bindings.some(b => !b || typeof b.outputId !== 'string' || !b.outputId || typeof b.path !== 'string')
      || new Set(spec.bindings.map(b => b.outputId)).size !== spec.bindings.length
      || new Set(spec.bindings.map(b => b.path.toLowerCase().replace(/\\/g, '/'))).size !== spec.bindings.length)
    throw new Error('invalid snapshot capture request');
  const binding = spec.bindings[spec.index];
  const bytes = read(process.cwd(), binding.path);
  const root = path.join(os.tmpdir(), `fleet-v6-snapshot-${spec.snapshotId}`);
  const identity = path.join(root, 'identity');
  if (spec.index === 0) { ntfs.fresh(identity); ntfs.write(identity, Buffer.from(spec.snapshotId)); }
  else if (ntfs.read(identity, root, 32).toString() !== spec.snapshotId) throw new Error('snapshot identity mismatch');
  ntfs.directory(path.join(root, 'captured'));
  ntfs.write(path.join(root, 'captured', hash(binding.outputId)), bytes);
  const receipt = { version: 1, outputId: binding.outputId, path: binding.path, size: bytes.length, sha256: hash(bytes), data: bytes.toString('base64') };
  // No view.ready marker: these are captured bytes, not an isolated guard view.
  process.stdout.write(`FLEET_V6_ARTIFACT:${Buffer.from(JSON.stringify(receipt)).toString('base64')}\n`);
}
module.exports = Object.freeze({ read, capture });
