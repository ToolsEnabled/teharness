'use strict';

// Identity from the native tree holder, not from worker text or lifecycle
// labels. launchId names the public worker sessionId without storing a generic
// credential-sensitive field name in contract memory.
const FIELDS = ['actor', 'treeKey', 'jobId', 'nodeId', 'launchId', 'taskRevision'];
function valid(value) {
  return value && FIELDS.slice(0, -1).every(key => typeof value[key] === 'string' && value[key].length > 0)
    && Number.isSafeInteger(value.taskRevision) && value.taskRevision > 0
    && Array.isArray(value.memberNodeIds) && value.memberNodeIds.length > 0
    && value.memberNodeIds.includes(value.nodeId) && value.memberNodeIds.every(id => typeof id === 'string' && id.length > 0)
    && new Set(value.memberNodeIds).size === value.memberNodeIds.length;
}
function same(left, right) {
  return valid(left) && valid(right) && FIELDS.every(key => left[key] === right[key])
    && left.memberNodeIds.length === right.memberNodeIds.length && left.memberNodeIds.every(id => right.memberNodeIds.includes(id));
}
function current(document, nodeId) {
  const node = document.nodes?.find(row => row.nodeId === nodeId);
  const task = document.fleetControl?.tasks?.[nodeId];
  const lane = document.fleetControl?.lanes?.[task?.lane];
  if (!node || !task || !lane || lane.nodeId !== nodeId
      || !lane.items?.some(item => item.taskRevision === task.taskRevision)
      || task.nodeId !== undefined && task.nodeId !== nodeId) return null;
  const members = new Set([nodeId]);
  let size;
  do { size = members.size; for (const row of document.nodes) if (members.has(row.parentNodeId)) members.add(row.nodeId); }
  while (members.size !== size);
  const value = { actor: document.root?.actor, treeKey: document.treeKey, jobId: task.lane,
    nodeId, launchId: node.sessionId, taskRevision: task.taskRevision, memberNodeIds: [...members].sort() };
  return valid(value) ? value : null;
}
module.exports = Object.freeze({ valid, same, current });
