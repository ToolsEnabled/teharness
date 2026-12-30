import {execFile} from 'node:child_process';
import {readFile, realpath} from 'node:fs/promises';
import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {workspaceProfile} from '../bin/workspace-session.mjs';
import path from 'node:path';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import os from 'node:os';
import { userStateDirectory } from './lib/state-migration.mjs';
import {projectTesiSpaces} from './lib/tesi-workspace-catalog.mjs';
const exec = promisify(execFile);
const sessions = new Map();

function fail(status,message) { return Object.assign(new Error(message),{status}); }
function request(port,route,headers={},body) {
  return new Promise((resolve,reject) => {
    const origin='http://localhost:'+port;
    const req=http.request({hostname:'127.0.0.1',port,path:route,method:body?'POST':'GET',headers:{
      host:'localhost:'+port,origin,...headers,...(body?{'content-type':'application/json'}:{})
    }},res=>{
      const chunks=[];let size=0;
      res.on('error',reject);
      res.on('data',chunk=>{size+=chunk.length;if(size>3_000_000){res.destroy(fail(502,'Workspace response exceeded its size limit'));return;}chunks.push(chunk);});
      res.on('end',()=>{
        let data;
        try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{data=null;}
        resolve({status:res.statusCode,data,registry:res.headers['x-tesi-workspace-authority']==='registry'});
      });
    });
    req.on('error',()=>reject(fail(503,'The local TECI workspace service is unavailable')));
    req.setTimeout(22000,()=>req.destroy());
    req.end(body?JSON.stringify(body):undefined);
  });
}

