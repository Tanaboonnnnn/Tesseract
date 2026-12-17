/** Apply a validated single-head fast-forward. No rename of a live workspace or
 * database: the native launcher and independent stdio clients share these paths. */
import { randomUUID, createHash } from "node:crypto";
import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { isManagedRecord } from "./backup.ts";
import { CLASSROOM_SQL_SCHEMA } from "./classroom.ts";
import { normSchema, projection } from "./desktop-import-db.ts";
import { captureDriveSnapshotSync, driveTableBytes, stageDriveSnapshot, type DriveSnapshot } from "./drive-snapshot.ts";
import { checkedDriveWorkspaceRoot } from "./drive-workspace-path.ts";
import { parseYaml, readText, writeAtomic } from "./files.ts";
import { EventListSchema } from "./schemas.ts";
import { studyDraftPattern } from "./study-draft-format.ts";
import type { ActivityEntry, FileChange } from "./store.ts";
import { WorkspaceWriter } from "./workspace-write.ts";

export class DriveChangeConflict extends Error {}
const guard: (ok:unknown)=>asserts ok = (ok) => {
  if (!ok) throw new DriveChangeConflict("This device and Drive cannot be safely fast-forwarded.");
};
const pointer=".fieldbook-resume.json";
const tableKey=(table:string)=>".classroom/"+table+".jsonl";
const parts=(value:DriveSnapshot)=>new Map(value.parts.map(x=>[x.key,x.bytes]));
function unchanged(current:DriveSnapshot, expected:Map<string,Buffer>) {
  return current.parts.length===expected.size && current.parts.every(p=>expected.get(p.key)?.equals(p.bytes));
}
export function freshForDrive(local:DriveSnapshot) {
  // Also recognize the setup script's exact bundled seed, never a customized taxonomy.
  return local.parts.every(({key,bytes})=>key===".tesseract-drive-v1" ||
    (key==="skills/taxonomy.yaml" && createHash("sha256").update(bytes.toString().replaceAll("\r\n","\n")).digest("hex")===
      "139340191141f5c8a670ba0ade3aeee3afe13e40eaf39985b2d4f93c5046dfa1"));
}

type PartMap = Map<string,Buffer>;
function assetPrefix(path:string,bytes:Buffer) {
  return "drive-asset-"+createHash("sha256").update(path).update(bytes).digest("hex")+"-";
}
function publishAsset(root:string,path:string,bytes:Buffer) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  guard(lstatSync(dirname(path)).isDirectory());
  // A failed write or process kill can leave private scratch bytes only. The
  // public name appears atomically, without rename-overwriting a concurrent file.
  const temp=join(root,".activity",assetPrefix(path,bytes)+randomUUID()+".tmp");
  try {
    writeFileSync(temp,bytes,{flag:"wx",mode:0o600,flush:true});
    linkSync(temp,path);
  } finally {rmSync(temp,{force:true});}
}
function checkAsset(root:string,path:string,bytes:Buffer) {
  const found=lstatSync(path,{throwIfNoEntry:false,bigint:true});
  if(!found) return false;
  guard(found.isFile() && found.size===BigInt(bytes.length) && readFileSync(path).equals(bytes));
  if(found.nlink===2n && found.ino!==0n) {
    // Killed between the exclusive link and dropping the private temporary name.
    // Only unlink a matching app scratch name for the exact same physical file.
    const scratch=join(root,".activity"),prefix=assetPrefix(path,bytes);
    for(const name of readdirSync(scratch)) {
      if(!name.startsWith(prefix)||!/^[a-f0-9-]{36}\.tmp$/.test(name.slice(prefix.length))) continue;
      const temp=join(scratch,name), candidate=lstatSync(temp,{bigint:true});
      if(candidate.isFile() && candidate.dev===found.dev && candidate.ino===found.ino) {
        rmSync(temp);
        break;
      }
    }
  }
  guard(lstatSync(path).nlink===1);
  return true;
}
function filesToApply(root:string, before:PartMap, after:PartMap, calendarLinked:boolean) {
  const changes:FileChange[]=[], additions:{path:string;bytes:Buffer}[]=[];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a=before.get(key), b=after.get(key);
    if (a?.equals(b??Buffer.alloc(0)) && b) continue;
    if (isManagedRecord(key)) {
      // Draft clearing always leaves a tombstone. A remote revision that drops
      // the record entirely (e.g. an older client) cannot silently undo it.
      if(studyDraftPattern.test(key)&&a&&!b)guard(false);
      if (calendarLinked && /^(?:schedule|projects|learning)\//.test(key)) guard(false);
      const actual=readText(join(root,key),true);
      if(key==="schedule/events.yaml" && actual) {
        guard(!EventListSchema.parse(parseYaml(actual)).some(e=>e.google_id));
      }
      guard(actual===(a?.toString()??null));
      changes.push({path:key,before:actual,after:b?.toString()??null});
    } else if (b && /^(?:attachments|inbox)\//.test(key)) {
      const path=join(root,key);
      const dir=lstatSync(dirname(path),{throwIfNoEntry:false});
      guard(!dir || dir.isDirectory());
      // No overwrite of untracked/private files, not even if a note now references one.
      if (!checkAsset(root,path,b)) additions.push({path,bytes:b});
    }
  }
  for (const [table] of projection) {
    const previous=before.get(tableKey(table));
    if (!previous) continue;
    const next=after.get(tableKey(table));
    guard(next && (table==="published" || next.subarray(0,previous.length).equals(previous)));
  }
  return {changes,additions};
}

