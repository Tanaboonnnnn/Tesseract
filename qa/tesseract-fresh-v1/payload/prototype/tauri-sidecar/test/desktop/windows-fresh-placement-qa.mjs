// Deliberately not a user/production script. No live providers or account changes.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';

assert(process.platform==='win32'&&process.arch==='x64'&&process.env.CI==='true'&&process.env.GITHUB_ACTIONS==='true'&&
  process.env.RUNNER_ENVIRONMENT==='github-hosted'&&process.env.TESSERACT_FRESH_ONLY_QA==='1','Approved disposable runner only');
assert.equal(process.argv.length,2,'No installer or profile overrides are allowed');
const exec=promisify(execFile);
const pwsh=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const wd=fileURLToPath(new URL('../../src-tauri/target/fresh-only-qa/x86_64-pc-windows-msvc/release/bundle/nsis/',import.meta.url));
const proof=JSON.parse(await fs.readFile(path.join(wd,'fresh-qa-build.json'),'utf8'));
assert.equal(proof.type,'unsigned-nsis-tesseract-fresh-qa-only');
assert.match(proof.filename,/^[A-Za-z0-9_. -]+x64-setup\.exe$/);
const setup=path.join(wd,proof.filename);
const hash=buf=>createHash('sha256').update(buf).digest('hex');
const same=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
const local=(await exec(pwsh,['-NoProfile','-NonInteractive','-Command',
  "[Environment]::GetFolderPath('LocalApplicationData')"],{timeout:2000})).stdout.trim();
const nativeHome=(await exec(pwsh,['-NoProfile','-NonInteractive','-Command',
  "[Environment]::GetFolderPath('UserProfile')"],{timeout:2000})).stdout.trim();
assert(path.win32.isAbsolute(local)&&path.win32.isAbsolute(nativeHome)&&same(local,path.join(nativeHome,'AppData','Local')));
assert.equal(path.win32.parse(local).root.toLowerCase(),'c:\\',
  'Owned Windows installed fixture must use hosted C: profile on the same physical volume as selected Documents');
