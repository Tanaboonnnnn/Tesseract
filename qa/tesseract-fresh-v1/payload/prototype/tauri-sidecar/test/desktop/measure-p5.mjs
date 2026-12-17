// Read-only measurement. No preparation, product/installer execution or remote operation.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const HEADER='TESSERACT-P5-MANIFEST/1\n';
const PACKAGE_LIMIT=512;
const RESERVED=/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\.|$)/i;
const REQUIRED=Object.freeze({
 'node/node.exe':'TESS_BUILD_NODE_SHA256',
 'backend/server.mjs':'TESS_BUILD_SERVER_SHA256',
 'backend/mcp-stdio.mjs':'TESS_BUILD_MCP_SHA256',
 'web/index.html':'TESS_BUILD_WEB_INDEX_SHA256',
});
const compare=(a,b)=>a<b?-1:a>b?1:0;
const checked=(part)=>/^[A-Za-z0-9_.-]{1,180}$/.test(part)&&!part.endsWith('.')&&!RESERVED.test(part);
const comparable=(p)=>process.platform==='win32'?resolve(p).toLowerCase():resolve(p);
async function fileHash(path) {
 const digest=createHash('sha256');
 for await(const slice of createReadStream(path))digest.update(slice);
 return digest.digest('hex');
}
export async function inspectStage(p5){
 assert(isAbsolute(p5),'explicit absolute reviewed p5 root required');
 const root=await realpath(p5), stat=await lstat(p5);
 assert(stat.isDirectory()&&!stat.isSymbolicLink()&&comparable(root)===comparable(p5),'invalid staged package root');
 const seen=new Set(), files=new Map(), directories=new Set();
 let count=0;
 async function walk(rel=''){
   const folder=join(root,rel);
   for(const name of await readdir(folder)){
     assert(checked(name),'unsupported package path component');
     const path=rel?`${rel}/${name}`:name;
     assert(++count<=PACKAGE_LIMIT&&path.length<=768&&!seen.has(path.toLowerCase()),'package path count or uniqueness failure');
     seen.add(path.toLowerCase());
     const full=join(root,path);
     const st=await lstat(full,{bigint:true});
     assert(!st.isSymbolicLink()&&comparable(await realpath(full))===comparable(full),'package contains a linked path');
     if(st.isDirectory()){
       directories.add(path);
       await walk(path);
     }else{
       assert(st.isFile()&&st.nlink===1n,'package contains unsupported file metadata');
       files.set(path,await fileHash(full));
     }
   }
 }
 await walk();
 const pins=Object.fromEntries(Object.entries(REQUIRED).map(([rel,key])=>{
   assert(files.has(rel),`required runtime input missing: ${rel}`);
   return [key,files.get(rel)];
 }));
 const rows=[...seen].sort(compare); // Match files case-insensitively but output actual original spellings below.
 const exact=new Map([...directories,...files.keys()].map(rel=>[rel.toLowerCase(),rel]));
 const bytes=Buffer.from(HEADER+rows.map(key=>{
    const path=exact.get(key);
    return directories.has(path)?`D\t${path}\n`:`F\t${files.get(path)}\t${path}\n`;
 }).join(''),'ascii');
 const SHA256=createHash('sha256').update(bytes).digest('hex');
 return {bytes,SHA256,pins,files:files.size,directories:directories.size};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 assert.equal(process.argv.length,3);
 const report=await inspectStage(process.argv[2]);
 // Provide bytes on stdout for caller's explicitly-owned reviewed stage only.
 // Provenance and a separately approved seal are still required before use.
 process.stdout.write(report.bytes);
}
