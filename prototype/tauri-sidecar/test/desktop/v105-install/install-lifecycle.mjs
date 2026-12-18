import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

// Only this project and an expendable GitHub runner may install the packages.
assert.equal(process.env.GITHUB_ACTIONS,"true");
assert.equal(process.env.RUNNER_ENVIRONMENT,"github-hosted");
assert.equal(process.env.RUNNER_ARCH,"X64");
assert.equal(process.env.GITHUB_REPOSITORY,"Tanaboonnnnn/Tesseract");
assert.equal(process.env.GITHUB_REF_NAME,"qa/tesseract-reliability-1.0.5-windows-reinstall");
assert.equal(process.env.GITHUB_RUN_ATTEMPT,"1");
const win = process.platform==="win32";
assert(win,"This successor run is Windows-only; preserve the original Ubuntu result.");
const expected = win
  ? {"1.0.4":[27888010,"2f3769cae94302a5ffeb1b08957c3a6caec1bbe2fe854ebc31beada080a0c059"],"1.0.5":[27896071,"f3549961eaf57e95f4d9c3ea8662889eba9ebd20912ae8b469a5a38c8eb8ee1f"]}
  : {"1.0.4":[52100320,"994de7dfa048c341d079da4441c498a239f670b3293f265ce25c0bb4aa150c71"],"1.0.5":[52104066,"52f52e12e580597fcd476918d94b6a2cc7d39ac1a03e691a91b864d2292e7e52"]};
