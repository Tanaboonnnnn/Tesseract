/** All fixtures, including the immutable RC3 dump, are synthetic. No live workspaces. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { desktopImport, type ImportRequest } from "../src/desktop-import.ts";
const golden = fs.readFileSync(new URL("../../../../prototype/tauri-sidecar/test/migration/rc3-classroom.sql",import.meta.url),"utf8");
const sourceFixture=new URL("../../../fixtures/sample-data/",import.meta.url);
const dbRel=".classroom/classroom.sqlite", receipt=".fieldbook-resume.json";
const noteRel="notes/why-typescript-monorepo.md", assessment="assessments/2026-11-20-ai-quiz-pods.md";
let tmp="",source="",dest="";
const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const edit=(sql:string)=>{const db=new DatabaseSync(path.join(source,dbRel));try{db.exec(sql);}finally{db.close();}};
const preview=()=>desktopImport({op:"preview",sourcePath:source}).preview;
const apply=(digest=preview().digest,stagePath=dest)=>desktopImport({op:"stage",sourcePath:source,stagePath,expectedDigest:digest,offlineConfirmed:true,sourceKind:"original"});
const get=(root:string,p:string)=>fs.readFileSync(path.join(root,p));
const put=(rel:string,value:string|Buffer)=>{const file=path.join(source,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value);};
const tree=(root:string,p=""):Array<[string,string]>=>fs.readdirSync(path.join(root,p),{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1).flatMap(e=>{
  const r=p?p+"/"+e.name:e.name;return e.isDirectory()?tree(root,r):[[r,hash(get(root,r))] as [string,string]];});
beforeEach(()=>{
  // The native handoff sends physical paths; Windows runner TEMP may be a DOS short spelling.
  const physicalTemp=fs.realpathSync.native(os.tmpdir());
  tmp=fs.mkdtempSync(path.join(physicalTemp,"tesseract-synthetic-import-test-"));source=path.join(tmp,"เก่า data");dest=path.join(tmp,"new เท่านั้น");
  fs.cpSync(sourceFixture,source,{recursive:true});fs.mkdirSync(path.join(source,".classroom"));edit(golden);
  put(receipt,JSON.stringify({course:"net-demo",lesson:"routing"}));
});
afterEach(()=>fs.rmSync(tmp,{force:true,recursive:true}));
describe("private offline workspace import",()=>{
  it("previews without activating; reopens exact historical state, notes and Thai linked assets; skips credentials, raw log, orphan assets and profile",()=>{
    const raw="inbox/สรุปเก่า.txt", link="attachments/ภาพ คอร์ส.png";
    put(assessment,get(source,assessment).toString().replace("raw: null","raw: "+raw));
    put(raw,"ภาษาไทย\n");put(link,Buffer.from("89504e470d0a1a0a0001020304050607","hex"));
    put(noteRel,get(source,noteRel).toString()+"\n![figure](<../"+link+">)\n");
    put("schedule/google.yaml","synthetic-confidential-config");put(".activity/log.jsonl","synthetic-deleted-secret");
    put("schedule/events.yaml","- id: plans\n  title: Trusted local event\n  date: 2026-01-01\n  google_id: synthetic-remote-link-only\n  updated: 2026-01-01T00:00:00.000Z\n");
    put("inbox/abandoned.pdf","unreferenced");put(".profile/token","synthetic_only");
    // Synthetically create a deleted payload resident in a freed page to prove raw DB
    // bytes are NEVER installed as Classroom.
    edit("PRAGMA secure_delete=OFF; CREATE TABLE scratch(s); INSERT INTO scratch VALUES ('DELETED_PAGE_SYNTHETIC_' || hex(zeroblob(4096))); DROP TABLE scratch;");
    expect(get(source,dbRel).includes("DELETED_PAGE_SYNTHETIC_")).toBe(true);
    const initial=tree(source),p=preview();expect(p.eligible).toBe(true); expect(p.counts).toMatchObject({courses:3,revisions:6,attempts:1,assets:2,clearedCalendarLinks:1});
    expect(fs.existsSync(dest)).toBe(false);expect(tree(source)).toEqual(initial);
    const result=apply(p.digest);expect(result).toMatchObject({staged:true,sourceKind:"original",consistency:"user-attested-offline"});
    expect(tree(source)).toEqual(initial);
    for(const rel of [raw,link,noteRel,receipt])expect(get(dest,rel)).toEqual(get(source,rel));
    expect(get(dest,"schedule/events.yaml").toString()).toContain("Trusted local event");
    expect(get(dest,"schedule/events.yaml").toString()).not.toContain("synthetic-remote-link-only");
    for(const rel of [".activity/log.jsonl","inbox/abandoned.pdf","schedule/google.yaml",".profile/token"])expect(fs.existsSync(path.join(dest,rel))).toBe(false);
    expect(get(dest,dbRel).includes("DELETED_PAGE_SYNTHETIC_")).toBe(false);
    const orig=new DatabaseSync(path.join(source,dbRel),{readOnly:true}), copy=new DatabaseSync(path.join(dest,dbRel),{readOnly:true});
    try{for(const table of ["revisions","journal","history","attempts","published"]){
      const q="SELECT rowid,* FROM "+table+" ORDER BY rowid";
      expect(copy.prepare(q).all()).toEqual(orig.prepare(q).all());
    }}finally{orig.close();copy.close();}
  });
  it("works without Classroom only for a recognized managed workspace",()=>{
    fs.rmSync(path.join(source,".classroom"),{recursive:true});fs.rmSync(path.join(source,receipt));
    expect(preview()).toMatchObject({eligible:true,classroom:false,counts:{records:12,courses:0}});apply();
    expect(fs.existsSync(path.join(dest,dbRel))).toBe(false);
    fs.rmSync(path.join(source,"skills/taxonomy.yaml"));expect(preview).toThrow("WRONG_FOLDER");
  });
  it("requires affirmative offline provenance and does not create a stage on rejection",()=>{
    const req={op:"stage",sourcePath:source,stagePath:dest,expectedDigest:preview().digest,offlineConfirmed:true,sourceKind:"unknown"};
    for(const extra of [{},{sourceKind:"original",offlineConfirmed:false}]){
      expect(()=>desktopImport({...req,...extra} as ImportRequest)).toThrow("OFFLINE_CONFIRMATION_REQUIRED");
      expect(fs.existsSync(dest)).toBe(false);
    }
  });
  it.each([dbRel+"-wal",dbRel+"-shm",dbRel+"-journal",".activity/log.jsonl.pending"])("refuses an unresolved journal %s without touching it",(journal)=>{
    const d=preview().digest;put(journal,Buffer.alloc(0));
    expect(preview).toThrow("SOURCE_BUSY");expect(()=>apply(d)).toThrow("SOURCE_BUSY");
    expect(get(source,journal)).toHaveLength(0);expect(fs.existsSync(dest)).toBe(false);
  });
  it("refuses actual active WAL writer and leaves unresolved receipt in WAL",()=>{
    const db=new DatabaseSync(path.join(source,dbRel));
    try{db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE; UPDATE revisions SET title='Synthetic uncommitted';");
      expect(preview).toThrow("SOURCE_BUSY");expect(fs.existsSync(path.join(source,dbRel+"-wal"))).toBe(true);
      db.exec("ROLLBACK");}finally{db.close();}
  });
  it("refuses a structurally valid WAL main-only copy that lost a committed answer",()=>{
    const original=source, main=path.join(original,dbRel), partial=path.join(tmp,"untrusted main-only copy");
    fs.cpSync(original,partial,{recursive:true});
    source=partial;
    const good=preview();
    expect([...get(partial,dbRel).subarray(18,20)]).toEqual([1,1]);
    expect(good).toMatchObject({eligible:true,counts:{attempts:1}});
    const writer=new DatabaseSync(main);
    try{
      expect(writer.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode).toBe("wal");
      writer.exec("PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE;");
      writer.exec(`INSERT INTO attempts (attempt_id,revision_id,lesson_id,question_id,question_hash,answer,score,created_at)
        SELECT 'committed-only-in-wal',revision_id,lesson_id,question_id,question_hash,'[1]',0,'2026-12-10T00:00:00.000Z'
        FROM attempts WHERE attempt_id='prior-answer'; COMMIT;`);
      expect(writer.prepare("SELECT count(*) AS n FROM attempts").get()?.n).toBe(2);
      const walBefore=get(original,dbRel+"-wal");
      expect(walBefore.length).toBeGreaterThan(32);
      fs.copyFileSync(main,path.join(partial,dbRel)); // Deliberately omit companion files.
      const mainOnly=pathToFileURL(path.join(partial,dbRel)); mainOnly.searchParams.set("immutable","1");
      const stale=new DatabaseSync(mainOnly.href,{readOnly:true});
      try{
        expect(stale.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
        expect(stale.prepare("SELECT count(*) AS n FROM attempts").get()?.n).toBe(1);
      }finally{stale.close();}
      const before=tree(partial);
      expect([...get(partial,dbRel).subarray(18,20)]).toEqual([2,2]);
      expect(preview).toThrow("UNSUPPORTED_CLASSROOM_JOURNAL");
      expect(()=>apply(good.digest)).toThrow("SOURCE_CHANGED");
      expect(fs.existsSync(dest)).toBe(false);
      expect(tree(partial)).toEqual(before);
      expect(get(original,dbRel+"-wal")).toEqual(walBefore);
      expect(writer.prepare("SELECT count(*) AS n FROM attempts").get()?.n).toBe(2);
    }finally{writer.close();}
  });
  it.each([[1,2],[2,1],[0,1],[1,3]])("refuses unsupported SQLite file versions %d/%d before opening SQLite",(written,read)=>{
    const buffer=get(source,dbRel);buffer[18]=written;buffer[19]=read;put(dbRel,buffer);
    const before=tree(source);
    expect(preview).toThrow("UNSUPPORTED_CLASSROOM_JOURNAL");
    expect(tree(source)).toEqual(before);
  });
  it("rejects a truncated or non-SQLite header",()=>{
    const buffer=get(source,dbRel);put(dbRel,buffer.subarray(0,99));expect(preview).toThrow("INVALID_CLASSROOM");
    buffer[0]=0;put(dbRel,buffer);expect(preview).toThrow("INVALID_CLASSROOM");
  });
  it("binds preview to exact content even for equal-size edits and refuses without any leftovers",()=>{
    const p=preview(),old=get(source,noteRel);
    put(noteRel,old.toString().replace("Chose TypeScript","Using TypeScript"));
    expect(()=>apply(p.digest)).toThrow("SOURCE_CHANGED");expect(fs.existsSync(dest)).toBe(false);
    expect(get(source,noteRel)).not.toEqual(old);
  });
  it("never overwrites a preexisting file/dir or source and destination overlap",()=>{
    const d=preview().digest;fs.mkdirSync(dest);fs.writeFileSync(path.join(dest,"mine"),"owner");
    expect(()=>apply(d)).toThrow("DESTINATION_EXISTS");expect(get(dest,"mine").toString()).toBe("owner");
    expect(()=>apply(d,path.join(source,"new"))).toThrow("OVERLAP");expect(()=>apply(d,source)).toThrow("OVERLAP");
  });
  it("detects stale resume without silently discarding the pointer",()=>{
    put(receipt,JSON.stringify({course:"net-demo",lesson:"missing"})); expect(preview).toThrow("INVALID_RESUME");
  });
  it("does not treat a missing or zeroed-out DB as a course-free workspace",()=>{
    fs.rmSync(path.join(source,dbRel)); expect(preview).toThrow("MISSING_CLASSROOM");
    put(dbRel,Buffer.alloc(0));expect(preview).toThrow();
  });
  it.each([
    ["extra trigger","CREATE TRIGGER clandestine AFTER UPDATE ON history BEGIN SELECT 1; END","UNSUPPORTED_CLASSROOM_SCHEMA"],
    ["extra table","CREATE TABLE token(value TEXT)","UNSUPPORTED_CLASSROOM_SCHEMA"],
    ["wrong score","UPDATE attempts SET score=0","INVALID_CLASSROOM"],
    ["wrong question digest","UPDATE attempts SET question_hash='bad'","INVALID_CLASSROOM"],
    ["journal orphan","UPDATE journal SET revision_id='missing' WHERE rowid=1","INVALID_CLASSROOM"],
    ["published pointer gone","DELETE FROM published WHERE course_id='net-demo'","INVALID_CLASSROOM"],
    ["pointer rolled back","UPDATE published SET revision_id=(SELECT revision_id FROM revisions WHERE sequence=1) WHERE course_id='net-demo'","INVALID_CLASSROOM"],
    ["missing course bundle","UPDATE revisions SET body='{}' WHERE sequence=1","INVALID_CLASSROOM"],
    ["unsupported version","UPDATE revisions SET body=json_set(body,'$.schema_version',3) WHERE sequence=1","INVALID_CLASSROOM"],
  ])("refuses %s",(_,sql,why)=>{fs.rmSync(path.join(source,receipt));edit(sql!);expect(preview).toThrow(why);expect(fs.existsSync(dest)).toBe(false);});
  it("refuses absent required referenced raw/linked file; never follows traversal or external path",()=>{
    const a=get(source,assessment).toString();
    for(const [ref,why] of [["inbox/missing.txt","MISSING_REFERENCE"],["inbox/../secret.txt","UNSUPPORTED_ASSET"],["/private/tokens","UNSUPPORTED_ASSET"],["inbox/run.exe","UNSUPPORTED_ASSET"],["inbox/file:stream.txt","UNSUPPORTED_ASSET"],["inbox/CON.txt","UNSUPPORTED_ASSET"]]){
      put(assessment,a.replace("raw: null","raw: "+ref));expect(preview).toThrow(why);
    }
  });
  it("rejects hidden/unsafe extra fields and malformed or missing linked entities",()=>{
    const old=get(source,noteRel).toString();
    put(noteRel,old.replace("title:","token: fixture-only\ntitle:"));expect(preview).toThrow("UNSUPPORTED_RECORD");
    put(noteRel,old.replace("projects/weather-app","projects/other"));expect(preview).toThrow("MISSING_REFERENCE");
    put(noteRel,old.replace("type: decision","type: unknown"));expect(preview).toThrow("INVALID_RECORD");
  });
  it("reports exact active HTML visual count and never activates it; passive visual IDs must resolve",()=>{
    const base={title:"Synthetic",topic:null,steps:[],step_mode:"highlight",author:"fixture",created:"2026-01-01",updated:"2026-01-01"};
    for(const [id,type,data] of [["old-html","html",{html:"<p>synthetic only</p>"}],["lesson-one","lesson",{blocks:[{kind:"html",html:"<i>inert fixture</i>"}]}]]){
      put("learning/kubernetes/visuals/"+id+".yaml",JSON.stringify({...base,id,type,data}));
    }
    const p=preview();expect(p).toMatchObject({eligible:false,reason:"ACTIVE_VISUALS_UNSUPPORTED",counts:{activeVisuals:2}});
    expect(()=>apply(p.digest)).toThrow("ACTIVE_VISUALS_UNSUPPORTED");expect(fs.existsSync(dest)).toBe(false);
  });
  it.skipIf(process.platform==="win32")("refuses symlinked source/managed folder/file, hardlinks and case collisions",()=>{
    const src=source;
    fs.symlinkSync(src,path.join(tmp,"alias"),"dir");source=path.join(tmp,"alias");expect(preview).toThrow("UNSAFE_PATH");source=src;
    fs.renameSync(path.join(source,"notes"),path.join(tmp,"elsewhere"));fs.symlinkSync(path.join(tmp,"elsewhere"),path.join(source,"notes"),"dir");
    expect(preview).toThrow("UNSAFE_PATH");fs.unlinkSync(path.join(source,"notes"));fs.renameSync(path.join(tmp,"elsewhere"),path.join(source,"notes"));
    fs.linkSync(path.join(source,noteRel),path.join(tmp,"other.md"));expect(preview).toThrow("UNSAFE_PATH");
    fs.unlinkSync(path.join(tmp,"other.md"));put("NOTES/X","none");expect(preview).toThrow("PATH_COLLISION");
  });
  it("never echoes private paths/content for malformed CLI calls",()=>{
    const secret="NOT_A_REAL_TOKEN";const r=spawnSync(process.execPath,[path.resolve(import.meta.dirname,"../src/desktop-import-cli.ts")],{encoding:"utf8",input:JSON.stringify({op:"stage",sourcePath:source,secret})});
    expect(r.status).toBe(1);expect(r.stdout.trim()).toBe('{"ok":false,"code":"BAD_REQUEST"}');
    expect((r.stdout+r.stderr).includes(source)).toBe(false);expect((r.stdout+r.stderr).includes(secret)).toBe(false);
  });
});
