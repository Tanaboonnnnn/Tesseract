// Run: node backend-smoke.mjs <staged resource root>. No global node in children's PATH.
import assert from 'node:assert/strict';
import { assertDriveDisconnected } from './drive-contract.mjs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Agent, createServer, request } from 'node:http';
import { createInterface } from 'node:readline';
import * as fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

assert(process.argv[2], 'Pass the staged resources directory');
const productRelease = process.argv[3] ?? '1.0.2';
assert.match(productRelease, /^\d+\.\d+\.\d+$/);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tesseract smoke ไทย '));
const root = path.join(tmp,'resources ทดสอบ'), data=path.join(tmp,'workspace ห้องเรียน'), home=path.join(tmp,'home'), empty=path.join(tmp,'empty');
const win=process.platform==='win32';
const runtime=path.join(root,'node',win?'node.exe':'node'), web=path.join(root,'web'), backend=path.join(root,'backend');
const srv=path.join(backend,'server.mjs'), std=path.join(backend,'mcp-stdio.mjs');
const children=new Set(), metrics={host:os.version(),arch:process.arch};
const env={PATH:empty,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_DATA_HOME:home,XDG_CONFIG_HOME:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp,
  ...(win?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR}:{}),
  TESSERACT_WEB_DIR:web,TESSERACT_MCP_ENTRY:std,TESSERACT_SUPERVISED:'1'};
