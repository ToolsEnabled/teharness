'use strict';
// Native custody only. Capability bytes cross the private hub socket and the
// 0600 context file; they never enter MCP arguments, principal metadata or logs.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const SCHEMA='ai.toolsenabled/fleet-v6-owner-context/v1';
const verifiedOwners=new WeakMap();
const stable=value=>value&&typeof value==='object'&&!Array.isArray(value)?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+stable(value[key])).join(',')+'}':JSON.stringify(value);
function fail(code,message){throw Object.assign(new Error(message),{code,fleetRefusal:true});}
function nativePlatform(){
 if (!['linux','darwin','win32'].includes(process.platform))
  fail('FLEET_V6_OWNER_PLATFORM_UNQUALIFIED','Private native owner context custody is unavailable on this platform.');
}
function windows(operation,file,value){
 try{
  const custody=require('./windows-v6-custody');
  if(operation==='fresh')return custody.fresh(file);
  if(operation==='write')return custody.write(file,Buffer.from(JSON.stringify(value)+'\n'));
  return parseContext(custody.read(file,path.dirname(file),8192));
 }catch(error){
  if(error.code?.startsWith('FLEET_V6_OWNER_'))throw error;
  const code=error.code==='FLEET_V6_NTFS_EXISTS'?'FILE_EXISTS':error.code==='FLEET_V6_NTFS_MISSING'?'FILE_MISSING':operation==='write'?'FILE_WRITE_UNKNOWN':'FILE_UNSAFE';
  const refusal=Object.assign(new Error('Private NTFS owner context custody refused.'),{code:'FLEET_V6_OWNER_'+code,fleetRefusal:true,nativeCode:error.code});throw refusal;
 }
}
function parseContext(bytes){
 let value;try{value=JSON.parse(bytes.toString('utf8'));}catch{fail('FLEET_V6_OWNER_FILE_MALFORMED','The owner context is not a supported private native record.');}
 if(!value||value.schema!==SCHEMA||Object.keys(value).sort().join(',')!=='binding,capability,issuedAt,ownerId,schema'||typeof value.issuedAt!=='string'||!Number.isFinite(Date.parse(value.issuedAt)))
  fail('FLEET_V6_OWNER_FILE_MALFORMED','The owner context is not a supported private native record.');
 proof({ownerId:value.ownerId,capability:value.capability});binding(value.binding);return value;
}
function binding(value){
 if(!value||value.generation!==6||Object.keys(value).sort().join(',')!=='actor,generation,stateRoot,treeKey'
   ||!['stateRoot','actor','treeKey'].every(key=>typeof value[key]==='string'&&value[key])||!path.isAbsolute(value.stateRoot))
  fail('FLEET_V6_OWNER_BINDING_INVALID','The native owner binding is malformed.');
 return {generation:6,stateRoot:value.stateRoot,actor:value.actor,treeKey:value.treeKey};
}
function sameBinding(left,right){return stable(binding(left))===stable(binding(right));}
function proof(value){
 if(!value||typeof value!=='object'||Object.keys(value).sort().join(',')!=='capability,ownerId'
   ||!/^owner_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.ownerId)
   ||typeof value.capability!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(value.capability))
  fail('FLEET_V6_OWNER_PROOF_INVALID','A valid native owner proof was not presented.');
 return value;
}
const verifier=capability=>crypto.createHash('sha256').update('fleet-v6-owner-context-v1\0').update(capability).digest();
function createIssuer(db,nativeBinding){
 const scoped=binding(nativeBinding),scope=stable(scoped);
 db.exec('CREATE TABLE IF NOT EXISTS native_owners (id TEXT PRIMARY KEY,binding TEXT NOT NULL,verifier BLOB NOT NULL,created_at TEXT NOT NULL,revoked_at TEXT) WITHOUT ROWID');
 const get=id=>db.prepare('SELECT * FROM native_owners WHERE id=?').get(id);
 const active=id=>{try{const row=get(id);return Boolean(row&&row.binding===scope&&!row.revoked_at);}catch{return false;}};
 function authenticate(input){
  nativePlatform();const supplied=proof(input),row=get(supplied.ownerId),digest=verifier(supplied.capability);
  if(!row||row.binding!==scope||row.verifier.length!==digest.length||!crypto.timingSafeEqual(Buffer.from(row.verifier),digest))
   fail('FLEET_V6_OWNER_PROOF_INVALID','The native owner proof does not match this bound issuer.');
  if(row.revoked_at)fail('FLEET_V6_OWNER_REVOKED','This native owner context was revoked; it cannot adopt or resume work.');
  const owner=Object.freeze({principalId:row.id,actor:scoped.actor,origin:'native-durable-owner-context',authority:'native-issued-capability',externalCaller:'unknown',ownerIssuedAt:row.created_at,ownerBinding:Object.freeze({...scoped})});
  verifiedOwners.set(owner,()=>active(row.id));return owner;
 }
 return Object.freeze({
  issue(){nativePlatform();const ownerId='owner_'+crypto.randomUUID(),capability='Bearer '+crypto.randomBytes(32).toString('base64url'),issuedAt=new Date().toISOString();
   db.prepare('INSERT INTO native_owners(id,binding,verifier,created_at,revoked_at) VALUES(?,?,?,?,NULL)').run(ownerId,scope,verifier(capability),issuedAt);
   return {schema:SCHEMA,ownerId,capability,binding:{...scoped},issuedAt};},
  authenticate,
  revoke(input){const owner=authenticate(input);db.prepare('UPDATE native_owners SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(new Date().toISOString(),owner.principalId);return{ownerId:owner.principalId,status:'revoked'};}
 });
}
function authenticated(owner){const isActive=owner&&verifiedOwners.get(owner);return isActive&&isActive()?{owner,isActive}:null;}
function parent(file,{create=false}={}){
 nativePlatform();if(typeof file!=='string'||!path.isAbsolute(file)||path.resolve(file)!==file)fail('FLEET_V6_OWNER_FILE_UNSAFE','Use an absolute native owner context path without aliases.');
 const folder=path.dirname(file);
 if(create)try{fs.mkdirSync(folder,{recursive:true,mode:0o700});}catch{fail('FLEET_V6_OWNER_FILE_UNSAFE','The private context directory could not be established.');}
 let stat;try{stat=fs.lstatSync(folder);}catch{fail('FLEET_V6_OWNER_FILE_MISSING','The private owner context directory is missing.');}
 let real;try{real=fs.realpathSync(folder);}catch{fail('FLEET_V6_OWNER_FILE_UNSAFE','The private context directory changed.');}
 if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||(stat.mode&0o7777)!==0o700||real!==folder)
  fail('FLEET_V6_OWNER_FILE_UNSAFE','The owner context requires its own private 0700 directory without symlinks.');
 return folder;
}
function assertFresh(file){if(process.platform==='win32')return windows('fresh',file);parent(file,{create:true});try{fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return;throw error;}fail('FLEET_V6_OWNER_FILE_EXISTS','The owner context already exists; it was preserved and no replacement was issued.');}
// Darwin has no /proc/self/fd directory traversal. Pin the directory as the
// child's cwd and independently match it to the inherited open descriptor.
function macFile(operation,file,value){
 parent(file,{create:operation==='write'});
 const folder=path.dirname(file);
 const dir=fs.openSync(folder,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
 try{
  const result=require('node:child_process').spawnSync(process.execPath,
   [__filename,operation,path.basename(file)],{
    cwd:folder,stdio:['pipe','pipe','ignore',dir],env:{},timeout:5000,maxBuffer:16384,
    input:operation==='write'?JSON.stringify(value):undefined
   });
  if(result.status!==0){
   const code=result.stdout?.toString();
   if(/^FLEET_V6_OWNER_[A-Z_]+$/.test(code||''))fail(code,'Private owner context operation refused.');
   fail(operation==='write'?'FLEET_V6_OWNER_FILE_WRITE_UNKNOWN':'FLEET_V6_OWNER_FILE_UNSAFE','The private context operation was not confirmed.');
  }
  if(operation==='read')return parseContext(result.stdout);
 }finally{fs.closeSync(dir);}
}
function verifyMacAcl(name){
 const result=require('node:child_process').spawnSync('/bin/ls',['-lde',name],{encoding:'utf8',env:{LC_ALL:'C'},timeout:3000});
 if(result.status!==0||/^[ \t]*\d+:.*\ballow\b/m.test(result.stdout))
  fail('FLEET_V6_OWNER_FILE_UNSAFE','Private owner context custody requires owner-only access.');
}
function macFileChild(operation,leaf){
 if(process.platform!=='darwin'||!['read','write'].includes(operation)||!leaf||leaf==='.'||leaf==='..'||leaf!==path.basename(leaf))
  fail('FLEET_V6_OWNER_FILE_UNSAFE','Invalid native file operation.');
 const pinned=fs.fstatSync(3,{bigint:true}),cwd=fs.statSync('.',{bigint:true});
 if(!cwd.isDirectory()||cwd.dev!==pinned.dev||cwd.ino!==pinned.ino||cwd.uid!==BigInt(process.getuid())||(cwd.mode&0o7777n)!==0o700n)
  fail('FLEET_V6_OWNER_FILE_UNSAFE','Private directory identity changed.');
 verifyMacAcl('.');
 const name='./'+leaf;
 if(operation==='read'){
  const fd=fs.openSync(name,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW);
  try{
   verifyMacAcl(name);
   const before=fs.fstatSync(fd,{bigint:true});
   if(!before.isFile()||before.nlink!==1n||before.uid!==BigInt(process.getuid())||(before.mode&0o7777n)!==0o600n||before.size>8192n)
    fail('FLEET_V6_OWNER_FILE_UNSAFE','Private file metadata refused.');
   const bytes=Buffer.alloc(8193),length=fs.readSync(fd,bytes,0,bytes.length,0),after=fs.fstatSync(fd,{bigint:true});
   if(BigInt(length)!==before.size||after.ctimeNs!==before.ctimeNs||after.size!==before.size)
    fail('FLEET_V6_OWNER_FILE_UNSAFE','Private file changed during read.');
   const payload=bytes.subarray(0,length);parseContext(payload);fs.writeSync(1,payload);
  }finally{fs.closeSync(fd);}
 }else{
  const input=fs.readFileSync(0);parseContext(input);
  const fd=fs.openSync(name,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try{verifyMacAcl(name);fs.writeFileSync(fd,input);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fs.fsyncSync(3);
 }
}
if(require.main===module){
 try{macFileChild(process.argv[2],process.argv[3]);}
 catch(error){const code=error.fleetRefusal?error.code:error.code==='EEXIST'?'FLEET_V6_OWNER_FILE_EXISTS':error.code==='ENOENT'?'FLEET_V6_OWNER_FILE_MISSING':process.argv[2]==='write'?'FLEET_V6_OWNER_FILE_WRITE_UNKNOWN':'FLEET_V6_OWNER_FILE_UNSAFE';fs.writeSync(1,code);process.exitCode=1;}
}
function readContext(file){
 if(process.platform==='darwin')return macFile('read',file);
 if(process.platform==='win32')return windows('read',file);
 parent(file);let fd;
 try{
  let first;try{first=fs.lstatSync(file);}catch{fail('FLEET_V6_OWNER_FILE_MISSING','The owner context file is missing.');}
  if(!first.isFile()||first.isSymbolicLink()||first.nlink!==1||first.uid!==process.getuid()||(first.mode&0o7777)!==0o600||first.size>8192)
   fail('FLEET_V6_OWNER_FILE_UNSAFE','The owner context must be a private 0600 regular file owned by this native user.');
  const dir=fs.openSync(path.dirname(file),fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  try{const directory=fs.fstatSync(dir);if(directory.uid!==process.getuid()||(directory.mode&0o7777)!==0o700)fail('FLEET_V6_OWNER_FILE_UNSAFE','The private context directory changed.');fd=fs.openSync('/proc/self/fd/'+dir+'/'+path.basename(file),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);}finally{fs.closeSync(dir);}
  const actual=fs.fstatSync(fd);
  if(actual.dev!==first.dev||actual.ino!==first.ino||actual.nlink!==1||(actual.mode&0o7777)!==0o600||actual.uid!==process.getuid())
   fail('FLEET_V6_OWNER_FILE_UNSAFE','The owner context changed during its private read.');
  const bytes=Buffer.alloc(8193),length=fs.readSync(fd,bytes,0,bytes.length,0),after=fs.fstatSync(fd);
  if(length>8192||after.size!==actual.size||after.mtimeMs!==actual.mtimeMs||after.uid!==process.getuid()||(after.mode&0o7777)!==0o600||after.nlink!==1)fail('FLEET_V6_OWNER_FILE_UNSAFE','The owner context changed during its bounded private read.');
  let value;try{value=JSON.parse(bytes.subarray(0,length).toString('utf8'));}catch{fail('FLEET_V6_OWNER_FILE_MALFORMED','The owner context is not a supported private native record.');}
  if(!value||value.schema!==SCHEMA||Object.keys(value).sort().join(',')!=='binding,capability,issuedAt,ownerId,schema'||typeof value.issuedAt!=='string'||!Number.isFinite(Date.parse(value.issuedAt)))
   fail('FLEET_V6_OWNER_FILE_MALFORMED','The owner context is not a supported private native record.');
  proof({ownerId:value.ownerId,capability:value.capability});binding(value.binding);return value;
 }catch(error){if(error.fleetRefusal)throw error;fail('FLEET_V6_OWNER_FILE_UNSAFE','The private owner context could not be read safely.');}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function writeContext(file,value){
 if(process.platform==='darwin'){assertFresh(file);return macFile('write',file,value);}
 if(process.platform==='win32'){
  assertFresh(file);if(value?.schema!==SCHEMA)fail('FLEET_V6_OWNER_ISSUANCE_UNKNOWN','The native issuer did not confirm an owner context.');
  parseContext(Buffer.from(JSON.stringify(value)));return windows('write',file,value);
 }
 assertFresh(file);if(value?.schema!==SCHEMA)fail('FLEET_V6_OWNER_ISSUANCE_UNKNOWN','The native issuer did not confirm an owner context.');
 proof({ownerId:value.ownerId,capability:value.capability});binding(value.binding);let fd;
 try{const dir=fs.openSync(path.dirname(file),fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);try{const directory=fs.fstatSync(dir);if(directory.uid!==process.getuid()||(directory.mode&0o7777)!==0o700)fail('FLEET_V6_OWNER_FILE_UNSAFE','The private context directory changed.');fd=fs.openSync('/proc/self/fd/'+dir+'/'+path.basename(file),fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);fs.writeFileSync(fd,JSON.stringify(value)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.fsyncSync(dir);}finally{fs.closeSync(dir);}}
 catch{fail('FLEET_V6_OWNER_FILE_WRITE_UNKNOWN','The owner context file write was not confirmed; preserve it and do not replace an existing context.');}finally{if(fd!==undefined)fs.closeSync(fd);}
}
module.exports=Object.freeze({SCHEMA,binding,sameBinding,createIssuer,authenticated,assertFresh,readContext,writeContext});
