'use strict';
const {isDeepStrictEqual:equal}=require('node:util');
const schema='ai.toolsenabled/fleet-execution-transition/v1';
const recovery=()=>require('./fleet-v6-owned-recovery');
function anchor(a,b){return Boolean(a&&b&&equal(a.binding,b.binding)&&equal(a.conversation,b.conversation)&&equal(a.capabilities,b.capabilities));}
function taskTransitions(document,before,after,principal,at){
 const rows=[];
 for(const node of document.nodes){
  const old=before.tasks[node.nodeId],next=after.tasks[node.nodeId];
  if(!old?.lane || old.lane!==next?.lane || old.taskRevision===next.taskRevision)continue;
  if(!['completed','held'].includes(old.status))continue;
  const from=recovery().snapshot({...document,fleetControl:before},node.nodeId);
  const to=recovery().snapshot({...document,fleetControl:after},node.nodeId);
  if(from&&to)rows.push({schema,kind:'task-advance',status:'confirmed',principal,at,controlRevision:after.revision,before:from,after:to,
    priorTask:structuredClone({nodeId:node.nodeId,lane:old.lane,laneItem:old.laneItem,taskRevision:old.taskRevision,status:old.status,requirements:old.requirements})});
 }
 return rows;
}
function validTask(row,read,job){
 const a=row.before,b=row.after;
 return row.schema===schema&&row.kind==='task-advance'&&row.status==='confirmed'
  &&row.principal?.origin==='native-root-control'&&row.principal.authority==='bound-tree-root'
  &&row.principal.actor===a?.binding?.actor&&row.principal.principalId?.startsWith('native_root_')
  &&Number.isFinite(Date.parse(row.at))&&Number.isSafeInteger(row.controlRevision)&&row.controlRevision<=read.revision
  &&recovery().sameAnchor(a,b)&&equal(a.binding.memberNodeIds,b.binding.memberNodeIds)
  &&b.binding.taskRevision===a.binding.taskRevision+1&&b.laneItem>a.laneItem
  &&job.id===a.binding.jobId&&job.nodeId===a.binding.nodeId
  &&[row.priorTask].some(t=>t?.nodeId===a.binding.nodeId&&t.lane===job.id&&t.taskRevision===a.binding.taskRevision
    &&['completed','held'].includes(t.status)&&job.items.some(i=>i.n===a.laneItem&&i.taskRevision===t.taskRevision
      &&i.status===(t.status==='held'?'held':'done')&&equal(i.requirements,t.requirements)))
  &&job.items.some(i=>i.n===b.laneItem&&i.taskRevision===b.binding.taskRevision);
}
function validAccount(row,read,job){
 const p=row.lineageProof,a=p?.before,b=p?.after;
 const endpoint=(s,e)=>s&&e&&s.binding.launchId===e.sessionId&&s.conversation.threadId===e.threadId
   &&s.conversation.provider===e.provider&&s.conversation.route.account===e.account&&s.conversation.model===e.model;
 return p?.schema==='ai.toolsenabled/fleet-account-lineage/v1'&&p.status==='confirmed'
  &&p.principal?.origin==='native-root-control'&&p.principal.authority==='bound-tree-root'
  &&p.principal.actor===a?.binding?.actor&&p.principal.principalId?.startsWith('native_root_')
  &&Number.isFinite(Date.parse(p.at))&&Number.isSafeInteger(p.controlRevision)&&p.controlRevision<=read.revision
  &&endpoint(a,row.from)&&endpoint(b,row.to)&&equal(a.capabilities,b.capabilities)
  &&['actor','treeKey','nodeId','jobId','taskRevision'].every(k=>a.binding[k]===b.binding[k])
  &&equal(a.binding.memberNodeIds,b.binding.memberNodeIds)&&a.binding.jobId===job.id
  &&row.taskRevision===a.binding.taskRevision&&row.n===a.laneItem&&a.laneItem===b.laneItem
  &&['authentication','configDir'].every(k=>a.conversation.route[k]===b.conversation.route[k])
  &&job.items.some(i=>i.n===row.n&&i.taskRevision===row.taskRevision)
  &&recovery().continuedAnchor(a,b,{...job,accountContinuations:[row]});
}
function member(node){return {nodeId:node.nodeId,parentNodeId:node.parentNodeId,provider:node.provider,model:node.model,
 role:node.role,capabilities:{surface:node.surface?.names||[],effort:node.effort||null},policy:node.workforceMembership||null};}