function launch(args){
  const child=spawn(runtime,args,{env,cwd:home,windowsHide:true,stdio:['pipe','pipe','pipe']});
  children.add(child); child.stdin.on('error',()=>{}); child.diag=''; child.stderr.on('data',b=>{child.diag=(child.diag+b).slice(-1500);});
  child.done=new Promise((res,rej)=>{child.once('error',rej);child.once('exit',(code,signal)=>res({code,signal}));});
  child.done.catch(()=>{}); child.once('close',()=>children.delete(child)); return child;
}
async function within(p,ms=10000){let t;try{return await Promise.race([p,new Promise((_,r)=>{t=setTimeout(()=>r(Error('timeout')),ms);})]);}finally{clearTimeout(t);}}
async function bind(s){await new Promise((r,j)=>{s.once('error',j);s.listen(0,'127.0.0.1',r);});return s.address().port;}
async function close(s){if(s.listening)await new Promise(r=>s.close(r));}
async function req(url,opts={}){return fetch(url,{...opts,redirect:'error',signal:AbortSignal.timeout(3500)});}
const post=(v)=>({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(v)});
const init={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'synthetic-smoke',version:'1'}}};
const list={jsonrpc:'2.0',id:2,method:'tools/list',params:{}};
const fixture={schema_version:1,course_id:'fixture-smoke',title:'ทดสอบ synthetic',language:'en',sources:[{id:'s',title:'Fixture',url:'https://example.org',accessed_on:'2026-01-01',rights:'reference-only',summary:'Fixture'}],lessons:[{id:'lesson',title:'Lesson',objective:'Verify storage',source_ids:['s'],blocks:[{type:'text',markdown:'Fixture'}],questions:[{id:'q',type:'single',prompt:'Pick A',choices:['A','B'],correct:[0],explanation:'Fixture answer.'}]}]};
const foreign=createServer((_,r)=>r.end('foreign-fixture'));
async function rss(pid){if(process.platform!=='linux')return undefined;return Number((await fs.readFile('/proc/'+pid+'/status','utf8')).match(/^VmRSS:\s+(\d+)/m)?.[1]);}
try{
  await Promise.all([home,data,empty].map(p=>fs.mkdir(p)));await fs.cp(path.resolve(process.argv[2]),root,{recursive:true});
  const v=launch(['--version']);let version='';v.stdout.on('data',b=>version+=b);await within(new Promise(r=>v.once('close',r)));assert.match(version,/^v24\./);metrics.node=version.trim();
  const free=createServer();const port=await bind(free);await close(free);const base='http://127.0.0.1:'+port;
  const hash=createHash('sha256');for(const f of [srv,path.join(web,'index.html')]){const b=await fs.readFile(f);hash.update(b.length+':').update(b);}
  const real=await fs.realpath(data);
  // Diagnostic on synthetic paths only; retain the independent async test oracle.
  if(win){
    const digest=p=>createHash('sha256').update(p.toLowerCase()).digest('hex');
    console.log('fixture workspace digests',JSON.stringify({
      asyncNative:digest(real),syncNative:digest(realpathSync.native(data)),legacySync:digest(realpathSync(data))
    }));
  }
  // The product version is additive; retain the pinned launcher protocol and independently calculated identity.
  const expected={version:'0.6.8-rc.3',release:productRelease,build:hash.digest('hex'),workspace:createHash('sha256').update(win?real.toLowerCase():real).digest('hex')};
  const boot=async()=>{const start=performance.now(),s=launch([srv,'--desktop','--data',data,'--port',String(port)]);s.stdout.resume();
    let response;for(let t=0;t<200;t++){if(s.exitCode!==null)throw Error('server exited '+s.exitCode+' '+s.diag);try{response=await req(base+'/api/session');break;}catch{}await sleep(40);}
    assert(response?.ok);assert.deepEqual(await response.json(),{app:'tesseract',ok:true,local:true,desktop:expected});await assertDriveDisconnected(base, { requirePublicationPending: productRelease === '1.0.6' });return [s,Math.round(performance.now()-start)];};
  let [s,cold]=await boot();metrics.firstSpawnToExactSessionMs=cold;metrics.serverResidentAtReadyKiB=await rss(s.pid);
  const page=await (await req(base)).text();assert.equal(page,await fs.readFile(path.join(web,'index.html'),'utf8'));
  const asset=page.match(/src="([^"]+\.js)"/)?.[1];assert(asset);const u=new URL(asset,base);assert.equal(u.origin,base);
  assert.deepEqual(Buffer.from(await (await req(u)).arrayBuffer()),await fs.readFile(path.join(web,u.pathname)));
  const imported=await req(base+'/api/classroom/import',post({format:'json',contents:Buffer.from(JSON.stringify(fixture)).toString('base64'),confirm:true,request_id:'smoke-fixture'}));
  assert.equal(imported.status,201);const rev=(await imported.json()).revision_id;assert(rev);assert((await fs.stat(path.join(data,'.classroom','classroom.sqlite'))).size>0);
  const info=await (await req(base+'/api/local-mcp/start',post({}))).json();assert.equal(new URL(info.url).hostname,'127.0.0.1');
  const rpc=async(msg,token)=>{const opt=post(msg);opt.headers.accept='application/json, text/event-stream';if(token)opt.headers.authorization='Bearer '+token;return req(info.url,opt);};
  assert.equal((await rpc(init)).status,401);const handshake=await rpc(init,info.token);assert(handshake.ok);assert((await handshake.json()).result.serverInfo.name);const httpList=await rpc(list,info.token);assert(httpList.ok);assert((await httpList.json()).result.tools.length>0);
  const m=launch([std,'--profile','classroom','--data',data]);const lines=createInterface({input:m.stdout});const responses=new Map();let invalid=false;
  lines.on('line',line=>{try{const x=JSON.parse(line);assert.equal(x.jsonrpc,'2.0');responses.get(x.id)?.(x);}catch{invalid=true;}});
  async function call(x){const p=new Promise(r=>responses.set(x.id,r));m.stdin.write(JSON.stringify(x)+'\n');return within(p);}
  assert((await call(init)).result.serverInfo.name);m.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  assert((await call(list)).result.tools.length>0);metrics.stdioResidentAfterInitKiB=await rss(m.pid);
  await sleep(5000);metrics.idleWindowSeconds=5;metrics.serverIdleRSSKiB=await rss(s.pid);metrics.stdioIdleRSSKiB=await rss(m.pid);
  // Quit with an accepted write still in flight. Its keep-alive socket only becomes idle after the reply.
  const agent=new Agent({keepAlive:true});
  try{
    const write=request(base+'/api/notes',{agent,method:'POST',headers:{'content-type':'application/json',expect:'100-continue'}});
    const accepted=once(write,'continue'), reply=once(write,'response');
    write.flushHeaders();await within(accepted);
    write.write('{"id":"on-quit",');
    s.stdin.end('QUIT\n');
    await sleep(100);
    write.end('"title":"Saved during quit"}');
    const [res]=await within(reply);res.resume();await within(once(res,'end'));
    assert.equal(res.statusCode,201);
    assert.equal((await within(s.done,4000)).code,0);
  }finally{agent.destroy();}
  assert((await call({...list,id:3})).result.tools.length>0);
  await assert.rejects(()=>rpc(init,info.token));m.stdin.end();assert.equal((await within(m.done)).code,0);assert(!invalid);
  [s,metrics.restartToExactSessionMs]=await boot();const drafts=await (await req(base+'/api/classroom/drafts')).json();assert(drafts.some(d=>d.revision_id===rev));
  assert.equal((await (await req(base+'/api/notes/on-quit')).json()).title,'Saved during quit');
  s.stdin.end();assert.equal((await within(s.done)).code,0);
  const other=await bind(foreign);const clash=launch([srv,'--desktop','--data',data,'--port',String(other)]);clash.stdout.resume();assert.notEqual((await within(clash.done)).code,0);
  assert.equal(await (await req('http://127.0.0.1:'+other)).text(),'foreign-fixture');
  console.log(JSON.stringify({result:'PASS',checks:['clean PATH','Thai/spaces resources + workspace','exact app identity','Drive disconnected on launch and restart','web entry and JS bytes','Classroom draft persisted across restart','authenticated HTTP MCP tools/list','in-flight write survives Quit and restart','independent stdio survives server Quit','EOF cleanup','foreign listener preserved'],metrics},null,2));
}finally{for(const c of children)if(c.exitCode===null)c.kill('SIGKILL');await Promise.allSettled([...children].map(c=>within(c.done,3000)));await close(foreign);await fs.rm(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:100});}
