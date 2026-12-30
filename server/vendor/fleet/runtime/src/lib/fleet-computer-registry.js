'use strict';

// The computer registry: which computers this installation may place work on.
//
// One private owner-only JSON file, named by TOOLSENABLED_COMPUTERS_CONFIG.
// Every computer is one data row. No host name, account id or path is written
// into product code; a machine is enrolled by adding a row, and withdrawn by
// removing it or setting enrolled:false. The local computer is one row like any
// other.
//
// A row says how to measure that computer (probe) and how to hand it a contract
// (dispatch). It never carries a credential: a probe/dispatch command is an
// existing authenticated transport the owner already installed (an FRA bridge,
// a pinned SSH alias, a sibling Fleet CLI), invoked by path.
//
// computerId is the identity that computer reports for ITSELF (the computerId
// in its own fleet.contract.options baseline). A row that names it anything
// else is refused when its first contract record comes back, because a record
// from a different computer than the one addressed is not evidence about this
// contract. Read the destination's own id before writing its row.

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 65536;
const MAX_COMPUTERS = 64;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

function refuse(code, message) {
  throw Object.assign(new Error(message), { code });
}

/** The same private-file rules the contract routing configuration uses. */
function readRegistryFile(file) {
  if (typeof file !== 'string' || !file.trim()) refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'A computer registry path is required.');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES
      || process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077))
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'Unsafe private computer registry file.');
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'The computer registry is not readable JSON.'); }
  return normalizeRegistry(value);
}

function link(value, what, computerId) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || typeof value.kind !== 'string')
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Computer "${computerId}" has an invalid ${what} descriptor.`);
  if (!['mcp-stdio', 'json-stdio'].includes(value.kind))
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Computer "${computerId}" names an unsupported ${what} transport "${value.kind}".`);
  if (typeof value.command !== 'string' || !path.isAbsolute(value.command) || value.command.includes('\0'))
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Computer "${computerId}" needs an absolute ${what} command path.`);
  const args = value.args === undefined ? [] : value.args;
  if (!Array.isArray(args) || args.length > 64 || args.some(arg => typeof arg !== 'string' || arg.includes('\0')))
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Computer "${computerId}" has invalid ${what} arguments.`);
  const timeoutMs = value.timeoutMs === undefined ? (what === 'probe' ? 15000 : 620000) : value.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 900000)
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Computer "${computerId}" has an invalid ${what} timeout.`);
  return Object.freeze({ kind: value.kind, command: value.command, args: Object.freeze([...args]), timeoutMs });
}

function normalizeRegistry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1)
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'The computer registry must be a version 1 object.');
  if (typeof value.localComputerId !== 'string' || !ID.test(value.localComputerId))
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'The computer registry needs a localComputerId.');
  if (value.fleetStateRoot !== undefined && (typeof value.fleetStateRoot !== 'string' || !path.isAbsolute(value.fleetStateRoot)))
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'fleetStateRoot must be an absolute path when supplied.');
  if (!Array.isArray(value.computers) || !value.computers.length || value.computers.length > MAX_COMPUTERS)
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', `The computer registry must list 1..${MAX_COMPUTERS} computers.`);
  const memoryFloorBytes = value.memoryFloorBytes === undefined ? null : value.memoryFloorBytes;
  if (memoryFloorBytes !== null && (!Number.isSafeInteger(memoryFloorBytes) || memoryFloorBytes < 0))
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'memoryFloorBytes must be a non-negative safe integer when supplied.');
  const seen = new Set();
  const computers = value.computers.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.computerId !== 'string' || !ID.test(row.computerId))
      refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'Each registry row needs a computerId.');
    if (seen.has(row.computerId)) refuse('FLEET_COMPUTERS_DUPLICATE', `Computer id "${row.computerId}" occurs more than once.`);
    seen.add(row.computerId);
    const local = row.computerId === value.localComputerId;
    const enrolled = row.enrolled !== false;
    if (row.allowWorkers !== undefined && typeof row.allowWorkers !== 'boolean')
      refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Computer "${row.computerId}" has an invalid allowWorkers flag.`);
    const allowWorkers = row.allowWorkers !== false;
    const probe = link(row.probe, 'probe', row.computerId);
    const dispatch = link(row.dispatch, 'dispatch', row.computerId);
    if (!local && enrolled && allowWorkers && !dispatch)
      refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Enrolled computer "${row.computerId}" needs a dispatch descriptor.`);
    if (!local && enrolled && allowWorkers && !probe)
      refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Enrolled computer "${row.computerId}" needs a probe descriptor.`);
    if (row.runtimeRevision !== undefined && typeof row.runtimeRevision !== 'string')
      refuse('FLEET_COMPUTERS_CONFIG_INVALID', `Computer "${row.computerId}" has an invalid runtimeRevision.`);
    const connectedPairId = typeof row.connectedPairId === 'string' && /^pair-[A-Za-z0-9._-]{1,64}$/.test(row.connectedPairId)
      ? row.connectedPairId : null;
    const platform = typeof row.platform === 'string' && ['linux', 'win32', 'darwin'].includes(row.platform)
      ? row.platform : null;
    const folder = typeof row.folder === 'string' && row.folder ? row.folder : null;
    const workspaces = Array.isArray(row.workspaces)
      ? Object.freeze([...new Set(row.workspaces.filter(w => typeof w === 'string' && w.trim()).map(w => w.trim()))])
      : null;
    return Object.freeze({ computerId: row.computerId, local, enrolled, probe, dispatch,
      ...(allowWorkers === false ? { allowWorkers: false } : {}),
      ...(workspaces && workspaces.length ? { workspaces } : {}),
      ...(connectedPairId ? { connectedPairId } : {}),
      ...(platform ? { platform } : {}),
      ...(folder ? { folder } : {}),
      runtimeRevision: typeof row.runtimeRevision === 'string' ? row.runtimeRevision : null,
      binding: `registry:${row.computerId}` });
  });
  if (!computers.some(row => row.local))
    refuse('FLEET_COMPUTERS_CONFIG_INVALID', 'The computer registry must contain its own localComputerId row.');
  return Object.freeze({ version: 1, localComputerId: value.localComputerId,
    fleetStateRoot: typeof value.fleetStateRoot === 'string' ? value.fleetStateRoot : null,
    memoryFloorBytes, computers: Object.freeze(computers) });
}

module.exports = Object.freeze({ readRegistryFile, normalizeRegistry, MAX_COMPUTERS });
