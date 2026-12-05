'use strict';
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const helper = path.resolve(__dirname, '../../tools/windows-v6-custody.ps1');
function refuse(code) { return Object.assign(new Error('Native NTFS custody refused.'), { code, fleetRefusal: true }); }
function request(operation, filename, extra = {}) {
  if (process.platform !== 'win32' || typeof filename !== 'string' || !path.isAbsolute(filename)) throw refuse('FLEET_V6_NTFS_PLATFORM');
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper], {
    input: JSON.stringify({ operation, path: filename, ...extra }), encoding: 'utf8',
    windowsHide: true, shell: false, timeout: 15000, maxBuffer: operation === 'census' ? 4 * 1024 * 1024 : 32768,
  });
  let value;
  try { value = JSON.parse(result.stdout.replace(/^\uFEFF/, '')); } catch { throw refuse('FLEET_V6_NTFS_HELPER'); }
  if (result.error || result.status !== 0 || value.ok !== true) throw refuse(/^FLEET_V6_NTFS_[A-Z_]+$/.test(value.code) ? value.code : 'FLEET_V6_NTFS_HELPER');
  return value;
}
function read(file, root, limit) {
  const result = request('read', file, { root, limit });
  if (result.fileSystem !== 'NTFS' || result.handleSecurity !== true || typeof result.sid !== 'string' || typeof result.data !== 'string') throw refuse('FLEET_V6_NTFS_HELPER');
  const bytes = Buffer.from(result.data, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== result.data) throw refuse('FLEET_V6_NTFS_LIMIT');
  return bytes;
}
module.exports = Object.freeze({ read,
  census: root => {
    const result = request('census', root);
    if (result.fileSystem !== 'NTFS' || result.handleSecurity !== true || typeof result.sid !== 'string' || !Array.isArray(result.entries)) throw refuse('FLEET_V6_NTFS_HELPER');
    return result.entries;
  },
  flush: root => request('flush', root),
  reserve: root => request('reserve', root),
  fresh: file => request('fresh', file),
  directory: folder => request('directory', folder),
  write: (file, bytes) => request('write', file, { data: Buffer.from(bytes).toString('base64') }),
});