function beginClassroom(root:string, before:PartMap, after:PartMap) {
  if (!after.has(tableKey("revisions"))) return;
  const path=join(root,".classroom","classroom.sqlite");
  const dir=lstatSync(dirname(path),{throwIfNoEntry:false});
  if(!dir) {
    guard(!before.has(tableKey("revisions")));
    // Publish a fully initialized, closed database and directory together. A
    // crash before inserting the first row is equivalent to an empty workspace.
    const tmp=mkdtempSync(join(root,".activity","drive-empty-"));
    try {
      const file=join(tmp,"classroom.sqlite");
      closeSync(openSync(file,"wx",0o600));
      const blank=new DatabaseSync(file,{allowExtension:false});
      try {blank.exec(CLASSROOM_SQL_SCHEMA);} finally {blank.close();}
      guard(!lstatSync(dirname(path),{throwIfNoEntry:false}));
      renameSync(tmp,dirname(path));
    } finally {rmSync(tmp,{recursive:true,force:true});}
  } else guard(dir.isDirectory());
  const stat=lstatSync(path);
  guard(stat.isFile() && stat.nlink===1);
  const db=new DatabaseSync(path,{allowExtension:false});
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=750; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;");
    // Re-check every row on the SAME connection after acquiring the SQL lock.
    // Raw fs.open/close of a locked database can drop POSIX locks.
    for (const [table,fields] of projection) {
      const expected=before.get(tableKey(table)) ?? Buffer.from(JSON.stringify([table,fields])+"\n");
      guard(driveTableBytes(db,table).equals(expected));
    }
    return db;
  } catch(e) { db.close(); throw e; }
}

/** Only a durable pending Drive apply can trigger this. Never copy, erase, or
 * replay journal bytes ourselves. SQLite rolls hot transactions back on open;
 * a cold pre-flush journal is closed by committing the identical schema version. */
export function resumeDriveApply(dataDir:string) {
  const root=checkedDriveWorkspaceRoot(dataDir);
  const dir=join(root,".classroom"),file=join(dir,"classroom.sqlite");
  const status=lstatSync(dir,{throwIfNoEntry:false});
  if(!status) return;
  guard(status.isDirectory());
  if(!lstatSync(file+"-journal",{throwIfNoEntry:false})) return;
  new WorkspaceWriter(root).run(()=>{
    guard(lstatSync(dir).isDirectory() && readdirSync(dir).every(k=>k==="classroom.sqlite"||k==="classroom.sqlite-journal"));
    for(const path of [file,file+"-journal"]) {
      const found=lstatSync(path);
      guard(found.isFile() && found.nlink===1);
    }
    const db=new DatabaseSync(file,{allowExtension:false});
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=750; BEGIN IMMEDIATE");
      // Changing nothing in the user tables, even after a crash between page
      // allocation and the first journal flush. Unknown schemas stay untouched.
      const reference=new DatabaseSync(":memory:");
      try {
        reference.exec(CLASSROOM_SQL_SCHEMA);
        guard(normSchema(reference)===normSchema(db) &&
          db.prepare("PRAGMA user_version").get()?.user_version===0 &&
          db.prepare("PRAGMA application_id").get()?.application_id===0 &&
          db.prepare("PRAGMA journal_mode").get()?.journal_mode==="delete" &&
          db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check==="ok");
      } finally {reference.close();}
      db.exec("PRAGMA user_version=0; COMMIT");
    } finally {db.close();}
  });
}

