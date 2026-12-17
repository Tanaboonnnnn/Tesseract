/** Immutable, content-addressed Google Drive transport. Never edits a live file or a
 * shared CURRENT pointer. A concurrent publish leaves two independently recoverable heads. */
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import type { DriveSnapshot, DriveSummary } from "@tesseract/core";
import type { DriveProvider } from "./drive-provider.ts";

const MiB = 1024 * 1024, CHUNK = 8 * MiB, MAX_MANIFEST = 32 * MiB;
const MAX_PARTS = 20_000, MAX_TOTAL = 512 * MiB;
const NAME = /^tesseract-v1-(root|[a-f0-9]{64})-([a-f0-9]{64})\.json$/;
const BLOB = /^tesseract-blob-([a-f0-9]{64})$/;
const HASH = /^[a-f0-9]{64}$/;
export const sha256 = (b: Buffer|string) => createHash("sha256").update(b).digest("hex");

type Transport = Pick<DriveProvider,"get"|"put">;
type Listed = Awaited<ReturnType<DriveProvider["list"]>>[number];
type Part = { key:string; size:number; chunks:string[] };
type Index = {
  heads:string[];
  manifests:Map<string, {file:Listed;parent:string|null}>;
  blobs:Map<string,Listed>;
};
type Description = { parts:Part[]; blocks:Map<string,Buffer>; summary:DriveSummary; digest:string };
export type Revision = { id:string; parent:string|null; createdAt:string; digest:string; parts:Part[]; summary:DriveSummary };
export class InvalidDriveData extends Error {}
function valid(check:unknown):asserts check {
  if (!check) throw new InvalidDriveData("Drive snapshot integrity check failed.");
}
function summaryOf(v:DriveSummary) {
  valid(v && typeof v==="object" && Object.keys(v).length===5);
  const {records,notes,courses,attempts,attachments}=v;
  for (const n of [records,notes,courses,attempts,attachments]) valid(Number.isSafeInteger(n) && n>=0 && n<=250_000);
  return {records,notes,courses,attempts,attachments};
}
function checkedParts(parts:Part[]) {
  valid(Array.isArray(parts) && parts.length>0 && parts.length<=MAX_PARTS);
  let previous="", total=0;
  return parts.map(raw=>{
    valid(raw && typeof raw==="object" && Object.keys(raw).length===3);
    const {key,size,chunks}=raw;
    valid(typeof key==="string" && key>previous && Buffer.byteLength(key)<=1024 && !key.includes("\0"));
    valid(Number.isSafeInteger(size) && size>=0 && size<=256*MiB && (total+=size)<=MAX_TOTAL);
    valid(Array.isArray(chunks) && chunks.length===Math.ceil(size/CHUNK));
    for(const hash of chunks) valid(typeof hash==="string" && HASH.test(hash));
    previous=key;
    return {key,size,chunks};
  });
}
/** A digest deliberately omits time and Drive IDs. Opening an unchanged workspace
 * only needs authenticated list metadata; the snapshot itself need not be re-read. */
