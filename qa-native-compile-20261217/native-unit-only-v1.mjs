// Exact no-package Rust test link and unit tests. No product binary is built or run.
// All package-verification compile-time env variables stay absent.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,mkdtemp,mkdir,readFile,readdir,realpath,rm} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import {basename,dirname,isAbsolute,join,resolve,win32} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";

const sourceManifestPin="4e21e00b75b13751bc255950f822b3fb7b273dc14b092e51e0abb875ff30c831";
const observedManifestPin="c13b655fb73d0a9e8c80d67043ff8e02d6dee6e86e7ec11f980f79342d17f8f2";
const approvedSdkDir=String.raw`C:\Program Files (x86)\Windows Kits\10\Lib\10.0.26100.0`;
const approvedMsvcDir=String.raw`C:\Program Files\Microsoft Visual Studio\18\Enterprise\VC\Tools\MSVC\14.52.37025`;
const systemRoot=String.raw`C:\Windows`;
const localTemp=String.raw`C:\Users\runneradmin\AppData\Local\Temp`;
const anchor="two_independent_processes_hold_shared_lease_until_each_owned_child_exits";

const normalize=p=>process.platform==="win32"?resolve(p).toLowerCase():resolve(p);
const contains=(parent,child)=>normalize(child).startsWith(normalize(parent)+(process.platform==="win32"?"\\":"/"));
async function sha(path){const h=createHash("sha256");for await(const b of createReadStream(path))h.update(b);return h.digest("hex")}
async function plain(path, directory=false){
 assert(isAbsolute(path),"absolute local path required");
 if(process.platform==="win32")assert(/^[a-zA-Z]:\\/.test(path),"local drive path required");
 const s=await lstat(path,{bigint:true});
 assert.equal(normalize(await realpath(path)),normalize(path),"path does not match real target");
 assert(!s.isSymbolicLink()&&(directory?s.isDirectory():s.isFile()),"not a plain required path kind");
 if(!directory)assert.equal(s.nlink,1n,"unexpected alias");
 return path;
}
async function verifyEntry(entry){
 await plain(entry.path);assert.match(entry.sha256,/^[a-f0-9]{64}$/);
 assert.equal((await lstat(entry.path)).size,entry.bytes,"known tool/library size changed");
 assert.equal(await sha(entry.path),entry.sha256,"known tool/library SHA changed");
}
async function verifySources(source, manifest){
 await plain(source,true);await plain(manifest);
 assert.equal(await sha(manifest),sourceManifestPin,"reviewed source manifest mismatch");
 const rows=new Map();
 for(const line of (await readFile(manifest,"utf8")).trimEnd().split("\n")){
   const m=/^([a-f0-9]{64})  \.\/(Cargo\.(?:toml|lock)|src\/[a-z0-9_]+\.rs)$/.exec(line);
   assert(m&&!rows.has(m[2]),"unexpected source manifest line");rows.set(m[2],m[1]);
 }
 assert.equal(rows.size,15);
 const root=(await readdir(source)).sort();
 assert.deepEqual(root,["Cargo.lock","Cargo.toml","src"]);
 const src=join(source,"src");await plain(src,true);
 const names=(await readdir(src)).map(n=>"src/"+n).sort();
 assert.deepEqual(names,[...rows.keys()].filter(n=>n.startsWith("src/")).sort());
 for(const [file,digest] of rows){const path=await plain(join(source,file));assert.equal(await sha(path),digest,"source bytes drift")}
}
async function rejectCargoConfig(cwd){
 for(let dir=cwd;;dir=dirname(dir)){
   for(const name of [".cargo/config",".cargo/config.toml"]){
     try{await lstat(join(dir,name));assert.fail("ambient Cargo configuration");}
     catch(e){if(e.code!=="ENOENT")throw e;}
   }
   if(dirname(dir)===dir)break;
 }
}
function invoke(exe,args,opts){
 const r=spawnSync(exe,args,{cwd:opts.cwd,env:opts.env,shell:false,encoding:"utf8",
   stdio:["ignore","pipe","pipe"],timeout:opts.ms??120000,maxBuffer:4_000_000});
 if(r.error)throw r.error;
 if(r.status!==0){console.error(r.stdout,r.stderr);throw Error("reviewed command failed")}
 return r.stdout;
}
export function verifyTests(stdout){
 assert.equal((stdout.match(/^running 28 tests\r?$/gm)||[]).length,1,"unexpected test count");
 const rows=[...stdout.matchAll(/^test ([-:\w]+) \.\.\. ok\r?$/gm)].map(x=>x[1]);
 assert.equal(rows.length,28);assert.equal(new Set(rows).size,28);
 for(const name of [anchor,"test_medium_must_pin_exact_real_ntfs_volume_and_control_acl",
   "child_readiness_rejects_wrong_pid_prefix_or_unframed_data","launch_ready_id_is_exact_and_only_for_correlation"]){
   assert.equal(rows.filter(x=>x.endsWith("::"+name)).length,1,"specific native fixture absent: "+name);
 }
 const report=/^test result: ok\. 28 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out(?:; finished in [\d.s]+)?\r?$/gm;
 assert.equal((stdout.match(report)||[]).length,1,"partial/filtered test result");
}
function decodeRsp(buffer){
 if(buffer[0]===255&&buffer[1]===254)return buffer.subarray(2).toString("utf16le");
 return new TextDecoder("utf-8",{fatal:true}).decode(buffer);
}
export function parseLinkRsp(buffer){
 const raw=decodeRsp(buffer).trim();assert(raw&&!raw.includes("\0"));
 const tokens=raw.match(/"[^"\r\n]+"|[^\s"]+/g)??[];
 assert.equal(raw.replace(/"[^"\r\n]+"|[^\s"]+/g,"").trim(),"","unrecognized link response syntax");
 const paths=[];
 for(let value of tokens){
   if(value.startsWith('"')&&value.endsWith('"'))value=value.slice(1,-1);
   // LINKREPROFULLPATHRSP documents absolute input files only. Don't execute
   // it or accept unknown switches, relative references, UNC or device paths.
   assert(/^[a-zA-Z]:\\[^\\\r\n]/.test(value)&&!/[:*?"<>|]/.test(value.slice(2)),"nonliteral link response input");
   assert(win32.normalize(value)===value,"nonnormal link input");
   paths.push(value);
 }
 assert(paths.length>0&&paths.length<=512,"unexpected input count");
 return [...new Map(paths.map(p=>[p.toLowerCase(),p])).values()];
}
async function firstHit(dirList, basename){
 for(const dir of dirList){
    const q=join(dir,basename);
    try{await lstat(q);return q;} catch(e){if(e.code!=="ENOENT")throw e;}
 }
 return null;
}
export function generatedLinkInput(file,target,tmp){
 // Windows Rust/LLVM also emits symbols.o. Permit .o only inside the same
 // disposable runner-owned compile target/temp as other generated inputs.
 // Vendor-path inputs intentionally keep their stricter extension guard.
 const normalizeLocal=p=>win32.normalize(p).toLowerCase();
 const under=(dir,path)=>normalizeLocal(path).startsWith(normalizeLocal(dir).replace(/\\$/,"")+"\\");
 return (under(target,file)||under(tmp,file))&&/\.(?:o|obj|rlib|lib|res)$/i.test(win32.basename(file));
}
async function auditLink(path,{known,dirs,target,tmp,rustTarget,rustStd}){
 const groups={known:[],officialPathOnly:[],generated:[]};await plain(path);
 assert((await lstat(path)).size<=256*1024,"oversized link response");
 let hasKernel=false,hasRust=false;
 for(const file of parseLinkRsp(await readFile(path))){
   await plain(file);const name=basename(file);
   const matches=known.get(name.toLowerCase());
   if(matches){
      assert.equal(normalize(file),normalize(matches.path),"pinned linker library resolved differently");
      await verifyEntry(matches);groups.known.push(name);if(name.toLowerCase()==="kernel32.lib")hasKernel=true;
   }else if(normalize(file)===normalize(rustStd.path)){
      await verifyEntry(rustStd);hasRust=true;
   }else if(dirs.some(dir=>contains(dir,file))||contains(rustTarget,file)){
      assert(/\.(?:lib|rlib|obj)$/i.test(name),"unexpected official library input format");
      if(/\.lib$/i.test(name)&&dirs.some(dir=>contains(dir,file))){
        assert.equal(normalize(await firstHit(dirs,name)),normalize(file),"actual SDK/MSVC archive differs from ordered LIB");
      }
      groups.officialPathOnly.push({name,sha256:await sha(file)});
   }else{
      assert(generatedLinkInput(file,target,tmp),"unexpected generated library location");
      groups.generated.push({name,sha256:await sha(file)});
   }
 }
 assert(hasKernel&&hasRust,"did not see actual pinned kernel32 and Rust standard library in link response");
 return groups;
}
export function cargoTestArtifact(messages,source,target){
 // Cargo Book compiler-artifact schema is the authority, not a guessed
 // target/debug/deps layout. This dependency-free sealed crate emits only
 // one fresh executable for the test profile.
 assert(Array.isArray(messages));
 const built=messages.filter(x=>x.reason==="build-finished");
 assert.equal(built.length,1,"Cargo did not report an exact build finish");
 assert.equal(built[0].success,true,"Cargo did not report successful compile/link");
 const executable=messages.filter(x=>x.reason==="compiler-artifact"&&x.executable);
 assert.equal(executable.length,1,"expected sole executable compiler artifact");
 const a=executable[0], unit=a.target;
 assert(a.profile?.test===true&&a.fresh===false,"not a fresh Cargo test profile");
 assert.equal(unit?.name,"tesseract-sidecar");
 assert.deepEqual(unit.kind,["bin"]);assert.deepEqual(unit.crate_types,["bin"]);
 assert.equal(unit.test,true,"Cargo declared a non-test target");
 assert(Array.isArray(a.features));
 assert.deepEqual([...a.features].sort(),["workspace-enrolled-launcher","workspace-relocation-integration"].sort());
 assert(isAbsolute(unit.src_path)&&normalize(unit.src_path)===normalize(join(source,"src","main.rs")),
   "Cargo artifact has different sealed target source");
 assert(isAbsolute(a.manifest_path)&&normalize(a.manifest_path)===normalize(join(source,"Cargo.toml")),
   "Cargo artifact manifest differs from sealed crate");
 assert(typeof a.package_id==="string"&&/^(?:path\+)?file:/.test(a.package_id),"not a local sealed Cargo package");
 const pkg=new URL(a.package_id.replace(/^path\+/,""));
 assert(pkg.protocol==="file:"&&!pkg.hostname&&!pkg.search,"unexpected package directory source");
 assert(pkg.hash==="#tesseract-sidecar@0.1.0"||pkg.hash==="#0.1.0","unexpected Cargo package identity");
 pkg.hash="";
 assert.equal(normalize(fileURLToPath(pkg)),normalize(source),"Cargo package is not sealed launcher directory");
 assert(Array.isArray(a.filenames)&&a.filenames.some(f=>typeof f==="string"&&normalize(f)===normalize(a.executable)),
   "emitted executable not among Cargo's artifact outputs");
 assert(isAbsolute(a.executable)&&contains(target,a.executable),"test artifact outside disposable owned target");
 // No diagnostic prints an untrusted absolute path. A logged relative path
 // is made only from bounded Cargo generated directory/name syntax.
 const rawRel=process.platform==="win32"?win32.relative(target,a.executable):a.executable.slice(target.length+1);
 const rel=rawRel.replaceAll("\\","/");
 assert.equal(normalize(join(target,rawRel)),normalize(a.executable),"Cargo local path discrepancy");
 assert(/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(rel)&&rel.length<=180&&
   rel.split("/").every(n=>n!=="."&&n!==".."),"unexpected relative Cargo output path");
 console.log("Cargo selected fresh test executable under owned target: "+rel);
 assert(/^tesseract[-_]sidecar(?:-[a-f0-9]{16})?\.exe$/i.test(basename(a.executable)),"unexpected executable target name");
 return a.executable;
}
async function run(source,sourceManifest,evidencePath){
 assert(process.platform==="win32"&&process.arch==="x64"&&process.env.RUNNER_ENVIRONMENT==="github-hosted"&&
        process.env.ImageOS==="win25-vs2026","unreviewed Windows runner family");
 source=await plain(source,true);
 await verifySources(source,sourceManifest);
 await rejectCargoConfig(source);
 await plain(evidencePath);assert.equal(await sha(evidencePath),observedManifestPin,"tool-run evidence changed");
 const evidence=JSON.parse(await readFile(evidencePath,"utf8"));assert.equal(evidence.run,50113349301);
 const {hostedTools:ht,linkerCandidate:lc,sdkCandidate:sdk}=evidence.facts;
 const {node,rust,cargo,standardLibrary:rustStd}=ht; const linker=lc.linker;
 const nodePath=await plain(process.execPath);assert.equal(normalize(nodePath),normalize(node.path));
 assert.equal(process.version,ht.nodeVersion,"Node recorded version before main changed");
 const critical=[node,rust,cargo,rustStd,linker,lc.defaultToolsMarker,...lc.adjacentCandidates,...sdk.libraries];
 assert.equal(lc.adjacentCandidates.length,3); assert.equal(sdk.libraries.length,6);assert.equal(sdk.version,"10.0.26100.0");
 for(const item of critical)await verifyEntry(item);
 assert.equal(normalize(sdk.path),normalize(join(approvedSdkDir,"um","x64")));
 assert.equal(normalize(dirname(linker.path)),normalize(join(approvedMsvcDir,"bin","Hostx64","x64")));
 const includes=[]; // No C/C++ extension or build.rs exists; configure no INCLUDE overrides.
 const dirs=[join(approvedMsvcDir,"lib","x64"),join(approvedSdkDir,"ucrt","x64"),sdk.path];
 for(const p of dirs)await plain(p,true);
 const known=new Map(sdk.libraries.map(x=>[basename(x.path).toLowerCase(),x]));
 for(const [key,value] of known)assert.equal(normalize(await firstHit(dirs,key)),normalize(value.path),"pinned SDK library shadowed");
 // Known Folder under ephemeral hosted standard account. NTFS is independently
 // checked by workflow using Get-Volume before launching this verifier.
 const ephemeral=await plain(localTemp,true);await rejectCargoConfig(ephemeral);
 const cwd=await mkdtemp(join(ephemeral,"tess-rust-compile-"));
 try{
   const tmp=join(cwd,"tmp"),home=join(cwd,"cargo"),target=join(cwd,"target"),rsp=join(cwd,"inputs.rsp");
   for(const d of [tmp,home,target])await mkdir(d);await rejectCargoConfig(cwd);
   const env={SystemRoot:systemRoot,WINDIR:systemRoot,TEMP:tmp,TMP:tmp,
     PATH:[dirname(rust.path),dirname(linker.path),join(systemRoot,"System32")].join(";"),
     CARGO_HOME:home,CARGO_TARGET_DIR:target,RUSTC:rust.path,
     CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER:linker.path,CARGO_INCREMENTAL:"0",CARGO_TERM_COLOR:"never",
     LIB:dirs.join(";"),INCLUDE:includes.join(";"),
     CARGO_ENCODED_RUSTFLAGS:["-C","save-temps=yes","-C","link-arg=/LINKREPROFULLPATHRSP:"+rsp].join("\x1f")};
   // Audit all compiler entrypoints using a sterile whitelist which contains
   // neither real app tokens nor TESS_BUILD_* compile-time inputs.
   assert(!Object.keys(env).some(k=>k.startsWith("TESS_BUILD_")));
   const call=(exe,args,ms)=>invoke(exe,args,{cwd,env,ms});
   assert.equal(call(rust.path,["-vV"]).trim(),ht.rustVersion);
   assert.equal(call(cargo.path,["-V","-v"]).trim(),ht.cargoVersion);
   assert.equal(normalize(call(rust.path,["--print","sysroot"]).trim()),normalize(ht.rustSysroot));
   const rustTarget=await plain(call(rust.path,["--target","x86_64-pc-windows-msvc","--print","target-libdir"]).trim(),true);
   assert.equal(normalize(rustTarget),normalize(ht.rustTargetLibDir));
   assert.equal(normalize(rustTarget),normalize(dirname(rustStd.path)));
   assert.deepEqual((await readdir(rustTarget)).filter(n=>/^libstd-[a-f0-9]+\.rlib$/.test(n)),[basename(rustStd.path)]);
   const output=call(cargo.path,["test","--no-run","--locked","--offline","--target","x86_64-pc-windows-msvc",
       "--features","workspace-enrolled-launcher","--manifest-path",join(source,"Cargo.toml"),"--message-format=json"],180000);
   const messages=output.trimEnd().split(/\r?\n/).map(l=>JSON.parse(l));
   for(const message of messages.filter(x=>x.reason==="compiler-message")){
      if(message.message?.rendered)console.error(message.message.rendered);
   }
   const binary=await plain(cargoTestArtifact(messages,source,target));
   const binaryStats=await lstat(binary);
   assert(binaryStats.size>0&&binaryStats.size<=64*1024*1024,"unusable test executable");
   const binaryTag=await readFile(binary);
   assert(binaryTag[0]===0x4d&&binaryTag[1]===0x5a,"test artifact is not a Windows PE candidate");
   const unitBinarySha256=await sha(binary);
   const audit=await auditLink(rsp,{known,dirs,target,tmp,rustTarget,rustStd});
   console.log("Actual linker input scope (unmeasured vendor libraries are path-qualified only): "+JSON.stringify(audit));
   await verifySources(source,sourceManifest);
   for(const item of critical)await verifyEntry(item);
   assert.equal(await sha(binary),unitBinarySha256,"test executable changed between Cargo and audit");
   // Only the single reviewed disposable test harness, with the known two-child
   // fixture, is executed; no product entrypoint, build --release, or installer.
   const logs=call(binary,["--test-threads=1"],120000);
   verifyTests(logs);console.log(logs);
   assert.equal(await sha(binary),unitBinarySha256);
   await verifySources(source,sourceManifest);
   for(const item of critical)await verifyEntry(item);
   console.log(JSON.stringify({scope:"Rust feature-linked unit tests only",testCount:28,anchor,
      imageVersion:process.env.ImageVersion,knownToolEvidence:observedManifestPin,sourceManifestPin,unitBinarySha256}));
 } finally {await rm(cwd,{recursive:true,force:true})}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 assert.equal(process.argv.length,5,"requires exact source dir/manifest/observations.json");
 await run(...process.argv.slice(2));
}
