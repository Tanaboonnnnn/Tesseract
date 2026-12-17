// Execute the actual pinned RC3 source (not a recreation of its SQLite queries).
// Only the caller's synthetic workspace snapshots and disposable profiles are accepted.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

const pin='e88e38e4c77f91ced04751760a09fcb0b5fa51d8';
const repo=path.resolve(import.meta.dirname,'../../../..');
const win=process.platform==='win32';

// The current checkout uses these reviewed non-lifecycle commands. The
// comparator runs neither command and serves only the pinned RC3 source.
const approvedCommands = {
  "build:server": "node scripts/build-server.mjs",
  test: "node --test scripts/setup-data.test.ts scripts/drive-build.test.ts && npm run test --workspaces --if-present",
};
export function assertLegacyDependencyInputs(pinnedManifest, currentManifest, pinnedLock, currentLock) {
  assert(Buffer.isBuffer(pinnedLock) && Buffer.isBuffer(currentLock) && pinnedLock.equals(currentLock),
    "Legacy comparator requires the exact pinned lockfile");
  const read = bytes => {
    const manifest = JSON.parse(bytes);
    assert(manifest && typeof manifest === "object" && !Array.isArray(manifest) &&
      manifest.scripts && typeof manifest.scripts === "object" && !Array.isArray(manifest.scripts),
      "Missing dependency manifest contract");
    return manifest;
  };
  const pinned = read(pinnedManifest), current = read(currentManifest);
  for (const [key, change] of Object.entries(approvedCommands)) {
    const original = pinned.scripts[key], actual = current.scripts[key];
    assert(typeof original === "string" && (actual === original || actual === change),
      "Legacy comparator found an unreviewed build or test command");
    current.scripts[key] = original;
  }
  // Preserve every other input, including workspaces, dependencies, overrides,
  // package-manager settings and install lifecycle hooks.
  assert(isDeepStrictEqual(pinned, current), "Legacy comparator dependency or lifecycle inputs differ");
}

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
  // RC3 must run RC3's own workspace sources, including core. The current
  // candidate is expected to change them. Reuse only third-party packages
  // from npm ci against an identical lockfile; never reuse an @tesseract link.
  const [pinnedManifest, currentManifest, pinnedLock, currentLock] = await Promise.all([
    fs.readFile(path.join(cwd, "package.json")),
    fs.readFile(path.join(repo, "app", "package.json")),
    fs.readFile(path.join(cwd, "package-lock.json")),
    fs.readFile(path.join(repo, "app", "package-lock.json")),
  ]);
  assertLegacyDependencyInputs(pinnedManifest, currentManifest, pinnedLock, currentLock);
  const installed=await fs.realpath(path.join(repo,'app','node_modules'));
  const modules=path.join(cwd,'node_modules'), scope=path.join(modules,'@tesseract');
  await fs.mkdir(scope,{recursive:true});
  for (const ent of await fs.readdir(installed,{withFileTypes:true})) {
    if (ent.name.startsWith('.') || ent.name==='@tesseract') continue;
    assert(ent.isDirectory()&&!ent.isSymbolicLink(),'Unexpected non-package in npm ci');
    await fs.symlink(path.join(installed,ent.name),path.join(modules,ent.name),win?'junction':'dir');
  }
  const workspaces=new Map();
  for (const group of ['packages','apps']) {
    for (const name of await fs.readdir(path.join(cwd,group))) {
      const dir=path.join(cwd,group,name);
      const pkg=JSON.parse(await fs.readFile(path.join(dir,'package.json'),'utf8'));
      assert.match(pkg.name,/^@tesseract\/[a-z0-9-]+$/);
      assert(!workspaces.has(pkg.name));
      workspaces.set(pkg.name,dir);
      const link=path.join(scope,pkg.name.slice('@tesseract/'.length));
      await fs.symlink(dir,link,win?'junction':'dir');
      assert.equal(path.relative(await fs.realpath(dir),await fs.realpath(link)),'');
    }
  }
  for (const pkg of ['@tesseract/core','@tesseract/gcal','@tesseract/mcp']) assert(workspaces.has(pkg));
  // Remove only our links (not their targets), especially Windows junctions.
  return {entry:path.join(cwd,'apps/server/src/main.ts'),close:async()=>{
    for(const name of await fs.readdir(scope)) await fs.unlink(path.join(scope,name));
    await fs.rmdir(scope);
    for(const name of await fs.readdir(modules)) await fs.unlink(path.join(modules,name));
    await fs.rmdir(modules);
  }};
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