export function describeSnapshot(snapshot:DriveSnapshot):Description {
  const blocks=new Map<string,Buffer>();
  const parts=checkedParts(snapshot.parts.map(({key,bytes})=>{
    const chunks:string[]=[];
    for(let offset=0;offset<bytes.length;offset+=CHUNK) {
      const block=bytes.subarray(offset,offset+CHUNK);
      const hash=sha256(block); blocks.set(hash,block);chunks.push(hash);
    }
    return {key,size:bytes.length,chunks};
  }));
  return {parts,blocks,summary:summaryOf(snapshot.summary),digest:sha256(JSON.stringify(parts))};
}
export function indexDrive(files:Listed[]):Index {
  const manifests:Index["manifests"]=new Map(), blobs:Index["blobs"]=new Map();
  for(const file of files){
    const rev=NAME.exec(file.name), chunk=BLOB.exec(file.name);
    // A foreign format may represent an upgrade. Never mistake it for an empty folder.
    valid((rev||chunk) && Number.isSafeInteger(file.size) && file.size>0);
    if(rev) {
      const parent=rev[1]==="root"?null:rev[1]!, id=rev[2]!;
      valid(file.size<=MAX_MANIFEST && file.sha256Checksum===id);
      const previous=manifests.get(id);
      valid(!previous || (previous.parent===parent && previous.file.size===file.size));
      manifests.set(id,{file,parent});
    } else {
      const hash=chunk![1]!;
      valid(file.size<=CHUNK && file.sha256Checksum===hash && (!blobs.has(hash)||blobs.get(hash)!.size===file.size));
      blobs.set(hash,file);
    }
  }
  const heads=new Set(manifests.keys()), seen=new Set<string>();
  for(const [id,entry] of manifests) {
    if (entry.parent) heads.delete(entry.parent);
    const path=new Set<string>();let next:string|null=id;
    while(next && !seen.has(next)) {
      valid(!path.has(next) && manifests.has(next));
      path.add(next);next=manifests.get(next)!.parent;
    }
    for(const visited of path) seen.add(visited);
  }
  valid(heads.size<=16);
  return {manifests,blobs,heads:[...heads].sort()};
}
export function assertAvailable(index:Index,parts:Part[],acknowledged?:ReadonlySet<string>) {
  let available=true;
  for(const part of parts) {
    part.chunks.forEach((id,i)=>{
      const file=index.blobs.get(id);
      if(!file && acknowledged?.has(id)) available=false;
      else valid(file?.size===Math.min(CHUNK,part.size-i*CHUNK));
    });
  }
  return available;
}
async function readFile(client:Transport,file:Listed) {
  const bytes=await client.get(file.id,file.size);
  valid(bytes.byteLength===file.size && sha256(bytes)===file.sha256Checksum);
  return bytes;
}
export async function readRevisionManifest(client:Transport,index:Index,id:string):Promise<Revision> {
  const entry=index.manifests.get(id); valid(entry);
  const bytes=await readFile(client,entry.file); valid(isUtf8(bytes));
  let raw;
  try { raw=JSON.parse(bytes.toString("utf8")); } catch { throw new InvalidDriveData(); }
  valid(raw && Object.keys(raw).length===5 && raw.format==="tesseract-drive-v1" && raw.parent===entry.parent);
  const {createdAt}=raw;
  valid(typeof createdAt==="string" && Number.isFinite(Date.parse(createdAt)) && new Date(createdAt).toISOString()===createdAt);
  const summary=summaryOf(raw.summary),parts=checkedParts(raw.parts);
  return {id,parent:entry.parent,createdAt,summary,parts,digest:sha256(JSON.stringify(parts))};
}
export async function inspectRevision(client:Transport,index:Index,id:string):Promise<Revision> {
  const revision=await readRevisionManifest(client,index,id);
  assertAvailable(index,revision.parts);
  return revision;
}
export async function readSnapshot(client:Transport,index:Index,revision:Revision,local?:Description):Promise<DriveSnapshot> {
  assertAvailable(index,revision.parts);
  const parts:DriveSnapshot["parts"]=[];
  for(const part of revision.parts) {
    const chunks:Buffer[]=[];
    for(const hash of part.chunks) chunks.push(local?.blocks.get(hash) ?? await readFile(client,index.blobs.get(hash)!));
    parts.push({key:part.key,bytes:chunks.length===1 ? chunks[0]! : Buffer.concat(chunks,part.size)});
  }
  return {parts,summary:revision.summary};
}
export async function writeSnapshot(client:Transport,folder:string,index:Index,parent:string|null,local:Description,
    beforePublish?:()=>Promise<void>,beforeCommit?:(revision:Revision)=>void):Promise<Revision> {
  valid(parent===null ? index.heads.length===0 : index.heads.length===1 && index.heads[0]===parent);
  const createdAt=new Date().toISOString(), {parts,summary,digest}=local;
  const bytes=Buffer.from(JSON.stringify({format:"tesseract-drive-v1",parent,createdAt,summary,parts}));
  valid(bytes.length<=MAX_MANIFEST);
  for(const [hash,chunk] of local.blocks) {
    const existing=index.blobs.get(hash);
    if(existing) valid(existing.size===chunk.length);
    else await client.put(folder,"tesseract-blob-"+hash,chunk);
  }
  // Re-check the listing and local state after potentially slow uploads. Stray complete
  // blocks from interrupted uploads are safely reusable, never partial revisions.
  await beforePublish?.();
  const id=sha256(bytes),revision={id,parent,createdAt,digest,summary,parts};
  await client.put(folder,"tesseract-v1-"+(parent??"root")+"-"+id+".json",bytes,beforeCommit?()=>beforeCommit(revision):undefined);
  return revision;
}