function appendClassroom(db:DatabaseSync,before:PartMap,after:PartMap) {
  for(const [table,fields] of projection) {
    const key=tableKey(table), bytes=after.get(key)!;
    const replace=table==="published";
    if (replace) db.exec("DELETE FROM published");
    const insert=db.prepare("INSERT INTO "+table+"("+fields+") VALUES ("+fields.split(",").map(()=>"?").join(",")+")");
    const start=(!replace && before.get(key)?.length) || (bytes.indexOf(10)+1);
    for(let pos=start;pos<bytes.length;) {
      const end=bytes.indexOf(10,pos); guard(end>pos);
      // The exact bytes were validated and re-exported by stageDriveSnapshot.
      insert.run(...JSON.parse(bytes.toString("utf8",pos,end)));
      pos=end+1;
    }
    guard(driveTableBytes(db,table).equals(bytes));
  }
  guard(!db.prepare("PRAGMA foreign_key_check").get());
}

function entry(changes: FileChange[], rollback=false): ActivityEntry {
  return {id:randomUUID().slice(0,8),ts:new Date().toISOString(),agent:"drive-sync",action:"update",
    summary:rollback?"Roll back interrupted Drive update":"Apply verified Google Drive records",
    entity:"drive",files:changes};
}

/** A checkpoint is persisted outside the data directory before any live change.
 * A process crash can therefore never turn a partially applied change into a new
 * outbound head. The private before-image remains available on interruption. */
export async function applyDriveSnapshot(
  dataDir:string, expected:DriveSnapshot, incoming:DriveSnapshot,
  options:{calendarLinked:boolean;checkpoint:(path:string)=>void;commit?:()=>void},
):Promise<void> {
  const root=checkedDriveWorkspaceRoot(dataDir);
  const validated=await stageDriveSnapshot(root,incoming);
  const before=parts(expected),after=parts(incoming);
  let backup:string|undefined, keep=false;
  try {
    guard(isDeepStrictEqual(validated.summary,incoming.summary));
    const writer=new WorkspaceWriter(root);
    // A durable recovery location is required even for an otherwise empty device.
    backup=(await stageDriveSnapshot(root,expected)).path;
    writer.run(()=>{
      guard(unchanged(captureDriveSnapshotSync(root),before));
      const {changes,additions}=filesToApply(root,before,after,options.calendarLinked);
      const change=entry(changes);
      if (changes.length) writer.checkPaths(change);
      const ptr=join(root,pointer);
      const old=readText(ptr,true), prior=before.get(pointer)?.toString()??null;
      const next=after.get(pointer)?.toString()??null;
      // Portable pointers are canonical JSON; the live file may be pretty-printed
      // or obsolete after a lesson was trashed. Keep raw bytes for rollback.
      const update=prior!==next || (old!==null && prior===null &&
        projection.some(([table])=>!before.get(tableKey(table))?.equals(after.get(tableKey(table))??Buffer.alloc(0))));
      options.checkpoint(backup!);
      keep=true;
      const db=beginClassroom(root,before,after);
      let recorded=false,updatedPointer=false;
      try {
        if(db) appendClassroom(db,before,after);
        for(const add of additions) publishAsset(root,add.path,add.bytes);
        if(changes.length){writer.commit(change,20);recorded=true;}
        if(update) {
          guard(readText(ptr,true)===old);
          writeAtomic(ptr,next); updatedPointer=true;
        }
        db?.exec("COMMIT");
      } catch(e) {
        // Additions are immutable, never overwritten or removed; orphaned blobs are
        // harmless and reusable. Restore tracked files and the pointer before unlocking.
        if(updatedPointer && readText(ptr,true)===next) writeAtomic(ptr,old);
        if(recorded) writer.commit(entry(changes.map(f=>({path:f.path,before:f.after,after:f.before})),true),20);
        throw e;
      } finally { db?.close(); }
      guard(unchanged(captureDriveSnapshotSync(root),after));
      // The caller must persist the new baseline before the rollback copy goes.
      options.commit?.();
      keep=false;
    });
  } finally {
    // Only clean up the new temporary siblings issued above; never a path read from Drive.
    rmSync(validated.path,{recursive:true,force:true});
    if(backup && !keep) rmSync(backup,{recursive:true,force:true});
  }
}
