// Host-native staging only. Run npm ci inside app first. No installer is created.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { driveBuildDefines } from "../../app/scripts/drive-build.ts";
const opts = parseArgs({ options: { archive:{type:"string"}, launcher:{type:"string"}, "launcher-only":{type:"boolean"}, "resources-only":{type:"boolean"}, "candidate-import-only":{type:"boolean"} } }).values;
const root = import.meta.dirname, app = resolve(root,"../../app"), tauri = join(root,"src-tauri");
const win=process.platform==="win32", version="24.22.3", triple=win?"x86_64-pc-windows-msvc":"x86_64-unknown-linux-gnu";
if(process.arch!=="x64"||!["linux","win32"].includes(process.platform)) throw Error("Host must be Windows or Linux x64");
const ext=win?".exe":"", name="node-v"+version+"-"+(win?"win-x64":"linux-x64"), archive=name+(win?".zip":".tar.xz");
// Pinned from https://nodejs.org/download/release/v24.22.3/SHASUMS256.txt
const expected=win?"e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f":"4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb";
const run=(prog,args,cwd=app)=>{const p=spawnSync(prog,args,{cwd,stdio:"inherit"});if(p.error||p.status!==0) throw p.error||Error(prog+" exited "+p.status);};
// Candidate-only cold helper. Do not alter the shared server/MCP chunk graph or the reference Preview.
if(opts["candidate-import-only"]){
 if(Object.keys(opts).length!==1)throw Error("Do not combine Candidate import staging with other modes");
 const esbuild=createRequire(join(app,"package.json"))("esbuild");
 const output=join(tauri,"staged","backend","desktop-import.mjs");
 await stat(join(tauri,"staged","backend","server.mjs"));
 await esbuild.build({absWorkingDir:app,entryPoints:["packages/core/src/desktop-import-cli.ts"],outfile:output,
  bundle:true,platform:"node",target:"node24",format:"esm",minify:true,legalComments:"inline",
  banner:{js:"import { createRequire as __tRequire } from 'node:module'; const require = __tRequire(import.meta.url);"},logLevel:"warning"});
 console.log("Staged Candidate-only desktop import helper");process.exit(0);
}
if(opts["resources-only"]&&opts["launcher-only"]) throw Error("Choose only one staging mode");
const driveDefines=driveBuildDefines();
if(process.env.TESSERACT_REQUIRE_BUNDLED_DRIVE==="1" && driveDefines.__TESSERACT_BUILTIN_DRIVE_CONFIG__==="null") {
 throw Error("Bundled Drive setup is required for this release build.");
}
const sha=async(path)=>{const h=createHash("sha256");for await(const s of createReadStream(path))h.update(s);return h.digest("hex");};
if(!opts["launcher-only"]){
 const require=createRequire(join(app,"package.json")), esbuild=require("esbuild");
 const scratch=await mkdtemp(join(tmpdir(),"tesseract-stage-"));
 try {
 const input=opts.archive?resolve(opts.archive):join(scratch,archive);
 if(!opts.archive){const r=await fetch("https://nodejs.org/download/release/v"+version+"/"+archive,{signal:AbortSignal.timeout(120_000)});if(!r.ok)throw Error("Node download HTTP "+r.status);await pipeline(r.body,createWriteStream(input,{flags:"wx"}));}
 if(await sha(input)!==expected)throw Error("Node archive SHA-256 mismatch: "+basename(input));
 const rel=win?"node.exe":"bin/node";run("tar",["-xf",input,"-C",scratch,name+"/"+rel,name+"/LICENSE"],scratch);
 const staged=join(tauri,"staged"), work=await mkdtemp(join(tauri,".stage-"));
 try{
 for(const dir of ["backend","node","licenses"])await mkdir(join(work,dir));
 const node=join(work,"node","node"+ext);
 await copyFile(join(scratch,name,rel),node);if(!win)await chmod(node,0o755);
 await copyFile(join(scratch,name,"LICENSE"),join(work,"node","LICENSE"));
 await copyFile(resolve(root,"../../LICENSE"),join(work,"licenses","TESSERACT-LICENSE"));
 await copyFile(join(app,"apps","server","src","gemini","COMGU-LICENSE"),join(work,"licenses","COMGU-LICENSE"));
 const sanity=spawnSync(node,["-p","process.versions.node"],{encoding:"utf8"});if(sanity.status!==0||sanity.stdout.trim()!==version)throw Error("Pinned runtime failed sanity check");
 // Existing vendor script and Vite CLI, directly with pinned node (no npm shim on Windows).
 const web=join(app,"apps/web");
 run(node,[join(web,"scripts/vendor.mjs")],web);
 const viteRoot=dirname(require.resolve("vite/package.json"));run(node,[join(viteRoot,"bin/vite.js"),"build","--outDir",join(work,"web")],web);
 await esbuild.build({absWorkingDir:app,entryPoints:{server:"apps/server/src/main.ts","mcp-stdio":"apps/mcp/src/main.ts"},bundle:true,platform:"node",format:"esm",target:"node24",splitting:true,chunkNames:"chunk-[hash]",outdir:join(work,"backend"),outExtension:{".js":".mjs"},banner:{js:"import { createRequire as __tRequire } from 'node:module'; const require = __tRequire(import.meta.url);"},define:driveDefines,logLevel:"warning"});
 await stat(join(work,"web/index.html"));
 await writeFile(join(work,"node","provenance.json"),JSON.stringify({version,archive,archiveSha256:expected,binarySha256:await sha(node)},null,2)+"\n");
 const removeStage = path => rm(path,{recursive:true,force:true,maxRetries:6,retryDelay:200});
 await removeStage(staged);
 if(win){
   // Windows can keep the temporary output directory open briefly after node.exe exits.
   // Copy the finished stage; do not rename a tree with executable handles.
   try { await cp(work,staged,{recursive:true,force:false,errorOnExist:true}); }
   catch(error) { await removeStage(staged); throw error; }
 } else await rename(work,staged);
 const publishedNode = join(staged,"node","node"+ext);
 const published = JSON.parse(await readFile(join(staged,"node","provenance.json"),"utf8"));
 if(await sha(publishedNode)!==published.binarySha256) throw Error("Published portable runtime failed checksum");
 console.log("Verified resources: "+staged);
 }finally{await rm(work,{recursive:true,force:true,maxRetries:6,retryDelay:200});}
 }finally{await rm(scratch,{recursive:true,force:true});}
}
if(!opts["resources-only"]){
 const launcher=opts.launcher?resolve(opts.launcher):join(root,"launcher","target","release","tesseract-sidecar"+ext);
 if(!opts.launcher)run("cargo",["build","--locked","--release","--manifest-path",join(root,"launcher","Cargo.toml"),"--target-dir",join(root,"launcher","target")],root);
 const bin=join(tauri,"binaries");await mkdir(bin,{recursive:true});const dst=join(bin,"tesseract-sidecar-"+triple+ext);await copyFile(launcher,dst);if(!win)await chmod(dst,0o755);console.log("External binary: "+dst);
}
