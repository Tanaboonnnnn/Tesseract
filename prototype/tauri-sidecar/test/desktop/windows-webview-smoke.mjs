// Real debug Tauri executable + its own WebView2. No standalone browser, default
// browser profile, global registry change, remote target, or persistent debug port.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { seedClassroom, coursePath, olderCourseId, newerCourseId } from './classroom-fixture.mjs';
import { probeClassroom } from './classroom-probe.mjs';
import { probeClassroomLinks } from './classroom-links.mjs';

assert.equal(process.platform,'win32','Requires Windows WebView2');
const exe = fileURLToPath(new URL('../../src-tauri/target/debug/tesseract-prototype.exe',import.meta.url));
const exec = promisify(execFile);
const powershell = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
// Standard CI uses Windows Server. Select this strict gate only on a
// disposable Windows 11 Desktop test host; CPU architecture is native, not emulation.
if(process.env.TESSERACT_QA_REQUIRE_WIN11_X64==='1'){
  const script="$ErrorActionPreference='Stop'; $o=Get-CimInstance Win32_OperatingSystem; $p=Get-CimInstance Win32_Processor; [pscustomobject]@{product=[int]$o.ProductType;build=[int]$o.BuildNumber;architecture=@($p|ForEach-Object{[int]$_.Architecture})}|ConvertTo-Json -Compress";
  const info=JSON.parse((await exec(powershell,['-NoProfile','-NonInteractive','-Command',script],{timeout:15000,windowsHide:true})).stdout);
  assert.equal(info.product,1,'Windows Server is not Windows 11 Desktop');
  assert(info.build>=22000,'Windows 11 build is required');
  assert(Array.isArray(info.architecture)&&info.architecture.length&&info.architecture.every(x=>x===9),'Windows 11 native x64 hardware is required');
  console.log('Verified Windows Desktop x64 OS build',info.build);
}
const scratch = await fs.mkdtemp(path.join(os.tmpdir(),'Tesseract WebView2 ไทย '));
const data=path.join(scratch,'workspace'), profile=path.join(scratch,'profile');
const empty=path.join(scratch,'empty-path'), temp=path.join(scratch,'tmp');
async function freePort() {
  const s=createServer();
  await new Promise((ok,fail)=>s.once('error',fail).listen(0,'127.0.0.1',ok));
  const p=s.address().port; await new Promise(ok=>s.close(ok)); return p;
}
async function until(label,test,ms=15000) {
  const end=Date.now()+ms;
  for(;;) {
    const result=await test(); if(result)return result;
    if(Date.now()>end)throw Error('Timed out: '+label);
    await sleep(125);
  }
}
async function json(url) {
  const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(1200)});
  if(!r.ok)throw Error('HTTP '+r.status);
  return r.json();
}
async function closedPort(p) {
  return new Promise(ok=>{
    const s=connect(p,'127.0.0.1');
    s.once('connect',()=>{s.destroy();ok(false);});
    s.once('error',e=>ok(e.code==='ECONNREFUSED'));
    s.setTimeout(500,()=>{s.destroy();ok(false);});
  });
}
async function connectCdp(address) {
  const ws=new WebSocket(address); const pending=new Map(); let next=0;
  const closePending=()=>{for(const x of pending.values())x.fail(Error('WebView2 CDP disconnected'));pending.clear();};
  ws.addEventListener('message',event=>{
    const m=JSON.parse(event.data), p=pending.get(m.id);
    if(!p)return; pending.delete(m.id);
    m.error?p.fail(Error('CDP '+p.method+': '+m.error.message)):p.ok(m.result);
  });
  ws.addEventListener('close',closePending);
  await new Promise((ok,fail)=>{
    const t=setTimeout(()=>{ws.close();fail(Error('WebView2 CDP connect timeout'));},5000);
    ws.addEventListener('open',()=>{clearTimeout(t);ok();},{once:true});
    ws.addEventListener('error',()=>{clearTimeout(t);fail(Error('WebView2 CDP connection failed'));},{once:true});
  });
  function call(method,params={}) {
    return new Promise((ok,fail)=>{
      const id=++next;
      const timer=setTimeout(()=>{pending.delete(id);fail(Error('CDP timed out: '+method));},12000);
      pending.set(id,{method,ok:r=>{clearTimeout(timer);ok(r);},fail:e=>{clearTimeout(timer);fail(e);}});
      ws.send(JSON.stringify({id,method,params}));
    });
  }
  async function execute(fn,...args) {
    const r=await call('Runtime.evaluate',{expression:'('+fn.toString()+')(...'+JSON.stringify(args)+')',returnByValue:true,awaitPromise:true});
    if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);
    return r.result.value;
  }
  return {call,execute,close:()=>ws.close()};
}
// Check the native HWND belonging to this owned executable, not arbitrary windows.
// Request close through Windows so the real Tauri Exit path can run.
async function hwnd(action,proc) {
  const common=`$ErrorActionPreference='Stop'; $p=Get-Process -Id ${Number(proc.pid)}; if ($p.Path -ne $env:TESSERACT_EXPECT_EXE -or $p.MainWindowHandle -eq 0) { throw 'No matching native Tauri window' };`;
  const script=action==='close'?"if (-not $p.CloseMainWindow()) { throw 'Cannot close Tauri window' }":`
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class OpacityCheck { [DllImport("user32.dll",SetLastError=true)] public static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint color, out byte alpha, out uint flags); }';
    [uint32]$col=0; [byte]$alpha=0; [uint32]$flags=0;
    if (-not [OpacityCheck]::GetLayeredWindowAttributes($p.MainWindowHandle,[ref]$col,[ref]$alpha,[ref]$flags)) { throw 'GetLayeredWindowAttributes failed' };
    if (($flags -band 2) -ne 2 -or $alpha -ne 230) { throw "Opacity mismatch: alpha=$alpha flags=$flags" };`;
  await exec(powershell,['-NoProfile','-NonInteractive','-Command',common+script],{env:{...process.env,TESSERACT_EXPECT_EXE:exe},timeout:15000,windowsHide:true});
}
let current,cdp,log='',primaryError;
try {
  await fs.access(exe); for(const d of [data,empty,temp])await fs.mkdir(d);
  await seedClassroom(data);
  await fs.writeFile(path.join(data,".tesseract-prototype-webview-qa"),"",{flag:"wx"});
  const appPort=await freePort(); let debugPort=await freePort(); while(debugPort===appPort)debugPort=await freePort();
  const origin='http://127.0.0.1:'+appPort;
  const cdpOrigin='http://127.0.0.1:'+debugPort;
  const env={PATH:empty,TEMP:temp,TMP:temp,TMPDIR:temp,HOME:scratch,USERPROFILE:scratch,
    LOCALAPPDATA:path.join(scratch,'local'),APPDATA:path.join(scratch,'roaming')};
  for(const key of ['SystemRoot','WINDIR','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','ComSpec','PATHEXT'])if(process.env[key])env[key]=process.env[key];
  for(const d of [env.LOCALAPPDATA,env.APPDATA])await fs.mkdir(d);
  let linkRecorderReady=false;
  let linkEvents=[];
  const contextChanging = error => /Execution context was destroyed|Cannot find (?:default execution )?context|Inspected target navigated/i.test(error.message);
  async function waitCommitted(label, href) {
    let observed = 'no execution context';
    await until('committed owned WebView2 document: '+label, async () => {
      try {
        const page = await cdp.execute(expected => ({
          exact: location.href===expected && document.location.href===expected,
          ready: document.readyState,
          hasRoot: !!document.getElementById('root'),
        }), href);
        observed = 'exact='+page.exact+' state='+page.ready+' root='+page.hasRoot;
        return page.exact && page.ready==='complete' && page.hasRoot;
      } catch (e) {
        if(contextChanging(e))return false;
        throw e;
      }
    },20000).catch(e=>{throw Error(e.message+'; renderer='+observed,{cause:e});});
  }
  async function navigateOwned(label, href) {
    const target = new URL(href);
    assert(target.origin===origin && !target.username && !target.password, 'Only owned application navigation');
    console.log('WebView2 fixture navigation: '+label);
    let scheduled;
    try {
      // Return the evaluation response before Chromium replaces its execution
      // context. The real navigation is proved independently below, not by ACK.
      scheduled = await cdp.execute((destination, sameOrigin) => {
        if(location.origin!==sameOrigin || location.href===destination)return false;
        setTimeout(()=>location.assign(destination),50);
        return true;
      },target.href,origin);
    } catch(e) {
      // An ACK can disappear during document replacement. A real committed
      // document is still mandatory, even when the command receipt is missing.
      if(!contextChanging(e) && e.message!=='CDP timed out: Runtime.evaluate')throw e;
      console.log('WebView2 fixture navigation ACK unavailable: '+label);
    }
    if(scheduled!==undefined)assert.equal(scheduled,true,'Navigation did not start from the owned document: '+label);
    await waitCommitted(label,target.href);
  }
  async function launch() {
    log=''; linkRecorderReady=false; linkEvents=[];
    const child=spawn(exe,['--data',data,'--profile-dir',profile,'--port',String(appPort),'--opacity','90','--qa-webview-port',String(debugPort)],{cwd:scratch,env,stdio:['ignore','ignore','pipe']});
    let err; child.once('error',e=>{err=e;}); child.stderr.on('data',b=>{log=(log+b).slice(-5000);});
    createInterface({input:child.stderr,crlfDelay:Infinity}).on('line',line=>{
      if (line==='qa_citation_recorder_ready=1') linkRecorderReady=true;
      if (line.startsWith('qa_citation_url=')) linkEvents.push(line.slice('qa_citation_url='.length));
    });
    current=child;
    let diagnostic='waiting for shell';
    const target=await until('owned WebView2 page',async()=>{
      if(err)throw err;
      if(child.exitCode!==null||child.signalCode!==null)throw Error('Tauri exited before WebView2: '+log);
      if(!/verified_session_ms=\d+/.test(log))return false;
      try {
        const rows=await json(cdpOrigin+'/json/list');
        assert(Array.isArray(rows),'unexpected DevTools target discovery response');
        diagnostic='DevTools reachable; '+rows.length+' targets, '+rows.filter(t=>t.type==='page').length+' page targets';
        return rows.find(t=>t.type==='page'&&t.url===origin+'/');
      } catch(e) {
        diagnostic='DevTools unavailable ('+(e.cause?.code??e.name)+')';
        return false;
      }
    },60000).catch(e=>{throw Error(e.message+'; '+diagnostic,{cause:e});});
    const ws=new URL(target.webSocketDebuggerUrl);
    assert.equal(ws.protocol,'ws:');assert(['127.0.0.1','localhost'].includes(ws.hostname));assert.equal(ws.port,String(debugPort));
    assert.equal(ws.username+ws.password+ws.search+ws.hash,'');assert(ws.pathname.startsWith('/devtools/page/'));
    ws.hostname='127.0.0.1';cdp=await connectCdp(ws.href);
    // Tauri already issued its initial navigation. Target discovery can show
    // the requested URL before the new renderer document commits; don't force
    // a second navigation into that pending load.
    console.log('WebView2 fixture navigation: initial Home');
    await waitCommitted('initial Home',origin+'/');
    const identity=await cdp.execute(async expected=>{
      if(location.origin!==expected)throw Error('Lost the owned app document');
      const r=await fetch(expected+'/api/session',{redirect:'error',signal:AbortSignal.timeout(3000)});
      if(!r.ok)throw Error('Owned app session HTTP '+r.status);
      return (await r.json()).desktop?.launchId;
    },origin);
    assert.match(identity,/^[a-f0-9-]{36}$/i);
    assert.equal(identity,(await json(origin+'/api/session')).desktop.launchId);
    return identity;
  }
  const setFieldbook=()=>cdp.execute(()=>localStorage.setItem('sb-ui','fieldbook'));
  const getContinue=()=>cdp.execute(()=>document.querySelector('[aria-label="Continue learning"] a')?.getAttribute('href'));
  const first=await launch();
  await setFieldbook();
  await navigateOwned('open Classroom lesson',origin+coursePath);
  const result=await probeClassroom(cdp.execute);
  await until('active lesson written to desktop workspace', async () => {
    const saved=await json(origin+'/api/classroom/resume');
    return saved.enabled&&saved.resume?.course===olderCourseId&&saved.resume?.lesson==='geometry';
  });
  const version=await cdp.call('Browser.getVersion');
  const image=Buffer.from((await cdp.call('Page.captureScreenshot',{format:'png',fromSurface:true})).data,'base64');
  assert.equal(image.toString('hex',0,8),'89504e470d0a1a0a');assert(image.readUInt32BE(16)>100&&image.readUInt32BE(20)>100);
  if(process.env.PROTOTYPE_EVIDENCE_DIR) {
    await fs.mkdir(process.env.PROTOTYPE_EVIDENCE_DIR,{recursive:true});
    await fs.writeFile(path.join(process.env.PROTOTYPE_EVIDENCE_DIR,'windows-webview2-classroom.png'),image);
  }
  // No links are clicked unless the isolated native debug recorder confirms
  // that OS browser launch is suppressed for the duration of this fixture.
  assert(linkRecorderReady,'Native citation recorder unavailable; refusing to touch the default browser');
  const click=async selector=>{
    const point=await cdp.execute(s=>{
      const a=document.querySelector(s);if(!a) return null;
      a.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
      const r=a.getClientRects()[0];if(!r) return null;
      const x=r.left+r.width/2,y=r.top+r.height/2;
      return a.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
    },selector);
    assert(point,'WebView2 element not pointer-interactable');
    await cdp.call('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    await cdp.call('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
    await cdp.call('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
  };
  const links=await probeClassroomLinks({execute:cdp.execute,click,journal:async()=>[...linkEvents],
    pages:async()=>(await json(cdpOrigin+'/json/list')).filter(t=>t.type==='page').map(t=>t.id).sort()});
  await hwnd('opacity',current);cdp.close();cdp=null;
  await hwnd('close',current);
  await until('graceful native Quit',()=>current.exitCode!==null);assert.equal(current.exitCode,0);
  await until('backend socket released after native Quit',()=>closedPort(appPort));
  await until('test debug socket released',()=>closedPort(debugPort));
  const second=await launch();
  assert.notEqual(first,second);
  // Refresh after setting only the layout. The new WebView profile receives no legacy resume key.
  assert.equal(await cdp.execute(()=>localStorage.getItem('tesseract:fieldbook:last-lesson')),null);
  await setFieldbook();
  await navigateOwned('Home after native restart',origin+'/?restart=1');
  const readContinue=async()=>{try{return await getContinue();}catch(e){if(/context|navigat/i.test(e.message))return null;throw e;}};
  await until('Continue links to older course second chapter after native restart',async()=>await readContinue()===coursePath);
  // Replace only the synthetic resume pointer with one to a deleted lesson, then reopen Home.
  await fs.writeFile(path.join(data,'.fieldbook-resume.json'),JSON.stringify({course:olderCourseId,lesson:'deleted-fixture-lesson'}));
  await navigateOwned('Home after stale resume',origin+'/?restart=2');
  await until('stale resume selects a valid newer published course',async()=>await readContinue()==='/learning/classroom/'+newerCourseId);
  cdp.close();cdp=null;
  assert(current.kill('SIGKILL'),'cannot crash owned shell');
  await until('backend socket released after shell crash',()=>closedPort(appPort));
  await until('test debug socket released after shell crash',()=>closedPort(debugPort));
  console.log('PASS Windows native WebView2 fixture',JSON.stringify({os:os.version(),engine:version.product,lesson:coursePath,visual:result,links,configuredHwndOpacityAlpha:230,cleanQuit:true,reopen:true,resumedOlderSecondLesson:true,staleResumeFallback:true,crashRelease:true}));
} catch(e) {primaryError=e;console.error('Owned shell diagnostics:',log);throw e;}
finally {
  try {
    cdp?.close();
    if(current?.pid&&current.exitCode===null&&current.signalCode===null)current.kill('SIGKILL');
    if(current?.pid)await until('owned shell exit before temp cleanup',()=>current.exitCode!==null||current.signalCode!==null,6000);
    await fs.rm(scratch,{force:true,recursive:true,maxRetries:10,retryDelay:200});
  } catch(cleanupError) {
    if(!primaryError)throw cleanupError;
    console.error('Secondary cleanup failure:',cleanupError.message);
  }
}
