'use strict';
const {isDeepStrictEqual:equal}=require('node:util');
const schema='ai.toolsenabled/fleet-lineage-reconciliation/v1';
const refuse=message=>{throw Object.assign(Error(message),{code:'FLEET_V6_LINEAGE_RECONCILIATION_REFUSED'});};
function target(original,current){
 if(!original||!current||!['actor','treeKey','nodeId','jobId'].every(k=>original.binding?.[k]===current.binding?.[k])
   ||(original.capabilities!==undefined&&!equal(original.capabilities,current.capabilities))||current.pendingConfiguration
   ||!['paused','stopped'].includes(current.state)||current.turn!=='none'||current.taskStatus!=='assigned'
   ||!current.conversation?.threadId||current.binding.taskRevision<original.binding.taskRevision
   ||current.conversation.provider!==original.conversation.provider||current.conversation.model!==original.conversation.model)
  refuse('Reconciliation requires the exact quiet retained job and unchanged provider, model and capabilities.');
}
function assertNative(document,request,context){
 const recovery=require('./fleet-v6-owned-recovery'),actor=recovery.principal(context,{strict:true});
 if(!request||!actor||actor.principalId!==request.ownerPrincipalId||request.schema!==schema||typeof request.id!=='string'
   ||typeof request.reason!=='string'||!request.reason.trim())refuse('Fresh authenticated original-owner authority is required.');
 const current=recovery.snapshot(document,request.before?.binding?.nodeId);
 if(!equal(current,request.before))refuse('The exact current native binding changed before reconciliation.');
 target(request.original,current);
 const task=document.fleetControl.tasks[current.binding.nodeId],job=document.fleetControl.lanes[current.binding.jobId];
 if(!job||job.nodeId!==current.binding.nodeId||task.lane!==current.binding.jobId||task.submission||['closed','removed'].includes(job.state)
   ||!job.items.some(i=>i.n===current.laneItem&&i.taskRevision===task.taskRevision&&i.status==='active'&&equal(i.requirements,task.requirements))
   ||Object.values(document.fleetControl.asks||{}).some(a=>current.binding.memberNodeIds.includes(a.nodeId)&&a.status==='open'))
  refuse('The retained task, requirements, members or open Ask no longer permit reconciliation.');
 // Reauthorize the observed capability set only through the current native
 // permission ceiling. Missing historical fields remain missing in original.
 const policy=require('./permission-tier-policy');
 const ceiling=policy.session(context.permissionSession);
 if(request.original.capabilities===undefined && (ceiling.origin!=='local'||ceiling.tier!=='full'))
  refuse('An incomplete historical capability record requires current unrestricted original-owner authority.');
 const registry=require('./tool-registry');
 for(const name of current.capabilities.surface){
  const entry=registry.getTool(name);
  if(!entry)refuse('A current capability is not registered by this native runtime.');
  policy.assertToolAllowed(entry,context.permissionSession);
 }
 const members=current.binding.memberNodeIds.map(id=>document.nodes.find(n=>n.nodeId===id));
 if(members.some(n=>!n||!['paused','stopped','failed'].includes(n.state)||n.turn!=='none'
    ||n.pending&&Object.keys(n.pending).length))
  refuse('Every exact member must be inactive with no pending configuration before native cleanup.');
 return {actor,current,capabilityDecision:{kind:'fresh-native-current-policy',ceiling,
  capabilities:structuredClone(current.capabilities),historicalCapabilitiesKnown:request.original.capabilities!==undefined},
  members:members.map(n=>({nodeId:n.nodeId,parentNodeId:n.parentNodeId,state:n.state,turn:n.turn,
   launchId:n.sessionId||null,threadId:n.threadId||null,error:n.error||null}))};
}
function matches(operation,proof,owner){
 return Boolean(operation?.kind==='reconcile-lineage'&&proof?.schema===schema&&proof.status==='confirmed'
  &&proof.id===operation.id&&proof.principal?.principalId===owner?.principalId
  &&proof.principal.origin===owner.origin&&proof.principal.authority===owner.authority
  &&(owner.origin==='native-mcp-lead-connection'&&owner.authority==='bound-native-transport'
    || owner.origin==='native-durable-owner-context'&&owner.authority==='native-issued-capability'
      &&equal(proof.principal.ownerBinding,owner.ownerBinding)&&proof.principal.ownerIssuedAt===owner.ownerIssuedAt)
  &&equal(proof.original,operation.original)&&equal(proof.before,operation.before)
  &&require('./fleet-v6-execution-lineage').anchor(proof.before,proof.after)
  &&proof.after.turn==='none'&&['paused','stopped'].includes(proof.after.state)
  &&Number.isSafeInteger(proof.controlRevision)&&Number.isFinite(Date.parse(proof.at)));
}
function anchor(record,read){
 const rows=record.lineageReconciliations||[];
 for(let i=rows.length-1;i>=0;i--){const p=rows[i],native=read.nativeLineageReconciliations?.[p.id];
  if(equal(p,native)&&equal(p.original,record.ownedExecution.snapshot)
    &&matches({kind:'reconcile-lineage',...p},p,record.ownedExecution.owner)
    &&p.controlRevision<=read.revision)return p.after;
 }
 return record.ownedExecution.snapshot;
}
module.exports={schema,target,assertNative,matches,anchor};
