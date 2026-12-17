/** Offline first-run desktop import. No server/MCP routes, subprocesses, network, or legacy database opens. */
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { workspaceRecordSchema } from "./backup.ts";
import { DATA_FOLDERS, PENDING_LOG } from "./config.ts";
import { parseFrontmatter, parseYaml, toYaml } from "./files.ts";
import { inspectClassroom, ImportFailure, refuse, requireImport as check } from "./desktop-import-db.ts";
import { ManagedLinks } from "./desktop-import-records.ts";
import { STUDY_DRAFT_BYTES, studyDraftPattern } from "./study-draft-format.ts";
export { ImportFailure };
const MiB=1024*1024, maxEntries=20_000, perRecord=2*MiB, perAsset=32*MiB, perDB=256*MiB, totalLimit=512*MiB;
const DB=".classroom/classroom.sqlite", PTR=".fieldbook-resume.json";
const slug=/^[a-z0-9]+(?:-[a-z0-9]+)*$/, folders=new Set<string>([...DATA_FOLDERS.filter(f=>f!==".activity"&&f!=="inbox"),"schedule"]);
const fileHash=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
const order=(a:string,b:string)=>a<b?-1:a>b?1:0;
const sysCode=(e:unknown)=>(e as NodeJS.ErrnoException)?.code;
const same=(a:fs.BigIntStats,b:fs.BigIntStats)=>a.dev===b.dev&&a.ino===b.ino;
const identity=(s:fs.BigIntStats)=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].map(String).join("/");
const stat=(p:string)=>fs.lstatSync(p,{bigint:true});
const isLocalAbs=(s:string)=>typeof s==="string"&&s.length>0&&s.length<=4096&&!/[\x00-\x1f]/.test(s)&&path.isAbsolute(s)&&
  !s.split(/[\\/]/).some(p=>p===".."||p===".")&&!/^[/\\]{2}/.test(s)&&
  (process.platform!=="win32"||/^[a-z]:[\\/]/i.test(s)&&!s.slice(2).includes(":"));
