'use strict';
const {isDeepStrictEqual: same} = require('node:util');
const recovery = require('./fleet-v6-owned-recovery');
const workforce = require('./fleet-v5-workforce');
const effort = require('./fleet-product-effort');
const refuse = message => { throw Object.assign(Error(message), {code:'FLEET_V6_EFFORT_UPDATE_REFUSED'}); };
// `level` is the level the job runs at next, always one of the six. `auto` is { parts } when the job's request is on
// one of the three Auto choices: then the job has no per-contract number (one part runs with one agent, several parts
// get the team with no fixed size, bounded by the request's own number at admission).
function policy(selection, level, contractId, auto = null) {
  if (!effort.standardEffort(level)) refuse('A prospective update requires one of the nine task effort choices: auto, auto-fast, auto-ultrafast, low, medium, high, xhigh, max or ultra.');
  const unlimitedAuto = Boolean(auto) && (
    auto.mode === 'fast'
    || auto.mode === 'ultrafast'
    || (Number.isSafeInteger(auto.parts) && auto.parts > 1)
  );
  const maximum = auto ? (unlimitedAuto ? null : auto.soloDefault ? 1 : effort.effortAgentCeiling(level)) : effort.effortAgentCeiling(level);
  return workforce.normalize({...(selection.workforce || {rootRole:selection.rootRole || 'worker',allowedRoles:selection.roles || ['worker'],providers:[selection.provider]}),
    topology:maximum===1?'solo':'adaptive',maxAgents:maximum,coordination:{mode:maximum===1?'none':'delegated'}}, {contractId});
}
function selection(previous, level, nextPolicy) {
  const next = {...previous, productEffort:level, userEffort:level, maxAgents:nextPolicy.maxAgents,
    workforce:structuredClone(nextPolicy),coordination:structuredClone(nextPolicy.coordination)};
  delete next.agentCount; delete next.minimumAgents;
  if(nextPolicy.maxAgents===1) next.agentCount=1; else next.minimumAgents=1;
  return next;
}
function prepare(document, jobId, update, context) {
  if(update.schema!=='ai.toolsenabled/fleet-prospective-effort/v1' || recovery.principal(context,{strict:true})?.principalId!==update.ownerPrincipalId || !update.ownerPrincipalId) refuse('A native authenticated owner must issue the prospective update.');
  const job=document.fleetControl.lanes[jobId], node=document.nodes.find(n=>n.nodeId===job?.nodeId);
  const snap=recovery.snapshot(document,node?.nodeId), task=document.fleetControl.tasks[node?.nodeId];
  if(!snap || snap.binding.jobId!==jobId || task.lane!==jobId || !same(snap,update.before) || !['completed','held'].includes(task.status)
      || !['paused','stopped'].includes(snap.state) || snap.turn!=='none' || snap.pendingConfiguration
      || !same(node.workforceMembership || null,update.previousPolicy)
      || recovery.currentStop(document.fleetControl,snap)?.quiescence!=='confirmed'
      || Object.values(document.fleetControl.asks || {}).some(a=>a.nodeId===node.nodeId && a.status==='open'))
    refuse('Effort updates require the exact quiet terminal task, native stop proof, original workforce and no open Ask.');
  const next=policy({workforce:node.workforceMembership,provider:node.provider,rootRole:node.roleId},update.productEffort,jobId,update.auto||null);
  if(!same(next,update.policy)) refuse('The proposed workforce changes more than the selected task effort.');
  const members=document.nodes.filter(n=>n.nodeId===node.nodeId || n.workforceMembership?.contractId===jobId);
  if(next.maxAgents!==null && members.length>next.maxAgents) refuse('The proposed ceiling is below retained membership.');
  if(members.some(n=>!['paused','stopped'].includes(n.state) || n.turn!=='none' || n.pending && Object.keys(n.pending).length
      || n.workforceMembership && !same(n.workforceMembership,node.workforceMembership))) refuse('All retained members must be quiet with the same workforce policy.');
  return {members,next};
}
module.exports={policy,selection,prepare};
