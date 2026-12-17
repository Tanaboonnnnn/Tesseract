import { spawnSync } from "node:child_process";
import { resumeDriveApply } from "../src/drive-apply.ts";
import { WorkspaceWriter } from "../src/workspace-write.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ClassroomStore, Store } from "../src/index.ts";
import { captureDriveSnapshot } from "../src/drive-snapshot.ts";
import { applyDriveSnapshot, DriveChangeConflict, freshForDrive } from "../src/drive-apply.ts";

let root:string,local:string,source:string;
const demo = new URL("../../../fixtures/sample-data/", import.meta.url);
const golden = readFileSync(new URL("../../../../prototype/tauri-sidecar/test/migration/rc3-classroom.sql",import.meta.url),"utf8");
const note="notes/why-typescript-monorepo.md", ptr=".fieldbook-resume.json", db=".classroom/classroom.sqlite";
beforeEach(()=>{
  root=mkdtempSync(join(realpathSync.native(tmpdir()),"tesseract-apply-"));
  local=join(root,"here"); source=join(root,"there");
  mkdirSync(local); cpSync(demo,source,{recursive:true});
});
afterEach(()=>rmSync(root,{recursive:true,force:true}));
const write=(path:string,body:string)=>writeFileSync(join(source,path),body);
const options={calendarLinked:false,checkpoint:(backup:string)=>{expect(existsSync(backup)).toBe(true);}};
function addClassroom(){
  mkdirSync(join(source,".classroom"));
  const handle=new DatabaseSync(join(source,db)); try { handle.exec(golden); } finally {handle.close();}
  write(ptr,JSON.stringify({course:"net-demo",lesson:"routing"}));
}
it("adopts a validated first snapshot and advances logical rows without replacing SQLite",async()=>{
  addClassroom();
  const blank=await captureDriveSnapshot(local),initial=await captureDriveSnapshot(source);
  expect(freshForDrive(blank)).toBe(true);
  expect(freshForDrive(initial)).toBe(false);
  await applyDriveSnapshot(local,blank,initial,options);
  expect(await captureDriveSnapshot(local)).toEqual(initial);
  const ino=statSync(join(local,db)).ino;
  const sql=new DatabaseSync(join(source,db));
  try {sql.exec("INSERT INTO journal(at,action,revision_id) SELECT at,'course-trash',revision_id FROM journal LIMIT 1");}finally {sql.close();}
  rmSync(join(source,ptr));
  write(note,readFileSync(join(source,note),"utf8")+"\nEdited.\n");
  const next=await captureDriveSnapshot(source);
  await applyDriveSnapshot(local,initial,next,options);
  expect(statSync(join(local,db)).ino).toBe(ino);
  expect(await captureDriveSnapshot(local)).toEqual(next);
  expect(new Store({dataDir:local,agent:"test"}).listActivity()[0]).toMatchObject({agent:"drive-sync"});
  await expect(applyDriveSnapshot(local,next,initial,options)).rejects.toBeInstanceOf(DriveChangeConflict);
  expect(await captureDriveSnapshot(local)).toEqual(next);
  expect(new ClassroomStore(local).listPublished()).toBeDefined();
});
it("refuses stale local edits, private file collisions and malformed incoming data",async()=>{
  const blank=await captureDriveSnapshot(local);
  mkdirSync(join(local,"attachments"));mkdirSync(join(source,"attachments"));
  writeFileSync(join(local,"attachments/data.txt"),"do not replace me");
  write("attachments/data.txt","a remote file");
  write(note,readFileSync(join(source,note),"utf8")+"\n[see](../attachments/data.txt)\n");
  const target=await captureDriveSnapshot(source);
  await expect(applyDriveSnapshot(local,blank,target,options)).rejects.toBeInstanceOf(DriveChangeConflict);
  expect(readFileSync(join(local,"attachments/data.txt"),"utf8")).toBe("do not replace me");
  expect(await captureDriveSnapshot(local)).toEqual(blank);
  rmSync(join(local,"attachments/data.txt"));
  new Store({dataDir:local,agent:"test"}).createNote({id:"concurrent",title:"Concurrent edit",body:"Keep it"});
  const changed=await captureDriveSnapshot(local);
  await expect(applyDriveSnapshot(local,blank,target,options)).rejects.toBeInstanceOf(DriveChangeConflict);
  await expect(applyDriveSnapshot(local,changed,{...target,parts:[...target.parts,{key:"../secret",bytes:Buffer.from("bad")}]},options)).rejects.toThrow();
  expect(await captureDriveSnapshot(local)).toEqual(changed);
  expect(existsSync(join(root,"secret"))).toBe(false);
});
it("never changes Calendar-bound records when a device is connected or has external IDs",async()=>{
  const blank=await captureDriveSnapshot(local), target=await captureDriveSnapshot(source);
  await expect(applyDriveSnapshot(local,blank,target,{...options,calendarLinked:true})).rejects.toBeInstanceOf(DriveChangeConflict);
  expect(await captureDriveSnapshot(local)).toEqual(blank);
  cpSync(source,local,{recursive:true});
  mkdirSync(join(local,"schedule"),{recursive:true});
  writeFileSync(join(local,"schedule/events.yaml"),"- id: plans\n  title: Local event\n  date: 2026-01-01\n  google_id: SYNTHETIC_LOCAL_ID\n  updated: 2026-01-01T00:00:00.000Z\n");
  const current=await captureDriveSnapshot(local);
  await expect(applyDriveSnapshot(local,current,target,options)).rejects.toBeInstanceOf(DriveChangeConflict);
  expect(readFileSync(join(local,"schedule/events.yaml"),"utf8")).toContain("SYNTHETIC_LOCAL_ID");
});
it("aborts before any mutation if the durable pre-change checkpoint fails",async()=>{
  addClassroom();
  const blank=await captureDriveSnapshot(local);
  await expect(applyDriveSnapshot(local,blank,await captureDriveSnapshot(source),
    {...options,checkpoint(){throw new Error("test checkpoint unavailable");}})).rejects.toThrow("test checkpoint unavailable");
  expect(await captureDriveSnapshot(local)).toEqual(blank);
});
it("persists the successful baseline before pruning the rollback copy",async()=>{
  addClassroom();
  const blank=await captureDriveSnapshot(local), goal=await captureDriveSnapshot(source);
  let path="";
  await expect(applyDriveSnapshot(local,blank,goal,{...options,
    checkpoint(p){path=p;},
    commit(){expect(existsSync(path)).toBe(true);throw new Error("preferences are full");},
  })).rejects.toThrow("preferences are full");
  expect(await captureDriveSnapshot(local)).toEqual(goal);
  expect(await captureDriveSnapshot(path)).toEqual(blank);
});
it("reuses an initialized empty database and a complete immutable asset after a failed restore",async()=>{
  addClassroom();
  mkdirSync(join(source,"attachments"));
  write("attachments/data.txt","retained content");
  write(note,readFileSync(join(source,note),"utf8")+"\n[ref](../attachments/data.txt)\n");
  const blank=await captureDriveSnapshot(local),goal=await captureDriveSnapshot(source);
  // A late failure after creating the empty classroom and adding this asset
  // must leave the old snapshot usable and the next application retryable.
  const old=WorkspaceWriter.prototype.commit;
  WorkspaceWriter.prototype.commit=()=>{throw new Error("insufficient space");};
  try {await expect(applyDriveSnapshot(local,blank,goal,options)).rejects.toThrow("insufficient space");}
  finally { WorkspaceWriter.prototype.commit=old; }
  expect(readFileSync(join(local,"attachments/data.txt"),"utf8")).toBe("retained content");
  expect(await captureDriveSnapshot(local)).toEqual(blank);
  await applyDriveSnapshot(local,blank,goal,options);
  expect(await captureDriveSnapshot(local)).toEqual(goal);
});
it("accepts canonically equivalent resume JSON during a normal note update",async()=>{
  addClassroom();
  cpSync(source,local,{recursive:true});
  const spaced='{\n  "lesson": "routing", "course": "net-demo"\n}\n';
  writeFileSync(join(local,ptr),spaced);
  const before=await captureDriveSnapshot(local);
  write(note,readFileSync(join(source,note),"utf8")+"\nNotes from remote\n");
  const next=await captureDriveSnapshot(source);
  await applyDriveSnapshot(local,before,next,options);
  expect(await captureDriveSnapshot(local)).toEqual(next);
  expect(readFileSync(join(local,ptr),"utf8")).toBe(spaced);
});

it.each([1,8192])("allows SQLite to resolve a terminated Drive transaction (%d rows)",async(count)=>{
  addClassroom();
  const before=await captureDriveSnapshot(source);
  const terminated=spawnSync(process.execPath,["--input-type=module","-e",[
    "import {DatabaseSync} from 'node:sqlite';",
    "const db=new DatabaseSync(process.argv[1]);",
    "db.exec('PRAGMA cache_size=8;BEGIN IMMEDIATE;');",
    "const add=db.prepare(\"INSERT INTO journal(at,action,revision_id) VALUES ('2026-01-01T00:00:00Z','publish',?)\");",
    "for(let n=0;n<Number(process.argv[2]);n++)add.run('data'.repeat(64));",
    "process.exit(71);",
  ].join("\n"),join(source,db),String(count)]);
  expect(terminated.status).toBe(71);
  // Some platforms close handles when exiting; either state must recover safely.
  resumeDriveApply(source);
  expect(existsSync(join(source,db+"-journal"))).toBe(false);
  expect(await captureDriveSnapshot(source)).toEqual(before);
});
