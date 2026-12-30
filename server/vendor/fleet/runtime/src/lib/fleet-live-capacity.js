'use strict';

// Live tree admission. The numbers come from the same slot snapshot the host
// uses for one worker: direct child slots (fleet.tree_width), delegation
// depth (fleet.tree_depth), occupants that already hold a slot, and the
// retained-circle ceiling. Nothing here is a fixed graph or agent count.

const WIDTH_SETTING = 'fleet.tree_width';
const DEPTH_SETTING = 'fleet.tree_depth';

function fail(code, message, details) {
  throw Object.assign(new Error(message), { code, details });
}

// How many descendants one parent can hold across `levels` generations,
// capped so a wide deep tree cannot overflow a safe integer.
function descendantCapacity(maxChildren, levels, ceiling) {
  if (!Number.isSafeInteger(maxChildren) || maxChildren < 1) return 0;
  if (!Number.isSafeInteger(levels) || levels < 1) return 0;
  const cap = Number.isSafeInteger(ceiling) && ceiling > 0 ? ceiling : Number.MAX_SAFE_INTEGER;
  let total = 0;
  let level = 1;
  for (let depth = 0; depth < levels; depth++) {
    if (level > Math.floor((cap - total) / maxChildren)) return cap;
    level *= maxChildren;
    total += level;
    if (total >= cap) return cap;
  }
  return total;
}

function positiveCount(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

/**
 * Decide whether a lead's request can run on this tree.
 * placement 'direct' — graph workers are siblings under one parent, so
 *   maxConcurrent must fit in the live direct-child width.
 * placement 'tree' — a fleet tree may use every free descendant slot the
 *   live width and depth can hold.
 * Short capacity queues. Refusal is only when the request can never fit,
 * and the message names the live setting to raise.
 */
function admitLaunch({ requested, snapshot, role = 'tree', placement = 'tree', code = 'FLEET_TREE_CAPACITY' } = {}) {
  if (!positiveCount(requested)) fail(code, 'A launch request must name a positive number of agents.');
  if (!snapshot || snapshot.known !== true || !Number.isSafeInteger(snapshot.maxChildren)) {
    return { disposition: 'queued', reason: 'unknown-inventory', starting: 0, queued: requested,
      limit: null, setting: null, live: null };
  }
  const width = snapshot.maxChildren;
  const depth = Number.isSafeInteger(snapshot.maxDepth) ? snapshot.maxDepth : null;
  const parentDepth = Number.isSafeInteger(snapshot.parentDepth) ? snapshot.parentDepth : 0;
  const used = Math.max(0, Number.isSafeInteger(snapshot.outsideOccupants) ? snapshot.outsideOccupants : 0);
  const unknown = snapshot.known === true ? Math.max(0, Number.isSafeInteger(snapshot.unknownOccupants) ? snapshot.unknownOccupants : 0) : 0;
  const freeDirect = Math.max(0, width - used - unknown);
  const retained = Number.isSafeInteger(snapshot.retainedNodes) ? Math.max(0, snapshot.retainedNodes) : used;
  const maxNodes = Number.isSafeInteger(snapshot.maxNodes) && snapshot.maxNodes > 0 ? snapshot.maxNodes : null;
  const levels = depth === null ? 1 : Math.max(0, depth - parentDepth);
  const shape = placement === 'direct' ? width : descendantCapacity(width, levels, Number.MAX_SAFE_INTEGER);
  const nodeRoom = maxNodes === null ? Number.MAX_SAFE_INTEGER : Math.max(0, maxNodes - retained);
  const room = Math.min(shape, nodeRoom);
  const live = { maxChildren: width, maxDepth: depth, parentDepth, freeDirect, room, retainedNodes: retained, maxNodes };
  if (width < 1) {
    fail(code,
      `This ${role} needs a child slot and can never fit. Live ${WIDTH_SETTING} is ${width}. Raise ${WIDTH_SETTING} to at least 1.`,
      { limit: width, setting: WIDTH_SETTING, live });
  }
  if (depth !== null && parentDepth + 1 > depth) {
    fail(code,
      `This ${role} needs a child slot and can never fit. Live ${DEPTH_SETTING} is ${depth} and the parent is already at depth ${parentDepth}. Raise ${DEPTH_SETTING} above ${parentDepth} so a child slot exists.`,
      { limit: depth, setting: DEPTH_SETTING, live });
  }
  // A graph's nodes share one parent and run as slots free, so parallelism
  // above the live width waits. A tree request that cannot be placed anywhere
  // in the live width and depth can never fit.
  if (placement !== 'direct' && requested > room) {
    if (nodeRoom < requested && shape >= requested) {
      fail(code,
        `This ${role} asks for ${requested} agents and can never fit while this tree holds ${retained} of ${maxNodes} circles. Remove finished circles before adding more. That circle ceiling is the retained-tree memory bound.`,
        { limit: maxNodes, setting: null, live });
    }
    if (width < requested) {
      fail(code,
        `This ${role} asks for ${requested} agents and can never fit. Live ${WIDTH_SETTING} is ${width} direct child slots (delegation depth ${depth === null ? 'unreported' : depth}, room for ${room}). Raise ${WIDTH_SETTING} to at least ${requested}.`,
        { limit: width, setting: WIDTH_SETTING, live });
    }
    fail(code,
      `This ${role} asks for ${requested} agents and can never fit. Live ${DEPTH_SETTING} is ${depth} below a parent at depth ${parentDepth} (direct child slots ${width}, room for ${room}). Raise ${DEPTH_SETTING} so the tree can hold ${requested} agents.`,
      { limit: depth, setting: DEPTH_SETTING, live });
  }
  if (placement === 'direct' && nodeRoom < 1) {
    fail(code,
      `This ${role} needs a child slot and can never fit while this tree holds ${retained} of ${maxNodes} circles. Remove finished circles before adding more. That circle ceiling is the retained-tree memory bound.`,
      { limit: maxNodes, setting: null, live });
  }
  const starting = Math.min(requested, freeDirect);
  const queued = requested - starting;
  return { disposition: queued > 0 ? 'queued' : 'admitted', starting, queued, freeDirect, room,
    limit: width, setting: WIDTH_SETTING, live };
}

module.exports = Object.freeze({ admitLaunch, descendantCapacity, positiveCount, WIDTH_SETTING, DEPTH_SETTING });