assert(Number.isSafeInteger(expected["1.0.5"][0])&&expected["1.0.5"][0]>0&&expected["1.0.5"][0]<128*2**20);
assert.match(expected["1.0.5"][1],/^[a-f0-9]{64}$/);
const [base, candidate, , scratch] = process.argv.slice(2); // Third argument is the sample workspace fixture.
assert([base,candidate,scratch].every(x=>x&&isAbsolute(x)));
const runner = await realpath(process.env.RUNNER_TEMP);
assert.equal(await realpath(scratch),scratch);
const within = relative(runner,scratch);
assert(/^tesseract-installed-[A-Za-z0-9_-]+$/.test(within));
const paths = {"1.0.4":base,"1.0.5":candidate};
const sha = async path=>{
  const h=createHash("sha256");
  for await(const b of createReadStream(path)) h.update(b);
  return h.digest("hex");
};
async function verify(version){
  const p=paths[version],s=await lstat(p);
  assert(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1);
  assert.equal(dirname(await realpath(p)),scratch);
  assert.deepEqual([s.size,await sha(p)],expected[version]);
}
await verify("1.0.4");await verify("1.0.5");
const name = "tesseract-desktop-candidate";
let root, active, stateRoot, sentinel;
const sentinelValue = randomUUID();
async function verifySentinel(){
  assert(sentinel && samePath(await realpath(stateRoot), stateRoot));
  const observed=await lstat(sentinel);
  assert(observed.isFile()&&!observed.isSymbolicLink()&&observed.nlink===1);
  assert(samePath(await realpath(sentinel),sentinel));
  assert.equal(await readFile(sentinel,"utf8"),sentinelValue);
}
const samePath=(a,b)=>win?a.toLowerCase()===b.toLowerCase():a===b;
const captured = (cmd,args)=>{
  const p=spawnSync(cmd,args,{encoding:"utf8",timeout:60_000});
  if(p.error || p.status!==0) throw p.error??new Error("Native state check failed: "+cmd);
  return p.stdout.trim();
};
function exec(phase,cmd,args,nsisUninstall=false,extraEnv={}){
  return new Promise((ok,fail)=>{
    const started=Date.now();
    console.log(JSON.stringify({nativeInstallPhase:phase,state:"start"}));
    const child=spawn(cmd,args,nsisUninstall?{
      argv0:'"'+cmd+'"',windowsVerbatimArguments:true,cwd:dirname(cmd),
      stdio:"ignore",windowsHide:true,
    }:{env:{...process.env,...extraEnv},stdio:"inherit",windowsHide:true});
    const timer=setTimeout(()=>{child.kill();fail(new Error(phase+": command timeout"));},150_000);
    child.once("error",e=>{clearTimeout(timer);fail(new Error(phase+": spawn failed "+(e.code??"unknown")));});
    child.once("exit",(code,sig)=>{
      clearTimeout(timer);
      console.log(JSON.stringify({nativeInstallPhase:phase,state:"exit",code,signal:sig,elapsedMs:Date.now()-started}));
      if(code===0&&sig===null) ok();else fail(new Error(phase+": exit "+code+" / "+(sig??"no signal")));
    });
  });
}
function installNSIS(phase,file){
  // Use the same Start-Process /S path as the proven v1.0.4 qualification.
  // The only supplied path is a literal digest-verified file in the owned scratch directory.
  const script=[
    "$ErrorActionPreference='Stop'",
    "$file=$env:TESSERACT_PINNED_INSTALLER",
    "$dir=Split-Path -LiteralPath $file",
    "$child=Start-Process -FilePath $file -ArgumentList '/S' -WorkingDirectory $dir -PassThru",
    "if(!$child.WaitForExit(120000)){try{$child.Kill()}catch{};exit 124}",
    "exit $child.ExitCode",
  ].join("; ");
  return exec(phase,"pwsh.exe",["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],false,{TESSERACT_PINNED_INSTALLER:file});
}
async function absent(p){
  try { await lstat(p); return false; } catch(e){ if(e?.code==="ENOENT")return true; throw e; }
}
if(win) {
  const local=captured("pwsh.exe",["-NoProfile","-NonInteractive","-Command","[Environment]::GetFolderPath('LocalApplicationData')"]);
  assert(isAbsolute(local) && samePath(await realpath(local),local));
  root=join(local,"Tesseract Desktop Candidate");
  stateRoot=join(local,"Tesseract Desktop Candidate Data");
  assert(await absent(root) && await absent(stateRoot), "Refusing pre-existing Candidate state");
} else {
  assert.equal(process.getuid()===0,false);
  const os=captured("/bin/cat",["/etc/os-release"]);
  assert(/^ID=ubuntu$/m.test(os)&&/^VERSION_ID="?24\.04"?$/m.test(os));
  const status=spawnSync("/usr/bin/dpkg-query",["-W",name],{encoding:"utf8"});
  assert.equal(status.status,1,"Candidate package must not preexist");
  root="/usr/lib/Tesseract Desktop Candidate";
  assert(await absent(root) && await absent("/usr/bin/tesseract-desktop-candidate"));
}
for(const path of [base,candidate]) assert(!/["\r\n]/.test(path));
let switchCount=0;
let aptIndexRefreshed=false;
export async function install(version){
  if(active===version) return join(root,"p5");
  await verify(version);
  const phase = (!active?"fresh-install":version==="1.0.5"?"program-only-reinstall":"offline-rollback")+"-"+version;
  if(win){
    if(active) {
      assert(samePath(await realpath(root),root));
      assert(!/["\r\n]/.test(root));
      assert((active==="1.0.4"&&version==="1.0.5")||(active==="1.0.5"&&version==="1.0.4"), "Unexpected NSIS version transition");
    }
    // The documented supported route unregisters only owned program binaries.
    // The separate real Candidate Data sentinel must remain unchanged.
    if(active){
      await verifySentinel();
      const uninstaller=join(root,"uninstall.exe");
      const s=await lstat(uninstaller);
      assert(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1);
      assert(samePath(await realpath(uninstaller),uninstaller));
      const owned=join(scratch,"owned-uninstall-"+(++switchCount)+".exe");
      await copyFile(uninstaller,owned,1);
      await exec(phase+"-remove-program-only",owned,["/S","_?="+root],true);
      await verifySentinel();
    }
    await installNSIS(phase,paths[version]);
    if(!active){
      assert(await absent(stateRoot),"Fresh installer unexpectedly created external profile");
      await mkdir(stateRoot);
      assert(samePath(await realpath(stateRoot),stateRoot));
      sentinel=join(stateRoot,"tesseract-qa-retained-state.txt");
      await writeFile(sentinel,sentinelValue,{flag:"wx",mode:0o600});
    }
    await verifySentinel();
  } else {
    const query=field=>captured("/usr/bin/dpkg-deb",["--field",paths[version],field]);
    assert.deepEqual([query("Package"),query("Architecture"),query("Version")],[name,"amd64",version]);
    if(!aptIndexRefreshed){
      await exec("ubuntu-refresh-signed-apt-index","/usr/bin/sudo",["-n","/usr/bin/apt-get","-o","APT::Update::Error-Mode=any","update"]);
      aptIndexRefreshed=true;
    }
    await exec(phase,"/usr/bin/sudo",["-n","/usr/bin/apt-get","-y","--no-remove","--no-install-recommends",...(active?["--allow-downgrades"]:[]),"install",paths[version]]);
    assert.equal(captured("/usr/bin/dpkg-query",["-W","-f="+"$"+"{Version}",name]),version);
  }
  assert(samePath(await realpath(root),root));
  const payload=join(root,"p5");
  assert(samePath(await realpath(payload),payload));
  const executable=win?join(root,"tesseract-sidecar.exe"):join(payload,"tesseract-candidate-sidecar");
  const x=await lstat(executable);
  assert(x.isFile()&&!x.isSymbolicLink()&&samePath(await realpath(executable),executable));
  active=version;
  return payload;
}
export async function verifyAll(){await verify("1.0.4"); await verify("1.0.5"); await verifySentinel();}
