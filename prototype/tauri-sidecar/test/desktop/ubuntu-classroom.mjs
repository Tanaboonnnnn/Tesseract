// Real Tauri WebKitGTK view driven through the native W3C WebKitWebDriver.
// Usage: xvfb-run -a dbus-run-session -- node prototype/tauri-sidecar/test/desktop/ubuntu-classroom.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {seedClassroom,coursePath} from './classroom-fixture.mjs';
import {probeClassroom} from './classroom-probe.mjs';
import {prepareGioRecorder,probeClassroomLinks} from './classroom-links.mjs';

assert.equal(process.platform,'linux');assert(process.env.DISPLAY&&process.env.DBUS_SESSION_BUS_ADDRESS,'X display and session bus are required');
const shell=process.env.TESSERACT_QA_SHELL??fileURLToPath(new URL('../../src-tauri/target/debug/tesseract-prototype',import.meta.url));
const driver=process.env.TESSERACT_QA_WEBKIT_DRIVER??'/usr/bin/WebKitWebDriver';
assert(path.isAbsolute(shell)&&path.isAbsolute(driver));await fs.access(shell);await fs.access(driver);
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'tesseract WebKit ไทย ')),data=path.join(scratch,'workspace ไทย'),profile=path.join(scratch,'profile ไทย');
const port=async()=>{
  const s=createServer();await new Promise((ok,fail)=>s.once('error',fail).listen(0,'127.0.0.1',ok));
  const p=s.address().port;await new Promise(resolve=>s.close(resolve));return p;
};
let child,done,session,base,log='',spawnError;
async function command(method,endpoint,body,ms=15000){
  const r=await fetch(base+endpoint,{method,redirect:'error',signal:AbortSignal.timeout(ms),
    ...(body===undefined?{}:{headers:{'content-type':'application/json'},body:JSON.stringify(body)})});
  const {value}=await r.json();if(!r.ok||value?.error)throw Error(method+' '+endpoint+': '+JSON.stringify(value).slice(0,1000));return value;
}
try{
  const runtime=path.join(scratch,'runtime');await fs.mkdir(runtime,{mode:0o700});await fs.mkdir(data);
  await seedClassroom(data);
  const wp=await port();let ap=await port();while(ap===wp)ap=await port();
  const origin='http://127.0.0.1:'+ap;base='http://127.0.0.1:'+wp;
  const env={PATH:'/usr/bin:/bin',HOME:scratch,XDG_CONFIG_HOME:path.join(scratch,'config'),XDG_DATA_HOME:path.join(scratch,'xdg-data'),XDG_CACHE_HOME:path.join(scratch,'cache'),XDG_RUNTIME_DIR:runtime,
    DISPLAY:process.env.DISPLAY,DBUS_SESSION_BUS_ADDRESS:process.env.DBUS_SESSION_BUS_ADDRESS,LANG:'C.UTF-8',TAURI_WEBVIEW_AUTOMATION:'true',
    LIBGL_ALWAYS_SOFTWARE:'1',WEBKIT_DISABLE_DMABUF_RENDERER:'1'};
  if(process.env.XAUTHORITY)env.XAUTHORITY=process.env.XAUTHORITY;
  const journal=await prepareGioRecorder(scratch,env);
  child=spawn(driver,['--host=local','--port='+wp],{cwd:scratch,env,detached:true,stdio:['ignore','pipe','pipe']});
  done=new Promise(resolve=>{child.once('error',e=>{spawnError=e;resolve();});child.once('exit',resolve);});
  for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{log=(log+b).slice(-5000);});
  const end=Date.now()+10000;
  while(true){
    if(spawnError)throw spawnError;if(child.exitCode!==null||child.signalCode!==null)throw Error('WebKitWebDriver exited');
    if((await command('GET','/status',undefined,1200).catch(()=>null))?.ready)break;
    assert(Date.now()<end,'WebKitWebDriver did not become ready');await sleep(100);
  }
  const created=await command('POST','/session',{capabilities:{alwaysMatch:{'webkitgtk:browserOptions':{binary:shell,args:['--data',data,'--profile-dir',profile,'--port',String(ap)]}}}},65000);
  session=created.sessionId;assert.equal(typeof session,'string');
  const endpoint='/session/'+encodeURIComponent(session);
  const exec=(fn,...args)=>command('POST',endpoint+'/execute/sync',{script:'return ('+fn.toString()+').apply(null, arguments);',args});
  const initialDeadline=Date.now()+10000;
  for(;;){
    const initial=await command('GET',endpoint+'/url');
    if(initial==='about:blank'&&Date.now()<initialDeadline){await sleep(100);continue;}
    assert.equal(new URL(initial).origin,origin,'Driver did not attach to the shell window');break;
  }
  const api=await fetch(origin+'/api/session',{signal:AbortSignal.timeout(3000),redirect:'error'});assert.equal(api.status,200);
  assert.match((await api.json()).desktop.launchId,/^[a-f0-9-]{36}$/i);
  await command('POST',endpoint+'/url',{url:origin+coursePath});
  const visual=await probeClassroom(exec);
  const screenshot=Buffer.from(await command('GET',endpoint+'/screenshot'),'base64');
  assert.equal(screenshot.toString('hex',0,8),'89504e470d0a1a0a');assert(screenshot.readUInt32BE(16)>100&&screenshot.readUInt32BE(20)>100);
  if(process.env.PROTOTYPE_EVIDENCE_DIR){
    await fs.mkdir(process.env.PROTOTYPE_EVIDENCE_DIR,{recursive:true});
    await fs.writeFile(path.join(process.env.PROTOTYPE_EVIDENCE_DIR,'ubuntu-webkitgtk-classroom.png'),screenshot);
  }
  const click=async selector=>{
    const matched=await command('POST',endpoint+'/element',{using:'css selector',value:selector});
    const id=matched['element-6066-11e4-a52e-4f735466cecf'];
    assert.equal(typeof id,'string','Not a W3C WebDriver element');
    await command('POST',endpoint+'/element/'+encodeURIComponent(id)+'/click',{});
  };
  const links=await probeClassroomLinks({execute:exec,click,journal,pages:async()=>
    (await command('GET',endpoint+'/window/handles')).sort()});
  console.log('PASS native WebKitGTK classroom (Xvfb, Mesa software path)',JSON.stringify({capabilities:created.capabilities.browserVersion,visual,links}));
} catch(e){console.error('Owned native WebDriver diagnostics:',log);throw e;}
finally{
  if(session)await command('DELETE','/session/'+encodeURIComponent(session),undefined,4000).catch(()=>{});
  if(child?.pid&&child.exitCode===null&&child.signalCode===null){
    // Only the process group created above. Never target system WebKit, a port, or a process name.
    try{process.kill(-child.pid,'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}
    await Promise.race([done,sleep(1200)]);
    if(child.exitCode===null&&child.signalCode===null){try{process.kill(-child.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}}
    await done;
  }
  await fs.rm(scratch,{recursive:true,force:true,maxRetries:5});
}