function validNative(row,read,job){
 const a=row.before,b=row.after,p=row.principal;
 if(row.schema!==schema||row.status!=='confirmed'||!a||!b||p?.origin!=='native-root-control'
   ||p.authority!=='bound-tree-root'||p.actor!==a.binding.actor||!p.principalId?.startsWith('native_root_')
   ||!Number.isFinite(Date.parse(row.at))||!Number.isSafeInteger(row.controlRevision)||row.controlRevision>read.revision
   ||a.binding.jobId!==job.id||a.binding.nodeId!==job.nodeId||a.binding.taskRevision!==b.binding.taskRevision)return false;
 if(row.kind==='member-added'){
  const m=row.member,added=b.binding.memberNodeIds.filter(id=>!a.binding.memberNodeIds.includes(id));
  return recovery().sameAnchor(a,b)&&equal(a.capabilities,b.capabilities)&&added.length===1&&added[0]===m?.nodeId
   &&b.binding.memberNodeIds.length===a.binding.memberNodeIds.length+1&&a.binding.memberNodeIds.includes(m.parentNodeId)
   &&equal(m,read.executionMembers?.[m.nodeId])&&m.policy?.contractId===job.id
   &&m.policy.allowedRoles.includes(m.role)&&m.policy.providers.includes(m.provider)
   &&m.capabilities.surface.every(name=>row.parent?.capabilities.surface.includes(name))
   &&row.parent?.nodeId===m.parentNodeId&&equal(m.policy,row.parent.policy);
 }
 if(row.kind==='host-recovery'){
  const s=row.stop,r=row.recovery;
  return equal(a.binding.memberNodeIds,b.binding.memberNodeIds)&&a.binding.launchId!==b.binding.launchId
   &&recovery().confirmed(a,{...b,turn:'running'})&&['running','idle'].includes(b.turn)
   &&r?.taskRevision===a.binding.taskRevision&&s?.action==='host-close'&&s.quiescence==='confirmed'
   &&s.principal?.origin==='native-host-close'&&s.principal.authority==='bound-tree-root'
   &&s.preClose?.idleBoundary===true&&s.preClose.state==='running'&&s.preClose.turn==='idle'&&s.preClose.pauseRequested===false
   &&['actor','treeKey','jobId','nodeId','launchId','taskRevision'].every(k=>s.target?.[k]===a.binding[k])
   &&s.target.threadId===a.conversation.threadId;
 }
 if(row.kind==='native-resume')return row.caller?.kind==='root'&&a.state!=='running'&&a.turn==='none'
   &&equal(a.binding.memberNodeIds,b.binding.memberNodeIds)&&recovery().administrativeConfirmed(a,b);
 // The task's own account had usage again, so its retained conversation was
 // started again on the same task, thread and account; only the launch is new.
 if(row.kind==='usage-return-resume')return equal(a.binding.memberNodeIds,b.binding.memberNodeIds)
   &&a.binding.launchId!==b.binding.launchId&&['paused','stopped','failed'].includes(a.state)&&a.turn==='none'
   &&recovery().confirmed(a,{...b,turn:'running'})&&['running','idle'].includes(b.turn)
   &&['listed','reset-passed','unknown-reset-poll'].includes(row.usageReturn?.basis);
 return false;
}
// Each edge is verified by its own native producer contract. Searching across
// edge kinds composes real transitions; it never fills a missing edge.
function path(original,current,read,job,{afterRevision=0}={}){
 if(!original||!current)return null;
 const taskRows=(read.executionTransitions||[]).filter(r=>validTask(r,read,job)||validNative(r,read,job));
 const accountRows=(job.accountContinuations||[]).filter(r=>validAccount(r,read,job));
 const admins=(read.administrativeResumes||[]).filter(r=>r.before&&r.after&&recovery().administrativeAnchor(r.before,r.after,{...read,administrativeResumes:[r]}));
 const edges=[...taskRows,...accountRows.map(r=>({kind:'account',nativeIndex:job.accountContinuations.indexOf(r),...r.lineageProof})),
   ...admins.map(r=>({kind:'administrative',...r}))];
 const queue=[{snapshot:original,proofs:[],revision:afterRevision}],seen=[];
 while(queue.length){
  const entry=queue.shift(),a=entry.snapshot;
  if(seen.some(s=>anchor(s.snapshot,a)&&s.revision<=entry.revision))continue;seen.push(entry);
  if(anchor(a,current))return entry;
  for(const proof of edges){
   const b=proof.after;
   if(!anchor(a,proof.before)||anchor(a,b)||b.binding.taskRevision<a.binding.taskRevision||proof.controlRevision<=entry.revision)continue;
   queue.push({snapshot:b,proofs:[...entry.proofs,proof],revision:proof.controlRevision});
  }
 }
 return null;
}
module.exports={anchor,member,taskTransitions,path};