// The caller's native TECI session supplies identity. A desktop window receives
// an opaque workspace-only handle. Recheck the upstream session on every use.
const cookieName = 'teharness_workspace';
function cookieValue(req, name) {
  const matches=(req.headers.cookie || '').split(';').map(s=>s.trim()).filter(s=>s.startsWith(name+'='));
  if(matches.length!==1)return null;
  const value=matches[0].slice(name.length+1);
  return /^[a-zA-Z0-9_-]{16,512}$/.test(value)?value:null;
}
async function caller(stateDir, req, profile, legacy, createHandle = false) {
  if (profile && 'http://' + req.headers.host !== profile.harnessOrigin)
    throw fail(403, 'Use the configured TEHarness address.');
  const nativeName = profile ? 'tesi_local_' + profile.instance : legacy.cookieName;
  const instance = nativeName.slice('tesi_local_'.length);
  const handle=cookieValue(req,cookieName);
  const now=Date.now();
  for(const [key,entry] of sessions)if(entry.expires<=now)sessions.delete(key);
  const stored=sessions.get(handle);
  const credential=cookieValue(req,nativeName) || (!createHandle && stored?.stateDir===stateDir && profile && stored?.instance===instance && stored.credential);
  if(!credential)throw fail(401,'Open Workspaces from your signed-in TECI profile.');
  const describe = profile ? JSON.parse((await exec(process.execPath,
    [profile.ctl, 'describe', '--instance', instance], {timeout:8000})).stdout)
    : {instance, port:Number(new URL(legacy.origin).port)};
  if (describe.instance !== instance || !Number.isInteger(describe.port) ||
      (legacy && (legacy.cookieName !== nativeName || Number(new URL(legacy.origin).port) !== describe.port)))
    throw fail(503, 'TECI profile mismatch.');
  const headers={cookie:nativeName+'='+credential};
  const session=await request(describe.port,'/api/local/session',headers);
  if(session.status!==200 || session.data?.instanceName!==instance || !session.data?.conversationId || (profile && session.data.conversationId!==describe.conversationId) || !session.data.csrfToken)
    throw fail(401,'The TECI workspace session has expired.');
  if(createHandle) {
    const key=randomBytes(32).toString('base64url');
    sessions.set(key,{credential,instance:profile.instance,stateDir,expires:now+8*3600000});
    return {key};
  }
  return {instance,port:describe.port,headers,csrfToken:session.data.csrfToken};
}
function portal(session,route,body) {
  return request(session.port,route,{...session.headers,'x-csrf-token':session.csrfToken},body);
}
function segment(s){ return typeof s==='string' && s.length>0 && s.length<=255 && s!=='.' && s!=='..' && !/[\/\\\x00-\x1f\x7f]/.test(s); }
function children(rows, prefix) {
  if(!Array.isArray(rows))throw fail(502,'The native folder returned an unexpected listing');
  return rows.filter(row=>segment(row.name)).flatMap(row=>{
    const type=row.kind||row.type;
    const normalized=['dir','directory','folder'].includes(type)?'directory':type==='file'?'file':null;
    return normalized?[{name:row.name,type:normalized,path:prefix+'/'+row.name}]:[];
  });
}
async function existingCatalog(session) {
  const reply=await portal(session,'/api/workspaces/spaces');
  if(reply.status!==200||!Array.isArray(reply.data?.spaces))throw fail(reply.status>=400?reply.status:502,'The owner workspace catalog is unavailable');
  if(!reply.registry)throw fail(503,'TECI could not confirm current workspace membership.');
  const ids = reply.data.spaces.map(space => space?.id);
  if (ids.some(id => !/^uws_[a-zA-Z0-9_-]{1,76}$/.test(id)) || new Set(ids).size !== ids.length)
    throw fail(502, 'Invalid TECI workspace catalog.');
  return reply.data.spaces;
}
function drives(space) {
  const pairs=Array.isArray(space.attachedPairIds)?space.attachedPairIds:[];
  const computers=Array.isArray(space.computers)?space.computers:[];
  const roots=space.includeTesiComputer?[{name:'TECI computer',path:'tesi',type:'directory',source:'tesi'}]:[];
  for(const pairId of pairs) {
    if (!segment(pairId) || pairId === 'tesi') throw fail(502, 'Invalid paired computer ID');
    const computer=computers.find(c=>c.pairId===pairId || c.id===pairId)||{};
    roots.push({name:computer.label||computer.name||computer.deviceName||pairId,path:pairId,type:'directory',source:'connected'});
  }
  return roots;
}
async function browse(session,space,url) {
  const relative=url.searchParams.get('path')||'', after=url.searchParams.get('after')||'';
  const roots=drives(space);
  if(!relative)return {ok:true,workspaceId:space.id,path:'',entries:roots,nextAfter:null};
  const parts=relative.split('/');
  if(relative.length>1024||!parts.every(segment)||after&&!segment(after))throw fail(400,'Invalid folder selection');
  const [root,...tail]=parts;
  if(!roots.some(r=>r.path===root))throw fail(403,'This computer is outside the selected workspace');
  if(root==='tesi') {
    if(typeof space.fenced!=='boolean' || typeof space.ownerDefault!=='boolean')
      throw fail(503,'TECI could not verify the workspace folder.');
    let base=space.fenced?'/home/user/workspace':'/var/lib/tesi/state/instance/workspace';
    if(!space.fenced && !space.ownerDefault){
      if(!segment(space.folderName))throw fail(503,'TECI could not verify the workspace folder.');
      base+='/'+space.folderName;
    }
    const full=[base,...tail].join('/');
    const params=new URLSearchParams({space:space.id,path:full,...(after?{after}:{})});
    const reply=await portal(session,'/api/computer/files?'+params);
    if(reply.status!==200||reply.data?.ok!==true||!reply.data.folderIdentity)throw fail(reply.status>=400?reply.status:502,'The workspace Files service could not read this folder');
    return {ok:true,workspaceId:space.id,path:relative,entries:children(reply.data.entries,relative),nextAfter:reply.data.next||null};
  }
  if(after)throw fail(400,'This connected folder has no paging cursor');
  const nativeStateBase = process.env.TEHARNESS_NATIVE_STATE_DIR
    ? path.resolve(process.env.TEHARNESS_NATIVE_STATE_DIR)
    : path.join(path.dirname(userStateDirectory()), 'teharness-native');
  const stateDir = path.join(nativeStateBase, 'instances', session.instance);
  const registry=JSON.parse(await readFile(path.join(stateDir,'computers.json'),'utf8'));
  const row=registry.computers.find(computer=>computer.connectedPairId===root);
  const args=row?.probe?.args || row?.dispatch?.args || [];
  function arg(name){const i=args.indexOf(name);return i<0?null:args[i+1];}
  const brokerUrl=arg('--broker'),tokenFile=arg('--token-file');
  if(!brokerUrl||!tokenFile)throw fail(503,'This computer has no available native Files connection');
  const tree=await realpath(path.join(stateDir,'releases/current/tree'));
  const {createGuestDeviceAdapter}=await import(pathToFileURL(path.join(tree,'connected-computer/guest-connected-computer.mjs')).href);
  const device=createGuestDeviceAdapter({brokerUrl,tokenFile,spaceId:space.id,allowedPairIds:[root]});
  const result=await device.call('connected_computer_list',{pairId:root,path:tail.join('/')});
  if(result.isError)throw fail(503,'The paired computer could not open this folder');
  const data=JSON.parse(result.content[0].text);
  return {ok:true,workspaceId:space.id,path:relative,entries:children(data.entries||data.files||data.items,relative),nextAfter:null};
}
export async function serveWorkspaceFiles({tesiProfile, stateDir,req,res,url,bodyObject,sendJson,workspaceInventory}) {
  const route=/^\/api\/workspace-files(?:\/(uws_[a-zA-Z0-9_-]{1,76})\/folders)?$/.exec(url.pathname);
  const bootstrap=url.pathname==='/api/workspace-files/session';
  const devicesRoute = url.pathname === '/api/workspace-files/computers';
  if(!route&&!bootstrap&&!devicesRoute)return false;
  res.setHeader('Vary', 'Cookie');
  res.setHeader('Cache-Control', 'private, no-store');
  for (const key of url.searchParams.keys()) {
    const allowed = devicesRoute ? key === 'workspaceId' : route?.[1] && ['path', 'after'].includes(key);
    if (!allowed || url.searchParams.getAll(key).length !== 1)
      throw fail(400, 'Unexpected workspace Files parameter.');
  }
  const profile = await workspaceProfile(path.join(stateDir, 'workspace-session.json'));
  if (!profile && !tesiProfile) {
    if (req.method !== 'GET' || !route || route[1]) throw fail(404, 'No TECI workspace linked.');
    sendJson(res, 200, {ok:true, linked:false, canCreate:false, workspaces:[]});
    return true;
  }
  if (bootstrap) {
    if (!profile || req.method !== 'POST' || req.headers.origin !== 'http://'+req.headers.host) throw fail(403,'Local client required.');
    const {key} = await caller(stateDir,req,profile,tesiProfile,true);
    sendJson(res,200,{ok:true,handle:key});
    return true;
  }
  const session = await caller(stateDir,req,profile,tesiProfile);
  if(!['GET','POST'].includes(req.method)){sendJson(res,405,{ok:false,error:'Method unavailable'});return true;}
  if (devicesRoute) {
    if (req.method !== 'GET') throw fail(405, 'Workspace computers are read-only');
    const workspaceId = url.searchParams.get('workspaceId') || '';
    if (!/^uws_[a-zA-Z0-9_-]{1,76}$/.test(workspaceId)) throw fail(400, 'Invalid workspace ID');
    const space = (await existingCatalog(session)).find(row => row.id === workspaceId);
    if (!space) throw fail(403, 'This workspace is unavailable');
    const inventory = space.role === 'owner' && workspaceInventory ? await workspaceInventory(space.id) : null;
    const registered = new Map((inventory?.status === 200 ? inventory.body.devices : []).map(row => [row.id, row]));
    const attached = new Set(space.attachedPairIds || []);
    const devices = (space.computers || []).flatMap(row => {
      const id = row.pairId || row.id;
      if (!attached.has(id)) return [];
      const device = registered.get(id);
      return [{id, name: row.label || row.name || id, status: device?.status || 'unknown',
        workAllowed: device?.workAllowed === true && row.allowWorkers === true}];
    });
    if (space.role === 'owner' && space.isDefault && space.includeTesiComputer && registered.has('local'))
      devices.unshift(registered.get('local'));
    const latest = (await existingCatalog(session)).find(row => row.id === space.id);
    if (JSON.stringify(space) !== JSON.stringify(latest)) throw fail(403, 'The workspace permissions changed.');
    sendJson(res, 200, {ok:true, workspaceId:space.id, devices});
    return true;
  }
  const upgraded=url.pathname.replace('/api/workspace-files','/api/teharness/workspaces')+url.search;
  if(req.method==='POST'){
    if(route[1])throw fail(405,'Folder selection is read-only');
    if(req.headers.origin!=='http://'+req.headers.host || req.headers['x-csrf-token']!==session.csrfToken)throw fail(403,'A local UI action is required');
    const reply=await portal(session,upgraded,await bodyObject(req));
    if(reply.status===404)throw fail(501,'Workspace creation is unavailable on this version of the owner portal');
    sendJson(res,reply.status,reply.data || {ok:false,error:'Workspace service returned an invalid response'});return true;
  }
  const current=await portal(session,upgraded);
  if(current.status===200&&current.data?.ok===true) {
    if (route[1] && (current.data.workspaceId !== route[1] ||
        current.data.path !== (url.searchParams.get('path') || '') || !Array.isArray(current.data.entries)))
      throw fail(502, 'TECI returned a different workspace folder.');
    sendJson(res,200,route[1]?current.data:{...current.data,csrfToken:session.csrfToken,canCreate:current.data.canCreate !== false});return true;
  }
  if(current.status!==404 && !(current.status===200&&!current.data)) throw fail(current.status>=400?current.status:502,'Workspace service could not complete the request');
  if(route[1]) {
    const capabilities=await portal(session,'/api/teharness/workspaces');
    if(capabilities.status!==404 && !(capabilities.status===200&&!capabilities.data))
      throw fail(current.status>=400?current.status:502,'TECI could not open the requested workspace folder.');
  }
  const spaces=await existingCatalog(session);
  if(!route[1]) {
    const catalog = projectTesiSpaces(spaces, 'http://127.0.0.1:' + session.port);
    sendJson(res,200,{ok:true,csrfToken:session.csrfToken,canCreate:false,...catalog});return true;
  }
  const space=spaces.find(row=>row.id===route[1]);
  if(!space)throw fail(403,'This workspace is unavailable');
  const listing=await browse(session,space,url);
  const latest=(await existingCatalog(session)).find(row=>row.id===space.id);
  if(!latest || latest.role!==space.role || latest.folderName!==space.folderName ||
     latest.fenced!==space.fenced || latest.ownerDefault!==space.ownerDefault ||
     latest.includeTesiComputer!==space.includeTesiComputer ||
     JSON.stringify(latest.attachedPairIds)!==JSON.stringify(space.attachedPairIds))
    throw fail(403,'The workspace folder permissions changed.');
  sendJson(res,200,listing);return true;
}