const ownPath=path.join(local,'Tesseract Desktop Candidate','tesseract-desktop-candidate.exe');
const configRoot=path.join(local,'Tesseract Desktop Candidate Data');
const normal=path.join(configRoot,'workspace');
const state=path.join(configRoot,'.workspace-location-v1');
const importStage=path.join(configRoot,'.candidate-import-AaBbCcDdEeFfGgHh12');
const stale=path.join(importStage,'workspace','abandoned-synthetic.txt');
const oldSide=path.join(configRoot,'sidecar-profile','old-provider-sentinel.txt');
const oldView=path.join(configRoot,'webview-profile','old-webview-sentinel.txt');
const fixture=path.join(nativeHome,'Documents','Tesseract QA '+randomUUID());
const picked=path.join(fixture,'Study selected ไทย');
const port=24320,origin='http://127.0.0.1:'+port;
const present=async p=>fs.lstat(p).then(()=>true, e=>{if(e.code==='ENOENT')return false;throw e});
async function closed(){
 return new Promise(resolve=>{
   const sock=net.connect({port,host:'127.0.0.1'});
   sock.once('connect',()=>{sock.destroy();resolve(false)});
   sock.once('error',e=>resolve(e.code==='ECONNREFUSED'));
   sock.setTimeout(500,()=>{sock.destroy();resolve(false)});
 });
}
async function until(label,read,ms=18000){
 const stop=Date.now()+ms;
 do{const hit=await read();if(hit)return hit;await sleep(150)}while(Date.now()<stop);
 throw Error(label);
}
function own(file,args,opts={}){
 const child=spawn(file,args,{cwd:path.dirname(file),stdio:'ignore',...opts});
 child.done=new Promise(resolve=>{child.once('error',()=>resolve(-1));child.once('exit',code=>resolve(code));});
 return child;
}
async function boundedExit(child,ms){
 let handle;
 try{return await Promise.race([child.done,new Promise(resolve=>{handle=setTimeout(()=>resolve(undefined),ms)})]);}
 finally{clearTimeout(handle)}
}
async function api(relative,opts={}){
 const res=await fetch(origin+'/api/'+relative,{redirect:'error',signal:AbortSignal.timeout(3000),...opts});
 return res;
}
async function expectSession(root){
 const wanted=hash(Buffer.from(root.toLowerCase()));
 return until('Exact owned installed workspace did not answer',async()=>{
   const body=await api('session').then(r=>r.json()).catch(()=>null);
   return body?.app==='tesseract'&&body.local===true&&body.desktop?.workspace===wanted?body:null;
 });
}
let current;
async function start(){
 assert(!current&&await closed(),'Refusing existing listener or owned child');
 current=own(ownPath,[]);
 assert(current.pid);
}
async function quit(){
 if(!current)return;
 await exec(pwsh,['-NoProfile','-NonInteractive','-Command',String.raw`
   $p=Get-Process -Id ([int]$env:TESS_QA_PID);
   if($p.Path -ne $env:TESS_QA_EXE -or $p.MainWindowHandle -eq 0 -or !$p.CloseMainWindow()){
     throw 'Refusing to dispatch close outside the verified owned shell'
   }`],{env:{...process.env,TESS_QA_PID:String(current.pid),TESS_QA_EXE:ownPath},timeout:5000});
 assert.equal(await boundedExit(current,18000),0,'Owned installed Shell did not exit');
 current=null;
 await until('Shell backend did not stop',closed);
}
async function picker(mode,source){
 assert(current?.pid);
 const script=fileURLToPath(new URL('./windows-fresh-placement-picker-qa.ps1',import.meta.url));
 const args=['-NoLogo','-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',
   script,'-OwnedPid',String(current.pid),'-Mode',mode];
 if(source)args.push('-Source',source);
 const stdout=(await exec(pwsh,args,{timeout:42000,maxBuffer:128*1024})).stdout;
 assert.equal(stdout.trim(),'NATIVE_PICKER_'+mode.toUpperCase());
}
async function untouched(){
 for(const file of [stale,oldSide,oldView])assert.equal(await fs.readFile(file,'utf8'),'synthetic sentinel');
}
async function blankProviders(){
 const drive=await api('drive').then(r=>r.json());
 assert.equal(drive.account,null);
 assert.equal(drive.folder,null);
 assert.equal(drive.pendingAuth,false);
 assert.notEqual(drive.phase,'syncing');
 const calendar=await api('google').then(r=>r.json());
 assert.equal(calendar.connected,false);
 const gemini=await api('gemini').then(r=>r.json());
 assert.equal(gemini.available,true);assert.equal(gemini.on,false);assert.equal(gemini.authorized,false);
 assert.equal(gemini.url,undefined);
 const mcp=await api('local-mcp').then(r=>r.json());
 assert.equal(mcp.available,true);assert.equal(mcp.on,false);assert.equal(mcp.remembered,false);
}
assert(!await present(configRoot)&&!await present(ownPath)&&await closed(),'Expected entirely fresh runner profile/install');
const setupBytes=await fs.readFile(setup);
assert.equal(setupBytes.length,proof.setupBytes);assert.equal(hash(setupBytes),proof.setupSha256);
try{
 // A genuine ordinary old scope: same released markers, fixed existing study directory,
 // and three unrelated sentinels. Only fixture paths below are ours to rename.
 await Promise.all([path.dirname(stale),path.dirname(oldSide),path.dirname(oldView),normal,picked].map(x=>fs.mkdir(x,{recursive:true})));
 for(const file of [stale,oldSide,oldView])await fs.writeFile(file,'synthetic sentinel',{flag:'wx'});
 for(const file of [path.join(importStage,'.candidate-import-owner-v1'),path.join(configRoot,'.candidate-state-v1'),
    path.join(normal,'.tesseract-prototype-workspace'),path.join(configRoot,'sidecar-profile','.candidate-sidecar-profile-v1'),
    path.join(configRoot,'webview-profile','.candidate-webview-profile-v1')])await fs.writeFile(file,'',{flag:'wx'});
 const oldDatabase=path.join(normal,'.classroom','classroom.sqlite');
 await fs.mkdir(path.dirname(oldDatabase));
 const seed=await fs.readFile(new URL('../migration/rc3-classroom.sql',import.meta.url),'utf8');
 const db=new DatabaseSync(oldDatabase);
 try{db.exec(seed)}finally{db.close()}
 const oldStudyHash=hash(await fs.readFile(oldDatabase));
 const install=own(setup,['/S'],{windowsHide:true});
 const rc=await boundedExit(install,140000);
 if(rc===undefined)install.kill();
 assert.equal(rc,0,'QA installer failed');
 assert.equal(hash(await fs.readFile(path.join(path.dirname(ownPath),'p5','tesseract-p5-manifest.v1'))),proof.p5ManifestSha256);
 assert.equal(hash(await fs.readFile(path.join(path.dirname(ownPath),'tesseract-sidecar.exe'))),proof.sidecarSha256);
 await untouched();assert.equal(hash(await fs.readFile(oldDatabase)),oldStudyHash,'Installer changed the existing study file');
 await start();await expectSession(normal);
 const prior=await api('classroom/drafts').then(r=>r.json());
 assert(prior.some(d=>d.revision_id==='17cd43eb-1bbf-4dfc-9320-ca5c4e17ed1c'));
 await quit();await untouched();assert(!await present(state));
 const savedLegacy=path.join(fixture,'old-legacy-workspace-retained');
 await fs.rename(normal,savedLegacy);
 const savedDbHash=hash(await fs.readFile(path.join(savedLegacy,'.classroom','classroom.sqlite')));
 await start();
 await picker('cancel');
 assert(await closed()&&!await present(state));
 await picker('unsafe',configRoot); // known protected parent must be rejected before writing new state
 assert(await closed()&&!await present(state));await untouched();
 await picker('choose',picked);
 const dest=await until('Expected exactly one new synthetic destination',async()=>{
   const sub=(await fs.readdir(picked)).filter(x=>/^Tesseract Workspace [a-f0-9]{32}$/.test(x));
   assert(sub.length<=1);
   return sub.length?path.join(picked,sub[0]):null;
 });
 await expectSession(dest);await blankProviders();await untouched();
 const course={schema_version:1,course_id:'fresh-native-picker-qa',title:'QA fixture',language:'en',
   sources:[{id:'s',title:'Synthetic',url:'https://example.invalid/fixture',accessed_on:'2026-12-17',rights:'reference-only',summary:'Synthetic only.'}],
   lessons:[{id:'l',title:'Study test',objective:'Prove exact reopened workspace',source_ids:['s'],blocks:[{type:'text',markdown:'Generated fixture.'}],
    questions:[{id:'q',type:'single',prompt:'Select Yes',choices:['Yes','No'],correct:[0],explanation:'Synthetic.'}]}]};
 const response=await api('classroom/import',{method:'POST',headers:{origin,'content-type':'application/json'},
   body:JSON.stringify({format:'json',contents:Buffer.from(JSON.stringify(course)).toString('base64'),confirm:true,request_id:'native-picker-'+randomUUID()})});
 assert.equal(response.status,201);const revision=(await response.json()).revision_id;
 assert(revision&&await present(path.join(dest,'.classroom','classroom.sqlite')));
 await quit();await start();await expectSession(dest);
 const drafts=await api('classroom/drafts').then(r=>r.json());
 assert(drafts.some(d=>d.revision_id===revision));await blankProviders();await quit();await untouched();
 assert(await present(path.join(savedLegacy,'.tesseract-prototype-workspace'))&&!await present(normal));
 assert.equal(hash(await fs.readFile(path.join(savedLegacy,'.classroom','classroom.sqlite'))),savedDbHash);
 // Negative: replace only the generated test profile name with a junction;
 // keep its original intact. Do not accept alternate profile or fall back.
 const privateProfile=path.join(state,'fresh-provider-profile-v1');
 const profileSaved=path.join(state,'fixture-retained-not-in-use');
 await fs.rename(privateProfile,profileSaved);
 await fs.symlink(path.join(configRoot,'sidecar-profile'),privateProfile,'junction');
 await start();
 await until('Expected owned blocked setup without backend',async()=>{
   if(!await closed())throw Error('Replaced profile launched a backend');
   const label=await exec(pwsh,['-NoProfile','-NonInteractive','-Command',
     '(Get-Process -Id '+current.pid+').MainWindowTitle'],{timeout:2000}).then(x=>x.stdout.trim(),()=>null);
   return label==='Candidate workspace already exists';
 });
 await quit();await untouched();assert(await present(profileSaved)&&!await present(normal));
 console.log('PASS installed fresh selector: old workspace reopened, old imports/profile intact; native cancel/unsafe/choose; checked provider isolation, write/restart persistence and replaced profile fail closed.');
}finally{
 if(current?.pid&&current.exitCode===null&&current.signalCode===null){
    current.kill();await boundedExit(current,5000);
 }
 // Synthetic folders and product installer remain only in ephemeral runner.
}
