'use strict';

// The product placement step: run once for every contract whose workers still
// need a computer. It measures the registered computers, asks the pure chooser
// (fleet-placement.js) which one this work belongs on, and hands the answer and
// its reason back to the contract router, which records both.
//
// It never waits on a computer: one bounded measurement round, and whatever did
// not answer in it is simply not a candidate. A fallback re-place reuses that
// same round, so replacing an unreachable computer costs nothing.

const { demandOf, choosePlacement, DEFAULT_MEMORY_FLOOR_BYTES } = require('./fleet-placement');
const osAwareCheck = require('./os-aware-check');
const fleetWorkspaceScope = require('./fleet-workspace-scope');

function createPlacementStep({ transport, readRegistry, workspaceRoot = null, rebaseRoots = null, nowMs = Date.now, freshMs = 5000, onError = null } = {}) {
  // measure() reports every computer including this one; list() reports only
  // the peers the contract router may route to.
  const read = typeof transport?.measure === 'function' ? () => transport.measure()
    : typeof transport?.list === 'function' ? () => transport.list() : null;
  if (read === null) throw new TypeError('Placement needs a transport that lists computers.');
  if (typeof readRegistry !== 'function') throw new TypeError('Placement needs a computer registry reader.');
  let cached = null;
  async function computers() {
    if (cached && nowMs() - cached.at < freshMs) return cached.rows;
    const rows = await read();
    if (!Array.isArray(rows)) throw Object.assign(new Error('The computer transport did not list computers.'), { code: 'FLEET_COMPUTERS_LIST_INVALID' });
    cached = { at: nowMs(), rows };
    return rows;
  }
  async function choose({ contract, excluded = [] } = {}) {
    const registry = readRegistry();
    const activeScope = fleetWorkspaceScope.currentWorkspaceScope();
    const effectiveRebaseRoots = rebaseRoots || (workspaceRoot ? osAwareCheck.computeWorkspaceRebaseRoots(workspaceRoot, activeScope) : null);
    const demand = demandOf(contract, {
      memoryFloorBytes: registry.memoryFloorBytes ?? DEFAULT_MEMORY_FLOOR_BYTES,
      rebaseRoots: effectiveRebaseRoots,
    });
    let rows;
    try { rows = await computers(); }
    catch (error) {
      // A registry or transport that cannot be read is never a reason to hold
      // the work: this computer runs it, and the failure is reported as the
      // placement reason rather than hidden.
      if (onError) onError(error);
      return Object.freeze({ computerId: registry.localComputerId, code: 'FALLBACK_LOCAL',
        reason: `The computers could not be measured (${error.code || 'UNKNOWN'}); this computer runs the work.`,
        heavy: demand.heavy, productEffort: demand.productEffort, resourceClass: demand.resourceClass,
        memoryFloorBytes: demand.memoryFloorBytes, decidedAtMs: nowMs(), considered: Object.freeze([]) });
    }
    return choosePlacement({ computers: rows, localComputerId: registry.localComputerId, demand, nowMs: nowMs(), excluded });
  }
  async function platforms({ allowedComputerIds = null } = {}) {
    let rows;
    try { rows = await computers(); } catch { return []; }
    const allowed = Array.isArray(allowedComputerIds)
      ? new Set(allowedComputerIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))
      : null;
    return rows.filter(row => row && typeof row.computerId === 'string' && row.enrolled !== false && row.allowWorkers !== false
      && (allowed === null || allowed.has(row.computerId) || (typeof row.connectedPairId === 'string' && allowed.has(row.connectedPairId))));
  }
  return Object.freeze({ choose, platforms, refresh: () => { cached = null; } });
}

module.exports = Object.freeze({ createPlacementStep });