const inside=(a:string,b:string)=>{const r=path.relative(a,b);return !r || (r!==".."&&!r.startsWith(".."+path.sep)&&!path.isAbsolute(r));};
const cross=(a:string,b:string)=>inside(a,b)||inside(b,a);
const text=(b:Buffer)=>new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(b);
const validName=(s:string)=>s.length>0 && Buffer.byteLength(s)<=180 && s!=="."&&s!==".."&&
  !/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/u.test(s)&& !/[. ]$/.test(s)&&s.normalize("NFC")===s&&
  !/^(con|prn|aux|nul|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(s);
function plainChain(s:string) {
  const parents:string[]=[];
  for (let q=s;;q=path.dirname(q)){parents.unshift(q);if(q===path.dirname(q))break;}
  for (const q of parents) check(stat(q).isDirectory(), "UNSAFE_PATH");
  const real=fs.realpathSync.native(s);
  check(path.relative(real,s)==="","UNSAFE_PATH"); // rejects redirected/junction ancestors
}
const layoutId=(s:string)=>s.normalize("NFKC").toLowerCase();
type RefDir={logical:string;access:string;id:fs.BigIntStats;fd?:number};
class Source {
  readonly root:string;
  readonly rootId:fs.BigIntStats;
  entries=0;
  constructor(s:string) {
    check(isLocalAbs(s),"INVALID_PATH");
    this.root=path.resolve(s);
    check(this.root!==path.parse(this.root).root && this.root!==path.resolve(os.homedir()),"WRONG_FOLDER");
    plainChain(this.root); this.rootId=stat(this.root);
    if (process.platform==="linux") {
      // Source types with local file+inode semantics; fail closed on network, FUSE and pseudo-filesystems.
      const t=Number(fs.statfsSync(this.root).type)>>>0;
      check([0xef53,0x58465342,0x9123683e,0x794c7630,0x01021994,0x9660,0x15013346,0x4d44,0x5346544e,0x2011bab0].includes(t),"UNSUPPORTED_FILESYSTEM");
    }
  }
  /** On Linux each component opens relative to a *pinned* directory handle. On
   * Windows the native host additionally refuses reparse/device/network paths;
   * compare realpath/lstat chain and open-handle identities on both sides of reads. */
  dir<T>(parts:string[],f:(d:RefDir)=>T):T {
    const visit=(i:number,logical:string,access:string):T=>{
      const before=stat(access); check(before.isDirectory()&&before.dev===this.rootId.dev,"UNSAFE_PATH");
      if(!i) check(same(before,this.rootId),"SOURCE_CHANGED");
      let fd:number|undefined;
      try {
        if(process.platform==="linux"){
          fd=fs.openSync(access,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
          check(same(fs.fstatSync(fd,{bigint:true}),before),"SOURCE_CHANGED");
          access="/proc/self/fd/"+fd;
        } else plainChain(logical);
        let value:T;
        if(i<parts.length){
          const key=parts[i]!;check(validName(key),"UNSAFE_PATH");
          value=visit(i+1,path.join(logical,key),path.join(access,key));
        } else value=f({logical,access,id:before,fd});
        check(same(stat(logical),before),"SOURCE_CHANGED");
        if(process.platform!=="linux")plainChain(logical);
        return value;
      } finally {if(fd!==undefined)fs.closeSync(fd);}
    };
    return visit(0,this.root,this.root);
  }
  list(parts:string[]):string[]{
    return this.dir(parts,d=>{
      const arr:string[]=[], seen=new Set<string>(), fd=fs.opendirSync(d.access);
      try {for(let e=fd.readSync();e;e=fd.readSync()){
        check(++this.entries<=maxEntries,"LIMIT_EXCEEDED");
        const k=layoutId(e.name);check(!seen.has(k),"PATH_COLLISION");seen.add(k);arr.push(e.name);
      }} finally {fd.closeSync();}
      check(identity(stat(d.logical))===identity(d.id),"SOURCE_CHANGED");
      return arr.sort(order);
    });
  }
  read(rel:string,limit:number,collect:boolean,sink?:(b:Buffer)=>void){
    const parts=rel.split("/"),key=parts.pop()!;check(validName(key),"UNSAFE_PATH");
    return this.dir(parts,d=>{
      const filename=path.join(d.access,key), pre=stat(filename);
      check(pre.isFile()&&pre.nlink===1n&&pre.dev===this.rootId.dev,"UNSAFE_PATH");
      check(pre.size<=BigInt(limit),"LIMIT_EXCEEDED");
      const fd=fs.openSync(filename,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
      try{
        const opened=fs.fstatSync(fd,{bigint:true});check(identity(opened)===identity(pre)&&opened.nlink===1n,"SOURCE_CHANGED");
        const len=Number(opened.size),b=Buffer.allocUnsafe(Math.min(128*1024,len||1)),h=createHash("sha256"),chunks:Buffer[]=[];
        let n=0;
        while(n<len) {
          const got=fs.readSync(fd,b,0,Math.min(b.length,len-n),null);check(got>0,"SOURCE_CHANGED");
          const part=b.subarray(0,got);h.update(part);if(collect)chunks.push(Buffer.from(part));sink?.(part);n+=got;
        }
        check(fs.readSync(fd,b,0,1,null)===0 && identity(fs.fstatSync(fd,{bigint:true}))===identity(opened) &&
          identity(stat(path.join(d.logical,key)))===identity(opened),"SOURCE_CHANGED");
        return {sha:h.digest("hex"),bytes:n,id:identity(opened),buffer:collect?Buffer.concat(chunks,n):undefined};
      } finally {fs.closeSync(fd);}
    });
  }
}
type Counts={files:number;bytes:number;records:number;assets:number;courses:number;revisions:number;attempts:number;excluded:number;activeVisuals:number;clearedCalendarLinks:number};
export type ImportPreview={digest:string;eligible:boolean;reason:string|null;classroom:boolean;counts:Counts};
type SourceKind="original"|"offline-backup";
export type ImportRequest={op:"preview";sourcePath:string}|{op:"stage";sourcePath:string;stagePath:string;expectedDigest:string;offlineConfirmed:true;sourceKind:SourceKind};
const baseline=()=>({files:0,bytes:0,records:0,assets:0,courses:0,revisions:0,attempts:0,excluded:0,activeVisuals:0,clearedCalendarLinks:0});
function writeAll(fd:number,b:Buffer){let n=0;while(n<b.length){const k=fs.writeSync(fd,b,n,b.length-n);check(k>0,"WRITE_FAILED");n+=k;}}
export function localAsset(ref:string) {
  const p=ref.split("/");
  // Only exact structured references, not arbitrary contents of an inbox/profile. Portable, non-hidden leaf.
  check(ref.length<=240 && p.length===2 && ["inbox","attachments"].includes(p[0]!) &&
    validName(p[1]!) && !p[1]!.startsWith(".") && /\.(?:txt|md|csv|pdf|png|jpe?g|webp)$/i.test(p[1]!), "UNSUPPORTED_ASSET");
  return ref;
}
function knownKeys(raw:unknown,parsed:unknown,depth=0):boolean{
  if(!raw || typeof raw!=="object")return true;
  if(!parsed||typeof parsed!=="object"||depth>48)return false;
  return Object.keys(raw).every(k=>Object.hasOwn(parsed,k)&&knownKeys((raw as Record<string,unknown>)[k],(parsed as Record<string,unknown>)[k],depth+1));
}
// The Drive codec only scans an already selected application workspace; a new
// install may have neither a taxonomy nor any Classroom state. The offline
// importer's proof-of-workspace requirement remains unchanged for user paths.
export function checkedWorkspaceRoot(root:string):string { return new Source(root).root; }
type PortableTarget = { write?: (key:string, bytes:Buffer)=>void };
export function capture(root:string,spoolFile?:string,stage?:string,portable?:PortableTarget){
  const s=new Source(root), counts=baseline(), included=new Map<string,{sha:string;id:string}>(), excluded:string[]=[];
  const expectedFiles=new Map<string,string>(), links=new ManagedLinks();
  const records=new Set<string>(), wantedRecords=new Set<string>(), assets=new Set<string>();
  let classroom=false, resume:{course:string;lesson:string}|null=null;
  const drop=(r:string)=>{excluded.push(r);counts.excluded++;};
  const copy=(rel:string,limit:number,collect:boolean,destination?:string, inspect?:(b:Buffer)=>void)=>{
    let fd:number|undefined;
    try{
      if(destination){fs.mkdirSync(path.dirname(destination),{recursive:true,mode:0o700});fd=fs.openSync(destination,"wx",0o600);}
      const v=s.read(rel,Math.min(limit,totalLimit-counts.bytes),collect,b=>{if(fd!==undefined)writeAll(fd,b);inspect?.(b);});
      check(!included.has(rel),"PATH_COLLISION");included.set(rel,{sha:v.sha,id:v.id});counts.files++;counts.bytes+=v.bytes;
      if(stage && destination && rel!==DB)expectedFiles.set(rel,v.sha);
      if(fd!==undefined){fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;}
      return v;
    } finally {if(fd!==undefined)fs.closeSync(fd);}
  };
  const put=(rel:string,b:Buffer)=>{
    portable?.write?.(rel,b);
    if(stage){expectedFiles.set(rel,fileHash(b));const p=path.join(stage,rel);fs.mkdirSync(path.dirname(p),{recursive:true,mode:0o700});fs.writeFileSync(p,b,{flag:"wx",mode:0o600,flush:true});}
  };
  const tops=s.list([]);
  // The output deliberately excludes the undo log. Never copy an unfinished change without it.
  const checkOffline=()=>{
    if(tops.includes(".activity"))check(!s.list([".activity"]).some(n=>layoutId(".activity/"+n)===PENDING_LOG),"SOURCE_BUSY");
  };
  checkOffline();
  if(!portable&&!tops.includes(".classroom")){
    // Refuse arbitrary directories with a notes subfolder, download folders, etc.
    check(tops.includes("skills")&&s.list(["skills"]).includes("taxonomy.yaml"),"WRONG_FOLDER");
  }
  const caseCheck=(actual:string,allowed:Iterable<string>)=>{const low=layoutId(actual);for(const p of allowed)check(p===actual||layoutId(p)!==low,"PATH_COLLISION");};
  const addReferences=(body:string)=>{
    // Structured raw: is authoritative. Also support literal local asset targets in Markdown
    // (including <targets with spaces> or percent-encoded Thai; no traversal, home or file URLs).
    const re=/(?:\]\(\s*<?|^\s*\[[^\]\n]+\]:\s*<?)((?:\.\.\/)?(?:inbox|attachments)\/[^)>\n]+?)(?:>\s*\)|\)|>\s*$|$)/gmi;
    for (const m of body.matchAll(re)) {
      let ref=m[1]!.trim().replace(/\s+["'][^"']*["']\s*$/,"").replace(/^\.\.\//,"");try{ref=decodeURIComponent(ref);}catch{refuse("UNSUPPORTED_ASSET");}
      assets.add(localAsset(ref));
    }
  };
  const parseRecord=(rel:string)=>{
    const v=copy(rel,studyDraftPattern.test(rel)?STUDY_DRAFT_BYTES:perRecord,true);let contents=v.buffer!;
    try{
      const source=text(contents), markdown=rel.endsWith(".md")?parseFrontmatter(source):null;
      const raw=markdown?markdown.data:studyDraftPattern.test(rel)?JSON.parse(source):parseYaml(source);
      const parsed=workspaceRecordSchema(rel)!.parse(raw) as Record<string,unknown>;
      check(knownKeys(raw,parsed),"UNSUPPORTED_RECORD");links.add(rel,parsed);
      if(markdown)addReferences(markdown.body);
      if(rel.startsWith("assessments/")&&parsed.raw!=null){
        const ref=String(parsed.raw);
        // A completed web quiz writes this exact managed reference. The quiz,
        // if retained, is exported separately; never follow it as a path.
        if(parsed.source!=="web-quiz"||ref!=="quizzes/"+parsed.id+".yaml")assets.add(localAsset(ref));
      }
      if(rel.startsWith("schedule/")&&Array.isArray(parsed)&&(portable||parsed.some(e=>e.google_id!=null))){
        counts.clearedCalendarLinks=parsed.filter(e=>e.google_id!=null).length;
        contents=Buffer.from(toYaml(parsed.map(e=>({...e,google_id:null}))));
      }
      if(rel.includes("/visuals/")){
        const data=parsed.data as {blocks?:Array<{kind:string;ref?:string;md?:string}>}|undefined;
        if(parsed.type==="html"||parsed.type==="lesson"&&data?.blocks?.some(b=>b.kind==="html")) counts.activeVisuals++;
        for(const block of data?.blocks??[]){
          if(block.kind==="visual"&&block.ref)wantedRecords.add(path.posix.join(path.posix.dirname(rel),block.ref+".yaml"));
          if(block.kind==="text"&&block.md)addReferences(block.md);
        }
      }
      // Project/learning side records must not become an orphan invisible to the UI.
      const [family,id]=rel.split("/");
      if(family==="projects"||family==="learning")wantedRecords.add(family+"/"+id+"/"+(family==="projects"?"project.md":"learning.md"));
      records.add(rel);counts.records++;put(rel,contents);
    }catch(e){if(e instanceof ImportFailure)throw e;refuse("INVALID_RECORD");}
  };
  const walk=(parts:string[])=>{
    for(const name of s.list(parts)){
      const r=[...parts,name].join("/"), key=parts[0]!;
      // Names resembling a managed path may not be silently skipped on another OS.
      if(workspaceRecordSchema(r)){parseRecord(r);continue;}
      if(workspaceRecordSchema(layoutId(r)))refuse("PATH_COLLISION");
      if((key==="projects"||key==="learning")&&parts.length===1&&slug.test(name)){
        walk([...parts,name]);continue;
      }
      if(key==="learning"&&parts.length===2&&name==="visuals"){walk([...parts,name]);continue;}
      drop(r);
    }
  };
  for(const top of tops){
    caseCheck(top,[...folders,".classroom",".activity",PTR,"inbox","attachments"]);
    if(folders.has(top)){walk([top]);continue;}
    if(top===".classroom"){
      const names=s.list([top]);
      // Treat every helper (even empty/isolated) as a STOP. Do not checkpoint, acquire a
      // lock on the source, or tell the user to delete it.
      check(!names.some(n=>/^classroom\.sqlite-(wal|shm|journal|mj.*)$/i.test(n)),"SOURCE_BUSY");
      check(names.includes("classroom.sqlite"),"MISSING_CLASSROOM");
      for(const n of names){caseCheck(n,["classroom.sqlite"]);if(n!=="classroom.sqlite")refuse("UNSUPPORTED_CLASSROOM_CONTENT");}
      copy(DB,perDB,false,spoolFile);classroom=true;
    }else if(top===PTR){
      const v=copy(PTR,1024,true);
      try {const obj=JSON.parse(text(v.buffer!));check(obj&&Object.keys(obj).sort().join(",")==="course,lesson"&&
        typeof obj.course==="string"&&slug.test(obj.course)&&typeof obj.lesson==="string"&&slug.test(obj.lesson),"INVALID_RESUME");
        resume={course:obj.course,lesson:obj.lesson};
        // Never carry arbitrary extra syntax (including duplicate JSON keys) to Drive.
        put(PTR,portable?Buffer.from(JSON.stringify(resume)):v.buffer!);}
      catch{refuse("INVALID_RESUME");}
    }else if(top!=="inbox"&&top!=="attachments")drop(top);
  }
  links.verify();
  for(const want of wantedRecords)check(records.has(want),"MISSING_REFERENCE");
  for(const group of ["inbox","attachments"]){
    const targets=[...assets].filter(r=>r.startsWith(group+"/"));
    if(!tops.includes(group)){check(!targets.length,"MISSING_REFERENCE");continue;}
    const names=s.list([group]);for(const want of targets)check(names.includes(want.slice(group.length+1)),"MISSING_REFERENCE");
    for(const name of names){const r=group+"/"+name;if(assets.has(r)){
      let header:Buffer|undefined;const ext=path.extname(r).toLowerCase();
      const utf8=[".md",".csv",".txt"].includes(ext)?new TextDecoder("utf-8",{fatal:true}):null;
      try {const value=copy(r,perAsset,!!portable?.write,stage?path.join(stage,r):undefined,b=>{header??=Buffer.from(b.subarray(0,16));
        if(utf8){utf8.decode(b,{stream:true});check(!b.includes(0),"UNSUPPORTED_ASSET");}});utf8?.decode();
        if(value.buffer)portable?.write?.(r,value.buffer);}
      catch(e){if(e instanceof TypeError)refuse("UNSUPPORTED_ASSET");throw e;}
      const magic=header??Buffer.alloc(0);
      if(!utf8)check(ext===".pdf"?magic.subarray(0,5).toString()==="%PDF-":ext===".png"?magic.subarray(0,8).toString("hex")==="89504e470d0a1a0a":
        ext===".webp"?magic.subarray(0,4).toString()==="RIFF"&&magic.subarray(8,12).toString()==="WEBP":magic.subarray(0,3).toString("hex")==="ffd8ff","UNSUPPORTED_ASSET");
      counts.assets++;
    }else drop(r);}
  }
  check(classroom||resume===null,"MISSING_CLASSROOM");
  checkOffline();
  const digest=fileHash(JSON.stringify(["tesseract-desktop-import-v1",String(s.rootId.dev),String(s.rootId.ino),
    [...included].sort(([a],[b])=>order(a,b)),excluded.sort(order)]));
  return {digest,counts,classroom,resume,expectedFiles};
}
// Validate the exact OUTPUT projection as well. Includes cleared Google IDs, native
// stage's permitted empty directories, and regenerated Classroom (not raw input bytes).
function verifyOutput(stage:string,expected:Map<string,string>){
  const priv=new Source(stage),dirs=new Set<string>(DATA_FOLDERS),seen=new Set<string>();
  for(const r of expected.keys())for(let d=path.posix.dirname(r);d!==".";d=path.posix.dirname(d))dirs.add(d);
  const walk=(parts:string[])=>{for(const name of priv.list(parts)){
    const r=[...parts,name].join("/");
    if(dirs.has(r)){walk([...parts,name]);continue;}
    check(expected.has(r),"OUTPUT_MISMATCH");
    const v=priv.read(r,totalLimit,false);check(v.sha===expected.get(r),"OUTPUT_MISMATCH");seen.add(r);
  }};
  walk([]);check(seen.size===expected.size,"OUTPUT_MISMATCH");
}
export function desktopImport(req:ImportRequest):
  {ok:true;preview:ImportPreview;staged?:true;consistency?:"user-attested-offline";sourceKind?:SourceKind} {
  check(req&&typeof req==="object"&&(req.op==="preview"||req.op==="stage")&&typeof req.sourcePath==="string","BAD_REQUEST");
  const source=new Source(req.sourcePath).root, base=fs.realpathSync.native(os.tmpdir());
  check(!inside(source,base),"OVERLAP");
  let stage:string|undefined,stageId:fs.BigIntStats|undefined,finished=false,scratch:string|undefined;
  try{
    if(req.op==="stage"){
      check(req.offlineConfirmed===true&&["original","offline-backup"].includes(req.sourceKind),"OFFLINE_CONFIRMATION_REQUIRED");
      check(typeof req.expectedDigest==="string"&&/^[0-9a-f]{64}$/.test(req.expectedDigest)&&isLocalAbs(req.stagePath),"BAD_REQUEST");
      stage=path.resolve(req.stagePath);plainChain(path.dirname(stage));check(!cross(source,stage),"OVERLAP");
      try{fs.mkdirSync(stage,{mode:0o700});stageId=stat(stage);}catch(e){if(sysCode(e)==="EEXIST")refuse("DESTINATION_EXISTS");throw e;}
    }
    scratch=fs.mkdtempSync(path.join(base,"tesseract-import-"));const spool=path.join(scratch,"closed-input");
    const first=capture(source,spool,stage);
    if(req.op==="stage")check(first.digest===req.expectedDigest,"SOURCE_CHANGED");
    if(first.classroom){
      const to=stage?path.join(stage,DB):undefined;if(to)fs.mkdirSync(path.dirname(to),{recursive:true,mode:0o700});
      Object.assign(first.counts,inspectClassroom(spool,first.resume,to));
      if(stage) first.expectedFiles.set(DB,new Source(stage).read(DB,totalLimit,false).sha);
    }
    const second=capture(source);
    check(first.digest===second.digest,"SOURCE_CHANGED");
    const reason=first.counts.activeVisuals?"ACTIVE_VISUALS_UNSUPPORTED":null;
    const preview={digest:first.digest,eligible:reason===null,reason,classroom:first.classroom,counts:first.counts};
    if(req.op==="stage"){
      if(reason)throw new ImportFailure(reason,first.counts.activeVisuals);
      // Empty app directories are active defaults; no raw activity, inbox/profile tree, or credentials are copied.
      for(const name of DATA_FOLDERS)fs.mkdirSync(path.join(stage!,name),{recursive:true,mode:0o700});
      verifyOutput(stage!,first.expectedFiles);
      finished=true;return {ok:true,preview,staged:true,consistency:"user-attested-offline",sourceKind:req.sourceKind};
    }
    return {ok:true,preview};
  }catch(e){if(e instanceof ImportFailure)throw e;
    if(sysCode(e)==="ENOENT")refuse("SOURCE_MISSING_OR_CHANGED");
    if(sysCode(e)==="EACCES"||sysCode(e)==="EPERM")refuse("ACCESS_DENIED");
    if(sysCode(e)==="ENOSPC"||sysCode(e)==="EDQUOT")refuse("NOT_ENOUGH_SPACE");
    throw new ImportFailure("IMPORT_FAILED");
  }finally{
    try {if(scratch)fs.rmSync(scratch,{recursive:true,force:true});}
    finally{if(!finished&&stage&&stageId&&fs.existsSync(stage)&&same(stat(stage),stageId))fs.rmSync(stage,{recursive:true,force:true});}
  }
}
