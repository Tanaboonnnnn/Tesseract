// Real staged Node/ESM server, fresh child on every boot; only external CLI status is faked.
// Run on an isolated CI runner: node candidate-reconnect.mjs <staged resource root>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

assert(process.argv[2], 'Pass the staged resource root (offline test)');
const resources = path.resolve(process.argv[2]), win = process.platform === 'win32';
const node = path.join(resources,'node',win?'node.exe':'node');
const backend = path.join(resources,'backend','server.mjs');
const preload = new URL('./fakes/funnel-status-only.mjs',import.meta.url).href;
const temp = await fs.mkdtemp(path.join(tmpdir(),'Tesseract Gemini ทดสอบ '));
const home = path.join(temp,'profile'), otherHome = path.join(temp,'new profile');
const work = path.join(temp,'classroom'), copy = path.join(temp,'classroom copy');
const empty = path.join(temp,'empty'), ledger = path.join(temp,'mock-calls.txt');
const ip = '127.0.0.1', gatewayPort = 43821, gateway = 'http://'+ip+':'+gatewayPort;
const mount = '/tesseract-gemini', issuer = 'https://candidate.synthetic.ts.net'+mount;
const callback = 'https://oauth-redirect.googleusercontent.com/a/synthetic-test';
const mockCalls = ()=>fs.readFile(ledger,'utf8');
let child, childExit, marker, output;
const issued = [];
function hasNoIssuedSecret(text, label) {
  // Boolean-only assertion: never include a token, status body or diagnostic in test output.
  assert(issued.every(value=>!text.includes(value)),label+' must not contain any issued credential');
}
const timings = {};
function bind(server,port) {
  return new Promise((ok,fail)=>{
    server.once('error',fail);
    server.listen({host:ip,port,exclusive:true},()=>{
      server.off('error',fail); ok(server.address().port);
    });
  });
}
const close = (server)=>new Promise((ok,fail)=>server.close(e=>e?fail(e):ok()));
async function free(port) { const s=createServer();const bound=await bind(s,port);await close(s);return bound; }
async function until(test,description) {
  for (let i=0;i<120;i++) { if (await test()) return; await delay(50); }
  throw Error('Timed out: '+description);
}
async function get(base,route,opts={}) {
  // Never follow an OAuth callback, discovery URL, or public Tailscale hostname.
  const url = new URL(route,base);
  assert(url.protocol==='http:' && url.hostname===ip && url.origin===base);
  return fetch(url,{...opts,redirect:'error',signal:AbortSignal.timeout(2500)});
}
async function json(base,route,opts) {
  const res = await get(base,route,opts);
  assert.equal(res.status,200,'Unexpected HTTP status for '+route.split('?')[0]);
  return res.json();
}
const post = (origin)=>({method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'});
const form = (fields,headers={})=>({method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams(fields)});
async function boot(profile,data,label) {
  const port = await free(0), base = 'http://'+ip+':'+port, id = randomUUID(), start = performance.now();
  const env = {HOME:profile,USERPROFILE:profile,APPDATA:profile,LOCALAPPDATA:profile,XDG_DATA_HOME:profile,XDG_CONFIG_HOME:profile,
    TMPDIR:temp,TMP:temp,TEMP:temp,PATH:empty,ProgramFiles:empty,
    ...(win?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR}:{}),
    TEST_FUNNEL_LEDGER:ledger,TESSERACT_SUPERVISED:'1',TESSERACT_LAUNCH_ID:id,
    TESSERACT_WEB_DIR:path.join(resources,'web'),TESSERACT_MCP_ENTRY:path.join(resources,'backend','mcp-stdio.mjs')};
  child = spawn(node,['--import',preload,backend,'--desktop','--data',data,'--port',String(port)],
    {cwd:profile,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  output = '';
  for (const stream of [child.stdout,child.stderr]) stream.on('data',bytes=>{
    // Fail closed if a test server starts producing unbounded output.
    if (output.length<65536) output+=bytes.toString();
  });
  child.stdin.on('error',()=>{});
  childExit = new Promise((ok,fail)=>{child.once('error',fail);child.once('close',(code,signal)=>ok({code,signal}));});
  childExit.catch(()=>{});
  await until(async()=>{
    if (child.exitCode!==null || child.signalCode) throw Error('Fixture server exited before ready');
    try { return (await json(base,'/api/session')).desktop.launchId===id; } catch { return false; }
  },'this exact server launch');
  timings[label+'ReadyMs'] = Math.round(performance.now()-start);
  return base;
}
async function quit() {
  child.stdin.end('QUIT\n');
  await until(()=>child.exitCode!==null || !!child.signalCode,'supervised Quit');
  assert.equal((await childExit).code,0,'server must exit cleanly');
  assert(output.length<65536,'unexpected child log volume');hasNoIssuedSecret(output,'child logs');
  child=undefined;
}
async function state(base) {
  const res = await get(base,'/api/gemini');
  assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');
  const text = await res.text();hasNoIssuedSecret(text,'settings state');return JSON.parse(text);
}
const action = (base,name)=>json(base,'/api/gemini/'+name,post(base));
const tools = (access,base=gateway,route=mount+'/mcp')=>get(base,route,{
  method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',
    ...(access?{authorization:'Bearer '+access}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),
});
function noSecret(x) { assert(!('credential' in x),'must not prompt for another pairing code'); }
async function off(base) {
  const s = await state(base);assert.equal(s.on,false);assert.equal(s.authorized,false);noSecret(s);
  assert.equal((await json(base,'/api/local-mcp')).on,false);await free(gatewayPort);
}
try {
  await Promise.all([home,otherHome,work,empty].map(d=>fs.mkdir(d))); await fs.writeFile(ledger,'');
  // Never request from or stop a pre-existing gateway listener. This runner must own the port.
  await free(gatewayPort);
  let base = await boot(home,work,'clean');
  await off(base);await delay(500);
  assert.equal(await mockCalls(),'','disabled state must not discover or poll Tailscale');
  const linked = await action(base,'enable');
  assert.equal(linked.on,true);assert.equal(linked.url,issuer+'/mcp');assert.equal(linked.authorized,false);
  issued.push(linked.credential.pin,linked.credential.secret);
  for (const value of issued) assert(typeof value==='string' && value.length>8,'invalid fixture credential');
  const slots = await fs.readdir(path.join(home,'.tesseract','gemini'));
  assert.equal(slots.length,1,'exactly one synthetic pairing record expected');
  const authDir = path.join(home,'.tesseract','gemini',slots[0]);
  const atRest = async()=>hasNoIssuedSecret(await fs.readFile(path.join(authDir,'pairing.json'),'utf8'),'pairing file');
  await atRest();
  assert.equal((await tools()).status,401);
  const discovery = await json(gateway,'/.well-known/oauth-authorization-server'+mount);
  assert.equal(discovery.issuer,issuer);assert.equal(discovery.token_endpoint,issuer+'/token');
  const pkce = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(pkce).digest('base64url');
  const request = {response_type:'code',client_id:linked.credential.client,redirect_uri:callback,
    code_challenge:challenge,code_challenge_method:'S256',state:'fixture',resource:issuer+'/mcp'};
  const landing = await get(gateway,mount+'/authorize?'+new URLSearchParams(request));assert.equal(landing.status,200);
  const confirmation = /name="confirmation" value="([^"]+)"/.exec(await landing.text())?.[1];assert(confirmation);
  const accepted = await get(gateway,mount+'/authorize',form({...request,pin:linked.credential.pin,confirmation},{origin:new URL(issuer).origin}));
  assert.equal(accepted.status,200);
  // Read the callback from local HTML without navigating to it.
  const code = /[?&]code=([A-Za-z0-9_-]+)/.exec(await accepted.text())?.[1];assert(code);
  issued.push(code);
  const basic = {authorization:'Basic '+Buffer.from(linked.credential.client+':'+linked.credential.secret).toString('base64')};
  const token = fields=>json(gateway,mount+'/token',form(fields,basic));
  const first = await token({grant_type:'authorization_code',code,code_verifier:pkce,redirect_uri:callback});
  assert(first.access_token && first.refresh_token);issued.push(first.access_token,first.refresh_token);await atRest();
  assert((await (await tools(first.access_token)).json()).result.tools.some(t=>t.name==='classroom_format'));
  assert.equal((await state(base)).authorized,true);await quit();
  // A workspace copy does not carry the host's authorization, nor does a fresh profile.
  await fs.cp(work,copy,{recursive:true});
  const before = await mockCalls();
  for (const [profile,data,label] of [[home,copy,'copiedWorkspace'],[otherHome,work,'separateProfile']]) {
    base = await boot(profile,data,label);await off(base);await quit();
  }
  assert.equal(await mockCalls(),before,'unlinked profiles must stay idle');
  // Use our own foreign marker. Never connect to an unknown occupant of 43821.
  marker=createServer((_,res)=>res.end('owned-synthetic-marker'));await bind(marker,gatewayPort);
  // A stale managed flag belongs to this contender, not to whoever now
  // owns the shared loopback socket. Keep the real paired profile separate.
  const staleDir = path.join(otherHome,'.tesseract','gemini',slots[0]);
  await fs.mkdir(staleDir,{recursive:true});
  await fs.writeFile(path.join(staleDir,'funnel.json'),JSON.stringify({issuer,managed:true}));
  await fs.writeFile(path.join(staleDir,'pairing.json'),JSON.stringify({version:1,issuer,redirect:null}));
  base = await boot(otherHome,work,'staleOwner');
  await until(async()=>Boolean((await state(base)).error),'contender reports occupied gateway');
  const countBeforeDisconnect = await mockCalls();
  const forgotten = await action(base,'disconnect');assert.equal(forgotten.on,false);
  assert.match(forgotten.error,/route.*left unchanged/i);
  assert.equal(await mockCalls(),countBeforeDisconnect,'non-owner must not inspect or change the route');
  assert.equal(await (await get(gateway,'/')).text(),'owned-synthetic-marker');
  for (const file of ['funnel.json','pairing.json']) await assert.rejects(fs.stat(path.join(staleDir,file)),{code:'ENOENT'});
  await quit();
  base = await boot(home,work,'occupied');
  await until(async()=>Boolean((await state(base)).error),'occupied gateway reported');
  assert.equal((await state(base)).on,false);
  assert.equal(await (await get(gateway,'/')).text(),'owned-synthetic-marker');
  await close(marker);marker=undefined;
  assert.equal((await action(base,'retry')).authorized,true);
  assert.equal((await tools(first.access_token)).status,200);
  await quit();
  base = await boot(home,work,'reopen');
  await until(async()=>{const s=await state(base);noSecret(s);return s.on&&s.authorized&&!s.error;},'automatic signed-in restore');
  const reenabled = await action(base,'enable');noSecret(reenabled);assert.equal(reenabled.authorized,true);
  const refresh = {grant_type:'refresh_token',refresh_token:first.refresh_token};
  const next = await token(refresh);assert(next.access_token && next.refresh_token && next.refresh_token!==first.refresh_token);
  issued.push(next.access_token,next.refresh_token);await atRest();await state(base);
  assert.equal((await get(gateway,mount+'/token',form(refresh,basic))).status,400);
  assert.equal((await tools(first.access_token)).status,401);assert.equal((await tools(next.access_token)).status,200);
  const local = await json(base,'/api/local-mcp/start',post(base)), localUrl=new URL(local.url);
  assert.equal(localUrl.hostname,ip);assert.notEqual(localUrl.port,String(gatewayPort));
  assert(local.token);issued.push(local.token);
  assert.equal((await tools(next.access_token,localUrl.origin,localUrl.pathname)).status,401);
  assert.equal((await tools(local.token)).status,401);
  assert.equal((await tools(local.token,localUrl.origin,localUrl.pathname)).status,200);
  assert.equal((await action(base,'disconnect')).on,false);
  for (const file of ['funnel.json','pairing.json']) await assert.rejects(fs.stat(path.join(authDir,file)),{code:'ENOENT'});
  assert.equal((await tools(local.token,localUrl.origin,localUrl.pathname)).status,200);
  await quit();base=await boot(home,work,'afterDisconnect');await off(base);await quit();
  const lines=(await mockCalls()).trim().split('\n');
  assert(lines.every(s=>s==='status'||s==='funnel-status'),'unexpected external process or route mutation');
  console.log(JSON.stringify({result:'PASS',coverage:'staged backend processes; loopback only; external CLI mocked',
    checks:['disabled idle','first OAuth PKCE','copied workspace and profile isolation','non-owner disconnect leaves shared routing untouched','occupied 43821 and retry','automatic authenticated reopen',
      'no new PIN','no plaintext secrets in state, pairing record or child logs','refresh rotation','remote/local tokens isolated','disconnect does not affect Local MCP'],mockReadCalls:lines.length,timings},null,2));
} finally {
  if (child && child.exitCode===null && !child.signalCode) {
    child.kill('SIGKILL');await Promise.race([childExit.catch(()=>{}),delay(3000,undefined,{ref:false})]);
  }
  if (marker?.listening) await close(marker);
  await fs.rm(temp,{recursive:true,force:true,maxRetries:4,retryDelay:100});
}
