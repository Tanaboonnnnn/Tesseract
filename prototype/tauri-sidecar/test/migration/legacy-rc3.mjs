// Execute the actual pinned RC3 source (not a recreation of its SQLite queries).
// Only the caller's synthetic workspace snapshots and disposable profiles are accepted.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const pin='e88e38e4c77f91ced04751760a09fcb0b5fa51d8';
const repo=path.resolve(import.meta.dirname,'../../../..');
const win=process.platform==='win32';

export async function buildLegacyProbe(root) {
  // The tag is pinned by commit, so a moved tag cannot silently change the baseline.
  const verified=execFileSync('git',['rev-parse','refs/tags/v0.6.8-rc.3^{commit}'],{cwd:repo,encoding:'utf8'}).trim();
  assert.equal(verified,pin,'Unexpected legacy release commit');
  const legacy=path.join(root,'rc3 source tree'), archive=path.join(root,'rc3-app.tar');
  await fs.mkdir(legacy);
  execFileSync('git',['archive','--format=tar','-o',archive,pin,'app'],{cwd:repo});
  // Relative paths avoid GNU tar interpreting a Windows drive colon as a remote archive.
  execFileSync('tar',['-xf',path.basename(archive),'-C',path.basename(legacy)],{cwd:root});
  const cwd=path.join(legacy,'app');
  // Use the dependencies already installed by the owning CI job. Re-running npm
  // inside the scratch workspace can stall on Windows. The archived RC3 server
  // resolves its own relative source normally; the other workspaces' runtime
  // sources and package versions must be identical to what RC3 depended on.
  execFileSync('git',['diff','--exit-code',pin,'--','app/package.json','app/package-lock.json',
    'app/packages/core','app/packages/gcal','app/apps/mcp/src','app/apps/mcp/package.json'],{cwd:repo});
  const installed=await fs.realpath(path.join(repo,'app','node_modules'));
  assert((await fs.stat(installed)).isDirectory(),'Run npm ci in the current app first');
  for (const [name,rel] of [['core','packages/core'],['gcal','packages/gcal'],['mcp','apps/mcp']]){
    const linked=await fs.realpath(path.join(installed,'@tesseract',name));
    const expected=await fs.realpath(path.join(repo,'app',rel));
    assert.equal(path.relative(expected,linked),'','Unexpected installed workspace dependency: '+name);
  }
  const link=path.join(cwd,'node_modules');
  await fs.symlink(installed,link,win?'junction':'dir');
  return {entry:path.join(cwd,'apps/server/src/main.ts'),close:()=>fs.unlink(link)};
}

export async function exercisePreviewServer({root, profile, dir, entry, runtime}, check) {
  const relative=path.relative(root,dir);
  assert(relative && !path.isAbsolute(relative) && relative.split(path.sep)[0]!=='..','Only this test’s own snapshot is allowed');
  const reserve=createServer();
  await new Promise((ok,fail)=>reserve.once('error',fail).listen(0,'127.0.0.1',ok));
  const port=reserve.address().port;
  await new Promise(ok=>reserve.close(ok));
  const origin='http://127.0.0.1:'+port;
  const env={PATH:path.join(root,'empty PATH'),HOME:profile,USERPROFILE:profile,APPDATA:profile,
    LOCALAPPDATA:profile,XDG_DATA_HOME:profile,XDG_CONFIG_HOME:profile,TEMP:root,TMP:root,TMPDIR:root,
    ...(win?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR}:{})};
  const child=spawn(runtime,[entry,'--restore-preview','--data',dir,'--port',String(port)],{cwd:profile,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let ready=false, logs='';
  child.stdout.on('data',d=>{logs=(logs+String(d)).slice(-1600);if(logs.includes('Tesseract → http://localhost:'+port))ready=true;});
  child.stderr.on('data',d=>{logs=(logs+String(d)).slice(-1600);});
  const exited=new Promise((ok,fail)=>{child.once('error',fail);child.once('close',(code,signal)=>ok({code,signal}));});
  exited.catch(()=>{});
  const request=async (endpoint, options={})=>fetch(origin+'/api/'+endpoint,{
    redirect:'error',signal:AbortSignal.timeout(3000),...options,
  });
  const read=async endpoint=>{
    const response=await request(endpoint);
    assert.equal(response.status,200,endpoint);return response.json();
  };
  try {
    for(let count=0;!ready&&count<150;count++){
      if(child.exitCode!==null||child.signalCode)throw Error('Owned old app exited before listening: '+logs);
      await sleep(50);
    }
    assert(ready,'Owned old app did not finish listening: '+logs);
    assert.deepEqual(await read('session'),{app:'tesseract',ok:true,local:true});
    await check(read,request);
  } finally {
    // RC3 does not have the new supervised stdin protocol. Terminate just its owned,
    // preview-only process after all read requests and database handles have closed.
    if(child.pid&&child.exitCode===null&&!child.signalCode)child.kill('SIGTERM');
    await exited;
  }
}
