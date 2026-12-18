import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriveWorkspaceError, Store, captureDriveSnapshot } from "@tesseract/core";
import { createApp } from "../src/app.ts";
import { DriveSync, driveIssue } from "../src/drive-sync.ts";
import { DriveNotDispatched, DriveProviderError, type DriveProvider } from "../src/drive-provider.ts";
import { sha256 } from "../src/drive-protocol.ts";

const folder={id:"folder-seven",name:"Semester 2"};
const owner={id:"owner-id",email:"example@example.invalid"};
let root:string;
beforeEach(()=>{root=mkdtempSync(join(realpathSync.native(tmpdir()),"tesseract-sync-"));});
afterEach(()=>rmSync(root,{recursive:true,force:true}));
describe("safe Drive diagnostics",()=>{
  it("separates blocked active content, schema, reference and permission causes",()=>{
    for(const [reason,expected] of [["ACTIVE_VISUALS_UNSUPPORTED","local-visual"],["INVALID_RECORD_ID","local-invalid"],
      ["UNSUPPORTED_CLASSROOM_JOURNAL","local-classroom"],["MISSING_REFERENCE","local-reference"],
      ["INVALID_PATH","local-path"],["ACCESS_DENIED","local-permission"],["NOT_ENOUGH_SPACE","local-space"],
      ["SOURCE_BUSY","local-busy"],["UNKNOWN-DO-NOT-EXPOSE","local"]] as const) {
      const issue=driveIssue(new DriveWorkspaceError(reason));
      expect(issue.code).toBe(expected);
      expect(JSON.stringify(issue)).not.toContain("DO-NOT-EXPOSE");
    }
  });
  it.each(["PATH_COLLISION","UNSAFE_PATH","UNSUPPORTED_FILESYSTEM","INVALID_PATH","WRONG_FOLDER","OVERLAP"])(
    "returns only the safe typed local-workspace reason %s",(reason)=>{
      expect(driveIssue(new DriveWorkspaceError(reason))).toEqual({
        code:"local-path",reason,message:"A workspace path, filename or filesystem is not safe to sync.",
      });
      expect(driveIssue(Object.assign(new Error("private/local/path"),{code:reason}))).not.toHaveProperty("reason");
    },
  );
  it("does not blame disk for an unrelated failure or disclose native error content",()=>{
    const raw=new Error("DONOTPRINT secret/path");
    expect(driveIssue(raw).code).toBe("internal");
    expect(JSON.stringify(driveIssue(raw))).not.toContain("DONOTPRINT");
    for(const [system,expected] of [["ENOSPC","local-space"],["EDQUOT","local-space"],["EACCES","local-permission"],["EPERM","local-permission"],["EBUSY","local-busy"]]) {
      const issue=driveIssue(Object.assign(new Error("DONOTPRINT"),{code:system}));
      expect(issue.code).toBe(expected);
      expect(JSON.stringify(issue)).not.toContain("DONOTPRINT");
    }
  });
});
function cloud() {
  const files=new Map<string,{name:string;bytes:Buffer}>();
  const io={read:0,sent:0,listed:0};
  const faults:{list?:()=>Promise<void>;get?:()=>void;afterPut?:(name:string)=>void;beforeBody?:(name:string)=>void;put?:(name:string)=>Promise<void>}={};
  let account:typeof owner|null=owner;
  const provider:DriveProvider={
    state:()=>({configured:true,account}),
    async connect(){let done!:()=>void;return {url:"https://accounts.google.com/o/oauth2/v2/auth",
      done:new Promise<void>(resolve=>{done=resolve;}),cancel:()=>done()};},
    async pickFolder(){return {url:"https://accounts.google.com/o/oauth2/v2/auth?trigger_onepick=true",
      done:Promise.resolve(folder),cancel(){} };},
    async disconnect(){account=null;},
    async createFolder(){return folder;},
    async folder(id){if(id!==folder.id)throw new DriveProviderError("folder");return folder;},
    async folders(){return [folder];},
    async list(id){
      expect(id).toBe(folder.id);io.listed++;await faults.list?.();
      return [...files].map(([id,{name,bytes}])=>({id,name,size:bytes.length,sha256Checksum:sha256(bytes)}));
    },
    async put(id,name,bytes,beforeCommit){
      expect(id).toBe(folder.id);await faults.put?.(name);beforeCommit?.();faults.beforeBody?.(name);
      const fid=String(++io.sent);files.set(fid,{name,bytes:Buffer.from(bytes)});faults.afterPut?.(name);return {id:fid};
    },
    async get(id){io.read++;faults.get?.();return files.get(id)!.bytes;},
  };
  function device(name:string) {
    const dataDir=join(root,name),profile=join(root,"profile-"+name);
    mkdirSync(dataDir,{recursive:true});
    const store=new Store({dataDir,agent:"fixture"});
    const service=new DriveSync(dataDir,{dir:profile,provider});
    return {store,service,profile,dataDir};
  }
  return {files,provider,io,faults,device,changeAccount:(id:string)=>{account={...owner,id};}};
}
describe("desktop Drive synchronization",()=>{
  it("reports the local workspace check without uploading, then clears the reason on success",async()=>{
    const {device,io}=cloud(), a=device("private-local-workspace");
    a.store.createNote({id:"local-note",title:"Local note",body:"Test data"});
    await a.service.choose({id:folder.id});
    const profile=join(a.profile,"drive-sync.json");
    const before=readFileSync(profile,"utf8");
    const host="127.0.0.1:4320";
    const app=createApp(a.store,{drive:a.service,allowedHosts:[host],token:"fixture",remoteAddress:()=>"127.0.0.1"});
    const run=()=>app.request("http://"+host+"/api/drive/sync",{
      method:"POST",headers:{host,origin:"http://"+host,"content-type":"application/json"},body:"{}",
    });
    const read=()=>app.request("http://"+host+"/api/drive",{headers:{host}});
    const tempName=process.platform==="win32" ? "TEMP" : "TMPDIR";
    const originalTemp=process.env[tempName];
    try {
      // Intentionally overlap only this fixture workspace with the temp root.
      process.env[tempName]=a.dataDir;
      expect((await run()).status).toBe(200);
      await a.service.settled();
      const failed=await (await read()).json();
      expect(failed).toMatchObject({phase:"error",error:{code:"local-path",reason:"OVERLAP"}});
      expect(JSON.stringify(failed.error)).not.toContain("private-local-workspace");
      expect(io.sent).toBe(0);
      expect(readFileSync(profile,"utf8")).toBe(before);
    } finally {
      if(originalTemp===undefined)delete process.env[tempName];
      else process.env[tempName]=originalTemp;
    }

    expect((await run()).status).toBe(200);
    await a.service.settled();
    expect(await (await read()).json()).toMatchObject({phase:"current",error:null});
    expect(io.sent).toBeGreaterThan(0);
  });


  it.each(["block","manifest","block after visible manifest"] as const)("confirms an acknowledged %s after one incomplete list without writing it again",async(kind)=>{
    const {device,files,provider,io}=cloud(),a=device("sender");
    a.store.createNote({id:"note",title:"First snapshot",body:"Local study data"});
    const original=provider.list;
    let omitted=false;
    provider.list=async id=>{
      const listed=await original(id);
      const prefix=kind==="manifest"?"tesseract-v1-":"tesseract-blob-";
      const after=kind==="block after visible manifest"?"tesseract-v1-":prefix;
      if(!omitted && listed.some(file=>file.name.startsWith(after))){
        omitted=true;
        return listed.filter(file=>!file.name.startsWith(prefix));
      }
      return listed;
    };
    await a.service.choose({id:folder.id});
    a.service.sync();await a.service.settled();
    expect(omitted).toBe(true);
    expect(a.service.status()).toMatchObject({phase:"current",error:null,lastSync:expect.any(String)});
    expect(files.size).toBe(3);
    expect(io.sent).toBe(3);
    expect([...files.values()].filter(file=>file.name.startsWith("tesseract-v1-"))).toHaveLength(1);
  });

  it("leaves the previous verified revision intact if an acknowledged manifest stays unlisted",async()=>{
    const {device,files,provider,io}=cloud(),a=device("sender");
    a.store.createNote({id:"note",title:"Previous snapshot",body:"Local study data"});
    await a.service.choose({id:folder.id});
    a.service.sync();await a.service.settled();
    const baseline=a.service.status().lastSync, before=io.sent, oldFiles=new Set(files.keys());
    const pref=join(a.profile,"drive-sync.json");
    const first=JSON.parse(readFileSync(pref,"utf8")).baseline;
    a.store.createNote({id:"next",title:"New snapshot",body:"More local data"});
    const original=provider.list;
    let omitted=0;
    provider.list=async id=>(await original(id)).filter(file=>{
      if(!oldFiles.has(file.id) && file.name.startsWith("tesseract-v1-")){
        omitted++;
        return false;
      }
      return true;
    });
    a.service.sync();await a.service.settled();
    expect(omitted).toBe(4);
    expect(a.service.status()).toMatchObject({phase:"error",error:{code:"sync-pending"},lastSync:baseline});
    expect(JSON.parse(readFileSync(pref,"utf8")).baseline).toEqual(first);
    expect(io.sent-before).toBe(2);
    expect(a.store.getNote("next").body).toBe("More local data");
    const receipt=JSON.parse(readFileSync(pref,"utf8"));
    expect(receipt).toMatchObject({version:3,publishing:{parent:first.id}});
    const restarted=device("sender").service;
    restarted.start();await restarted.settled();
    expect(restarted.status()).toMatchObject({phase:"error",error:{code:"sync-pending"},lastSync:baseline,transfers:{uploads:0}});
    expect(JSON.parse(readFileSync(pref,"utf8"))).toEqual(receipt);
    expect(io.sent-before).toBe(2);
    let lateBlock=true;
    provider.list=async id=>{
      const listed=await original(id);
      if(!lateBlock)return listed;
      lateBlock=false;
      return listed.filter(file=>file.id===[...oldFiles][0] || !file.name.startsWith("tesseract-blob-"));
    };
    restarted.sync();await restarted.settled();
    expect(restarted.status()).toMatchObject({phase:"current",error:null,lastSync:expect.any(String)});
    const verified=JSON.parse(readFileSync(pref,"utf8"));
    expect(verified).toMatchObject({version:2,baseline:receipt.publishing});
    expect(verified.publishing).toBeUndefined();
    expect(io.sent-before).toBe(2);
  },15_000);

  it.each(["size","checksum","auth","offline"] as const)("does not retry actual %s failure after manifest upload",async(kind)=>{
    const {device,provider,io}=cloud(),a=device("sender");
    a.store.createNote({id:"note",title:"First snapshot",body:"Local study data"});
    const original=provider.list;
    let checks=0;
    provider.list=async id=>{
      const listed=await original(id);
      if(!listed.some(file=>file.name.startsWith("tesseract-v1-")))return listed;
      checks++;
      if(kind==="auth" || kind==="offline")throw new DriveProviderError(kind,"DO-NOT-REPORT private/token");
      return listed.map(file=>file.name.startsWith("tesseract-blob-")?
        (kind==="size"?{...file,size:file.size+1}:{...file,sha256Checksum:"0".repeat(64)}):file);
    };
    await a.service.choose({id:folder.id});
    a.service.sync();await a.service.settled();
    const status=a.service.status();
    expect(status).toMatchObject({phase:"error",lastSync:null,error:{code:kind==="size" || kind==="checksum"?"corrupt":kind}});
    expect(JSON.stringify(status.error)).not.toMatch(/DO-NOT-REPORT|private\/token|tesseract-blob/);
    expect(checks).toBe(1);
    expect(io.sent).toBe(3);
  });

  it("fences an unknown manifest PUT outcome without claiming success or resending",async()=>{
    const {device,io,files,faults,provider}=cloud(),a=device("sender");
    a.store.createNote({id:"note",title:"First snapshot",body:"Local study data"});
    faults.afterPut=name=>{
      if(name.startsWith("tesseract-v1-"))throw new DriveProviderError("offline","DO-NOT-REPORT private/token");
    };
    await a.service.choose({id:folder.id});
    a.service.sync();await a.service.settled();
    const prefs=JSON.parse(readFileSync(join(a.profile,"drive-sync.json"),"utf8"));
    expect(a.service.status()).toMatchObject({phase:"error",lastSync:null,error:{code:"offline"}});
    expect(JSON.stringify(a.service.status().error)).not.toMatch(/DO-NOT-REPORT|private\/token/);
    expect(prefs).toMatchObject({version:3,baseline:null,publishing:{parent:null}});
    expect(io.sent).toBe(3);
    expect(files.size).toBe(3);
    delete faults.afterPut;
    const original=provider.list;
    provider.list=async id=>(await original(id)).filter(file=>!file.name.startsWith("tesseract-v1-"));
    const restarted=device("sender").service;
    restarted.start();await restarted.settled();
    expect(restarted.status()).toMatchObject({phase:"error",lastSync:null,error:{code:"sync-pending"},transfers:{uploads:0}});
    expect(io.sent).toBe(3);
    provider.list=original;
    restarted.sync();await restarted.settled();
    expect(restarted.status()).toMatchObject({phase:"current",error:null});
    expect(io.sent).toBe(3);
  },10_000);

  it.each(["unchanged","changed"] as const)("does not overwrite a %s profile when canceled before dispatch",async(kind)=>{
    const {device,files,io,faults}=cloud(),a=device("sender");
    a.store.createNote({id:"note",title:"First snapshot",body:"Local study data"});
    const prefs=join(a.profile,"drive-sync.json");
    let before="",changed="";
    faults.put=async name=>{if(name.startsWith("tesseract-v1-"))before=readFileSync(prefs,"utf8");};
    faults.beforeBody=name=>{
      if(!name.startsWith("tesseract-v1-"))return;
      const pending=JSON.parse(readFileSync(prefs,"utf8"));
      expect(pending).toMatchObject({version:3,publishing:{parent:null},baseline:null});
      if(kind==="changed"){
        pending.publishing.digest="a".repeat(64);
        changed=JSON.stringify(pending);
        writeFileSync(prefs,changed);
      }
      throw new DriveNotDispatched();
    };
    await a.service.choose({id:folder.id});
    a.service.sync();await a.service.settled();
    expect(a.service.status()).toMatchObject({lastSync:null,error:{code:"sync-not-dispatched"},publicationPending:kind==="changed"});
    expect(readFileSync(prefs,"utf8")).toBe(kind==="changed"?changed:before);
    expect(files.size).toBe(2);
    expect(io.sent).toBe(2);
    expect(a.store.getNote("note").body).toBe("Local study data");
    if(kind==="unchanged"){
      delete faults.beforeBody;
      a.service.sync();await a.service.settled();
      expect(a.service.status()).toMatchObject({phase:"current",publicationPending:false});
      expect(io.sent).toBe(3);
    }
  });
  it("keeps a valid competing head in conflict review when the acknowledged own manifest is not yet listed",async()=>{
    const {device,files,provider,io}=cloud(),a=device("sender");
    a.store.createNote({id:"note",title:"First snapshot",body:"Local study data"});
    const original=provider.list;
    let competing=false;
    provider.list=async id=>{
      const listed=await original(id);
      const written=listed.find(file=>file.name.startsWith("tesseract-v1-root-"));
      if(!written || competing)return listed;
      competing=true;
      const manifest=JSON.parse(files.get(written.id)!.bytes.toString("utf8"));
      const bytes=Buffer.from(JSON.stringify({...manifest,createdAt:"2020-01-01T00:00:00.000Z"}));
      const sha256Checksum=sha256(bytes),name="tesseract-v1-root-"+sha256Checksum+".json";
      const other={id:"peer-manifest",name,size:bytes.length,sha256Checksum};
      files.set(other.id,{name,bytes});
      return [...listed.filter(file=>file.id!==written.id),other];
    };
    await a.service.choose({id:folder.id});
    a.service.sync();await a.service.settled();
    expect(a.service.status()).toMatchObject({phase:"conflict",error:null,lastSync:null});
    expect(a.service.status().incoming).toHaveLength(1);
    expect(io.sent).toBe(3);
    expect(files.size).toBe(4);
  });

  it("identifies unsupported assets, missing targets, invalid data and locks without sending a single byte",async()=>{
    const {device,io}=cloud();
    for(const [name,error] of [["secret.exe","local-asset"],["absent.pdf","local-reference"],["malformed","local-invalid"],["pending","local-busy"],["huge","local-limit"]] as const) {
      const a=device(name);a.store.createNote({id:"a",title:"Private",body:"[link](../attachments/"+name+")"});
      if(name==="malformed")writeFileSync(join(a.dataDir,"notes/a.md"),"DONOTPRINT invalid note");
      if(name==="pending") writeFileSync(join(a.dataDir,".activity/log.jsonl.pending"),"DONOTPRINT");
      if(name==="huge") writeFileSync(join(a.dataDir,"notes/a.md"),"a".repeat(2*1024*1024+1));
      await a.service.choose({id:folder.id});
      a.service.sync();await a.service.settled();
      const result=a.service.status();
      expect(result.error?.code,name).toBe(error);
      expect(result.lastSync).toBeNull();
      expect(JSON.stringify(result)).not.toMatch(/DONOTPRINT|secret\.exe|absent\.pdf/);
      expect(io.sent).toBe(0);
    }
  });
  it("reports only anonymous in-memory object counts, distinguishing an unchanged restart from inactivity", async()=>{
    const {device,io,provider}=cloud();
    const a=device("win");
    expect(a.service.status().transfers).toBeNull();
    a.store.createNote({id:"doc",title:"DO NOT REPORT",body:"sensitive note"});
    await a.service.choose({id:folder.id});
    a.service.sync();await a.service.settled();
    expect(a.service.status().transfers).toEqual({lists:io.listed,downloads:0,uploads:io.sent});
    expect(io.sent).toBeGreaterThan(0);
    const restarted=device("win").service;
    expect(restarted.status().transfers).toEqual({lists:0,downloads:0,uploads:0});
    restarted.start();await restarted.settled();
    expect(restarted.status()).toMatchObject({phase:"current",transfers:{lists:1,downloads:0,uploads:0}});
    const b=device("other").service;await b.choose({id:folder.id});
    b.sync();await b.settled();await b.use(b.status().incoming[0]!.id);
    expect(b.status().transfers?.downloads).toBeGreaterThan(0);
    expect(b.status().transfers?.uploads).toBe(0);
    expect(JSON.stringify(b.status().transfers)).toMatch(/^\{"lists":\d+,"downloads":\d+,"uploads":0\}$/);
    await provider.disconnect();
    expect(b.status().transfers).toBeNull();
  });
  it("does not upload automatically on upgrade when old RC2 settings only selected a folder",async()=>{
    const {device,io}=cloud(),old=device("rc2");
    old.store.createNote({id:"my-lesson",title:"Local content",body:"Not yet selected for upload"});
    await old.service.choose({id:folder.id});
    const settingsPath=join(old.profile,"drive-sync.json");
    const saved=JSON.parse(readFileSync(settingsPath,"utf8"));
    saved.version=1;
    delete saved.initialUploadPending; // older versions did not record an explicit first sync
    writeFileSync(settingsPath,JSON.stringify(saved));
    const upgraded=device("rc2").service;
    upgraded.start();await upgraded.settled();
    expect(upgraded.status()).toMatchObject({phase:"idle",initialUploadPending:true,lastSync:null});
    expect(io.sent).toBe(0);
    upgraded.sync();await upgraded.settled();
    expect(upgraded.status().phase).toBe("current");
    expect(io.sent).toBeGreaterThan(0);
  });
  it("sets a rollback barrier before publishing from an upgraded linked workspace",async()=>{
    const {device,io,faults}=cloud(),old=device("rc2");
    old.store.createNote({id:"done",title:"First verified snapshot",body:"Before the upgrade"});
    await old.service.choose({id:folder.id});
    old.service.sync();await old.service.settled();expect(old.service.status().phase).toBe("current");
    const pathname=join(old.profile,"drive-sync.json");
    const prefs=JSON.parse(readFileSync(pathname,"utf8"));
    prefs.version=1;delete prefs.initialUploadPending;
    writeFileSync(pathname,JSON.stringify(prefs));
    old.store.createNote({id:"new",title:"New study state",body:"Hold the rollback barrier"});
    const before=io.sent, revisions:number[]=[];
    faults.put=async()=>{revisions.push(JSON.parse(readFileSync(pathname,"utf8")).version);};
    const upgraded=device("rc2").service;upgraded.start();await upgraded.settled();
    expect(upgraded.status().phase).toBe("current");
    expect(io.sent).toBeGreaterThan(before);
    expect(revisions.length).toBeGreaterThan(0);
    expect(revisions.every(v=>v===2)).toBe(true);
    expect(device("rc2").service.status()).toMatchObject({folder,lastSync:expect.any(String)});
  });
  it("links and restores one existing verified folder automatically only on a fresh second desktop",async()=>{
    const {device,io}=cloud(),a=device("sender"),b=device("empty"),c=device("existing"),d=device("picked");
    a.store.createNote({id:"lecture",title:"Lecture",body:"Windows source"});
    c.store.createNote({id:"local",title:"Independent",body:"Ubuntu local"});
    const host="127.0.0.1:4320", origin="http://"+host;
    const post=(dest:typeof a,action:string,body:object={})=>createApp(dest.store,{drive:dest.service,allowedHosts:[host],
      remoteAddress:()=>"127.0.0.1"}).request("/api/drive/"+action,{method:"POST",headers:{host,origin,
        "content-type":"application/json"},body:JSON.stringify(body)});
    expect((await post(a,"folder",{name:folder.name})).status).toBe(200);
    expect(a.service.status()).toMatchObject({phase:"idle",initialUploadPending:true});
    const beforeFirst=device("sender").service;beforeFirst.start();await beforeFirst.settled();
    expect(io.sent).toBe(0);expect(beforeFirst.status().lastSync).toBeNull();
    beforeFirst.sync();await beforeFirst.settled();expect(beforeFirst.status().phase).toBe("current");
    const sent=io.sent;expect(sent).toBeGreaterThan(0);
    for(const dest of [b,c,d]){
      expect((await (dest===d?post(dest,"pick"):post(dest,"folder",{id:folder.id}))).status).toBe(200);
      await dest.service.settled();
      if(dest===c){
        expect(dest.service.status()).toMatchObject({phase:"conflict",canUse:false});
        expect(c.store.getNote("local").body).toBe("Ubuntu local");
        expect(c.store.listNotes()).toHaveLength(1);
      } else {
        expect(dest.service.status()).toMatchObject({phase:"current",busy:false});
        expect(dest.store.getNote("lecture").body).toBe("Windows source");
      }
      expect(io.sent).toBe(sent);
    }
    const reopened=device("empty").service;reopened.start();await reopened.settled();
    expect(reopened.status()).toMatchObject({phase:"current",transfers:{lists:1,uploads:0,downloads:0}});
  });
  it("is opt-in, coalesces startup with manual requests and transfers no file content on unchanged launches",async()=>{
    const {device,io,faults,files}=cloud();
    const a=device("win");a.service.start();await a.service.settled();expect(io.listed).toBe(0);
    a.store.createNote({id:"lecture",title:"Lecture",body:"Personal notes"});
    await a.service.choose({name:folder.name}); expect(files.size).toBe(0);
    a.service.sync();await a.service.settled();expect(a.service.status().phase).toBe("current");
    const uploaded=io.sent;expect(uploaded).toBe(3);
    const restarted=device("win").service;
    expect(restarted.status().lastSync).toBeTruthy();
    let allow!:()=>void;
    const pause=new Promise<void>(r=>{allow=r;});faults.list=()=>pause;
    const prior=io.listed;
    restarted.start();restarted.sync();restarted.start();
    expect(restarted.status().busy).toBe(true);
    allow();await restarted.settled();
    expect(io.listed-prior).toBe(1);expect(io.read).toBe(0); expect(io.sent).toBe(uploaded);
    a.store.updateNote("lecture",{body:"Modified"});
    restarted.sync();await restarted.settled();
    expect(io.sent-uploaded).toBe(2);
  });
  it("previews before first use and safely advances another device, detecting edits on both",async()=>{
    const {device,io}=cloud();
    const a=device("win"), b=device("ubuntu");
    a.store.createNote({id:"one",title:"First note",body:"Original"});
    await a.service.choose({id:folder.id}); a.service.sync();await a.service.settled();
    await b.service.choose({id:folder.id});b.service.sync();await b.service.settled();
    expect(b.service.status()).toMatchObject({phase:"review",canUse:true});
    expect(b.store.listNotes()).toEqual([]);
    const id=b.service.status().incoming[0]!.id;
    await b.service.recover(id);
    const saved=b.service.status().recovery!;
    expect(await captureDriveSnapshot(saved)).toEqual(await captureDriveSnapshot(a.dataDir));
    await b.service.use(id);
    expect(b.service.status().phase).toBe("current");
    expect(b.store.getNote("one").body).toBe("Original");
    a.store.updateNote("one",{body:"From Windows"});a.service.sync();await a.service.settled();
    const next=device("ubuntu").service;next.start();await next.settled();
    expect(next.status().phase).toBe("current");
    expect(b.store.getNote("one").body).toBe("From Windows");
    b.store.updateNote("one",{body:"Independent Linux edit"});
    a.store.updateNote("one",{body:"A different Windows edit"});a.service.sync();await a.service.settled();
    const total=io.sent;next.sync();await next.settled();
    expect(next.status()).toMatchObject({phase:"conflict",canUse:false});
    expect(io.sent).toBe(total);
    expect(b.store.getNote("one").body).toBe("Independent Linux edit");
    await next.recover("local");
    expect(new Store({dataDir:next.status().recovery!,agent:"test"}).getNote("one").body).toBe("Independent Linux edit");
    expect(readFileSync(join(saved,"notes/one.md"),"utf8")).toContain("Original");
  });
  it("never activates a stale preview or a first download into an edited workspace",async()=>{
    const {device}=cloud();
    const a=device("a"),b=device("b");
    a.store.createNote({id:"one",title:"First",body:"A"});
    await a.service.choose({id:folder.id});a.service.sync();await a.service.settled();
    await b.service.choose({id:folder.id});b.service.sync();await b.service.settled();
    const id=b.service.status().incoming[0]!.id;
    b.store.createNote({id:"two",title:"Second",body:"B"});
    await b.service.use(id);
    expect(b.service.status().phase).toBe("conflict");
    expect(b.store.listNotes().map(n=>n.id)).toEqual(["two"]);
  });
  it("reuses completed blocks after interruption, refuses wrong accounts, damaged folders and corrupted data",async()=>{
    const {device,io,faults,files,changeAccount}=cloud(),a=device("a");
    a.store.createNote({id:"journal",title:"Study log",body:"Safe"});
    await a.service.choose({id:folder.id});
    faults.put=async name=>{if(name.endsWith(".json")) throw new DriveProviderError("offline");};
    a.service.sync();await a.service.settled();
    expect(a.service.status().error?.code).toBe("offline");expect(io.sent).toBe(2);
    delete faults.put;
    const resumed=device("a").service;resumed.start();await resumed.settled();
    expect(io.sent).toBe(3);expect(resumed.status().phase).toBe("current");
    const lastSync=resumed.status().lastSync;
    files.get("1")!.bytes[0]=99;
    resumed.sync();await resumed.settled();
    expect(resumed.status().error?.code).toBe("corrupt");
    expect(resumed.status().lastSync).toBe(lastSync);
    files.clear();resumed.sync();await resumed.settled();
    expect(resumed.status().phase).toBe("error");expect(io.sent).toBe(3);
    changeAccount("somebody-else");const calls=io.listed;
    resumed.sync();await resumed.settled();expect(resumed.status().error?.code).toBe("auth");
    expect(io.listed).toBe(calls);
    expect(a.store.getNote("journal").body).toBe("Safe");
  });
  it("does not change local data on interrupted recovery or overwrite a parallel publication",async()=>{
    const {device,io,faults}=cloud(),a=device("a"),b=device("b");
    a.store.createNote({id:"one",title:"one",body:"original content"});
    await a.service.choose({id:folder.id});a.service.sync();await a.service.settled();
    await b.service.choose({id:folder.id});b.service.sync();await b.service.settled();
    const id=b.service.status().incoming[0]!.id;
    faults.get=()=>{throw new Error("url secret private-note /home/DO_NOT_DISCLOSE");};
    await b.service.use(id);
    expect(JSON.stringify(b.service.status())).not.toContain("DO_NOT_DISCLOSE");
    expect(b.store.listNotes()).toEqual([]);
    delete faults.get;b.service.sync();await b.service.settled();await b.service.use(id);
    a.store.updateNote("one",{body:"device A"});b.store.updateNote("one",{body:"device B"});
    let ready!:()=>void;
    const barrier=new Promise<void>(r=>{ready=r;});let reached=0;
    faults.put=async name=>{if(name.endsWith(".json")){if(++reached===2) ready();await barrier;}};
    a.service.sync();b.service.sync();await Promise.all([a.service.settled(),b.service.settled()]);
    const sent=io.sent;
    a.service.sync();await a.service.settled();
    expect(a.service.status().phase).toBe("conflict");
    expect(a.service.status().incoming).toHaveLength(2);
    expect(io.sent).toBe(sent);
    expect(b.store.getNote("one").body).toBe("device B");
    expect(a.store.getNote("one").body).toBe("device A");
  });
  it("does not duplicate committed files when the last upload acknowledgement is lost",async()=>{
    const {device,io,faults}=cloud(),a=device("a");
    a.store.createNote({id:"one",title:"Note",body:"Local text"});
    await a.service.choose({id:folder.id});
    faults.afterPut=name=>{if(name.endsWith(".json")) throw new DriveProviderError("offline");};
    a.service.sync();await a.service.settled();
    expect(a.service.status()).toMatchObject({phase:"error",lastSync:null,error:{code:"offline"}});
    const sent=io.sent;
    delete faults.afterPut;
    const resumed=device("a").service;resumed.start();await resumed.settled();
    expect(resumed.status().phase).toBe("current");
    expect(io.sent).toBe(sent);
  });
  it("allows a separate remote recovery even if local records are damaged",async()=>{
    const {device,io}=cloud(),a=device("a"),b=device("b");
    a.store.createNote({id:"one",title:"Note",body:"Recoverable text"});
    await a.service.choose({id:folder.id});a.service.sync();await a.service.settled();
    await b.service.choose({id:folder.id});
    const bad=join(b.dataDir,"notes/oops.md");
    mkdirSync(join(b.dataDir,"notes"),{recursive:true});writeFileSync(bad,"local broken record");
    const sent=io.sent;b.service.start();await b.service.settled();
    expect(b.service.status().phase).toBe("error");
    const id=b.service.status().incoming[0]!.id;
    await b.service.recover(id);
    expect(readFileSync(join(b.service.status().recovery!,"notes/one.md"),"utf8")).toContain("Recoverable text");
    expect(readFileSync(bad,"utf8")).toBe("local broken record");expect(io.sent).toBe(sent);
  });
  it("never uploads a mixed restore or forgets its recovery copy after a restart",async()=>{
    const {device,io,changeAccount}=cloud(),a=device("a"),b=device("b");
    a.store.createNote({id:"one",title:"Note",body:"Incoming"});
    await a.service.choose({id:folder.id});a.service.sync();await a.service.settled();
    await b.service.choose({id:folder.id});
    const settings=join(b.profile,"drive-sync.json");
    const head=JSON.parse(readFileSync(join(a.profile,"drive-sync.json"),"utf8")).baseline;
    const before=JSON.parse(readFileSync(settings,"utf8")), backup=join(root,"tesseract-drive-recovery-example");
    mkdirSync(backup);writeFileSync(settings,JSON.stringify({...before,applying:{before:"f".repeat(64),target:head,backup}}));
    b.store.createNote({id:"mixed",title:"Incomplete",body:"Local edits"});
    const sent=io.sent,service=device("b").service;
    service.start();await service.settled();
    expect(service.status()).toMatchObject({phase:"conflict",canUse:false,restorePending:true,recovery:backup});
    await service.choose({name:"Somewhere else"});
    expect(service.status().restorePending).toBe(true);
    await service.recover(head.id);
    expect(readFileSync(join(service.status().recovery!,"notes/one.md"),"utf8")).toContain("Incoming");
    expect(b.store.getNote("mixed").body).toBe("Local edits");expect(io.sent).toBe(sent);
    await service.disconnect();expect(existsSync(backup)).toBe(true);
    expect(service.status()).toMatchObject({phase:"disconnected",account:null,folder:null});
    const calls=io.listed;
    const unlinked=device("b").service;unlinked.start();await unlinked.settled();
    expect(io.listed).toBe(calls);
    changeAccount("different");await unlinked.choose({name:"Another"});
    expect(unlinked.status().error?.code).toBe("auth");
    changeAccount(owner.id);
    const relinked=device("b").service;
    await relinked.choose({name:"Somewhere else"});
    expect(relinked.status().restorePending).toBe(true);
    relinked.sync();await relinked.settled();
    expect(relinked.status().phase).toBe("conflict");expect(io.sent).toBe(sent);
  });
  it.skipIf(process.platform!=="win32")("preserves the existing namespace-keyed link and interruption guard across actual Windows restarts",async()=>{
    const {device,io,provider}=cloud(),remote=device("publisher"),local=device("windows-original");
    remote.store.createNote({id:"one",title:"Note",body:"Synthetic remote"});
    await remote.service.choose({id:folder.id});remote.service.sync();await remote.service.settled();
    expect(remote.service.status().phase).toBe("current");
    const head=JSON.parse(readFileSync(join(remote.profile,"drive-sync.json"),"utf8")).baseline;
    const recv=win32.toNamespacedPath(local.dataDir);
    // The actual installed sidecar continues to supply this raw namespace to
    // Store and DriveSync. Node's Windows homedir reads this fixture-only env.
    const previous=process.env.USERPROFILE;
    const home=join(root,"synthetic-home");
    mkdirSync(home);
    process.env.USERPROFILE=home;
    try {
      const original=join(home,".tesseract","drive",sha256(win32.resolve(recv)));
      const incorrect=join(home,".tesseract","drive",sha256(win32.resolve(local.dataDir)));
      expect(original).not.toBe(incorrect);
      mkdirSync(original,{recursive:true});
      const profile=join(original,"drive-sync.json");
      const backup=join(root,"tesseract-drive-recovery-Original");
      mkdirSync(backup);
      writeFileSync(join(backup,"synthetic-retained.txt"),"keep original");
      local.store.createNote({id:"mixed",title:"Incomplete",body:"Synthetic local changes"});
      const sent=io.sent;
      for(const spelling of [backup,win32.toNamespacedPath(backup)]){
        const prefs=JSON.stringify({version:2,owner:owner.id,folder,baseline:null,initialUploadPending:false,
          lastSync:null,applying:{before:"f".repeat(64),target:head,backup:spelling}});
        writeFileSync(profile,prefs);
        const rebooted=new DriveSync(recv,{provider});
        expect(rebooted.status()).toMatchObject({folder,account:{email:owner.email},restorePending:true,recovery:backup});
        rebooted.start();await rebooted.settled();
        expect(rebooted.status()).toMatchObject({folder,phase:"conflict",restorePending:true,recovery:backup});
        expect(readFileSync(profile,"utf8")).toBe(prefs);
      }
      expect(io.sent).toBe(sent);
      expect(existsSync(incorrect)).toBe(false);
      expect(local.store.getNote("mixed").body).toBe("Synthetic local changes");
      expect(readFileSync(join(backup,"synthetic-retained.txt"),"utf8")).toBe("keep original");
    } finally {
      if(previous===undefined)delete process.env.USERPROFILE;
      else process.env.USERPROFILE=previous;
    }
  });
  it.skipIf(process.platform!=="win32")("retains a durable blocked restore across lost or redirected Windows recovery paths",async()=>{
    const {device,io,provider}=cloud(),publisher=device("blocked-recovery-publisher");
    publisher.store.createNote({id:"one",title:"Note",body:"Synthetic remote"});
    await publisher.service.choose({id:folder.id});publisher.service.sync();await publisher.service.settled();
    const head=JSON.parse(readFileSync(join(publisher.profile,"drive-sync.json"),"utf8")).baseline;
    const local=device("known-old-path"),pref=win32.toNamespacedPath(local.dataDir);
    mkdirSync(local.profile);
    const prefs=join(local.profile,"drive-sync.json"), retained=join(root,"known-old-data");
    mkdirSync(retained);
    writeFileSync(join(retained,"sentinel.txt"),"leave safe content alone");
    const missing=join(root,"tesseract-drive-recovery-missing");
    const redirected=join(root,"tesseract-drive-recovery-redirected");
    const { symlinkSync }=await import("node:fs");symlinkSync(retained,redirected,"junction");
    const tricky=root+"\\known-old-data\\..\\tesseract-drive-recovery-redirected";
    const sent=io.sent,listed=io.listed;
    for(const backup of [missing,win32.toNamespacedPath(missing),redirected,win32.toNamespacedPath(redirected),tricky]){
      const bytes=JSON.stringify({version:2,owner:owner.id,folder,baseline:null,initialUploadPending:false,
        lastSync:null,applying:{before:"f".repeat(64),target:head,backup}});
      writeFileSync(prefs,bytes);
      const restarted=new DriveSync(pref,{provider,dir:local.profile});
      expect(restarted.status()).toMatchObject({restorePending:true,recovery:null,error:{code:"local-path"}});
      expect(JSON.stringify(restarted.status())).not.toContain("recovery-redirected");
      restarted.start();await restarted.settled();
      restarted.sync();await restarted.settled();
      await restarted.choose({id:folder.id});
      await restarted.recover("local");
      expect(readFileSync(prefs,"utf8")).toBe(bytes);
      expect(io.sent).toBe(sent);expect(io.listed).toBe(listed);
    }
    const last=readFileSync(prefs,"utf8"), signedOut=new DriveSync(pref,{provider,dir:local.profile});
    await signedOut.disconnect();
    await signedOut.choose({id:folder.id});
    expect(signedOut.status()).toMatchObject({restorePending:true,recovery:null,account:null});
    expect(readFileSync(prefs,"utf8")).toBe(last);
    expect(readFileSync(join(retained,"sentinel.txt"),"utf8")).toBe("leave safe content alone");
    expect(io.sent).toBe(sent);
  });
  it("authorizes only this live isolated picker URL and origin for the native shell",async()=>{
    const {device,provider,changeAccount}=cloud(),a=device("pc");
    const host="127.0.0.1:4320", origin="http://"+host;
    const picker="http://127.0.0.1:43211/drive-picker#"+"a".repeat(43);
    const client=(peer="127.0.0.1")=>createApp(a.store,{drive:a.service,allowedHosts:[host],token:"peer",remoteAddress:()=>peer});
    const app=client();
    const post=(url:string,local=app,headers:Record<string,string>={origin},extra={})=>local.request("/api/drive/picker/handoff",{method:"POST",
      headers:{host,"content-type":"application/json",authorization:"Bearer peer",...headers},body:JSON.stringify({url,...extra})});
    expect((await post(picker)).status).toBe(403);
    let finish!:(f:typeof folder)=>void;
    provider.pickFolder=async()=>({url:picker,done:new Promise<typeof folder>(r=>{finish=r;}),cancel:()=>finish(folder)});
    const result=await a.service.connect(true);
    expect(result.url).toBe(picker);
    expect((await post(picker)).status).toBe(204);
    expect(JSON.stringify(a.service.status())).not.toContain(picker);
    for(const request of [post(picker.slice(0,-1)+"b"), post("http://127.0.0.1:1234/drive-picker#"+ "a".repeat(43)),
        post(picker,client("192.168.1.2")),post(picker,app,{}),post(picker,app,{origin:"https://example.invalid"}),
        post(picker,app,{origin},{more:true}),post(picker,app,{origin,"sec-fetch-site":"cross-site"})]) {
      const rejected=await request;
      expect(rejected.status).toBe(403);expect(await rejected.text()).not.toContain(picker);
    }
    changeAccount("other");
    expect((await post(picker)).status).toBe(403);
    changeAccount(owner.id);finish(folder);await a.service.settled();
    expect((await post(picker)).status).toBe(403);
    for(const wrong of ["https://accounts.google.com/o/oauth2/v2/auth","http://localhost:43211/drive-picker#"+"a".repeat(43),
        "http://127.0.0.1:65536/drive-picker#"+"a".repeat(43),picker+"?leak=1",picker.replace("43211","80")]) {
      provider.pickFolder=async()=>({url:wrong,done:new Promise<typeof folder>(r=>{finish=r;}),cancel:()=>finish(folder)});
      await a.service.connect(true);
      expect((await post(wrong)).status).toBe(403);
      await a.service.cancel();
    }
  });
  it("keeps local controls private and ignores malformed/non-JSON, forged or paired requests",async()=>{
    const {device,io}=cloud(),a=device("a");
    const host="localhost:4320";
    const app=(local:boolean,drive?:DriveSync)=>createApp(a.store,{drive,allowedHosts:[host,"192.168.1.4:4320"],token:"paired",
      remoteAddress:()=>local?"127.0.0.1":"192.168.1.9"});
    const get=(local:boolean,drive?:DriveSync)=>app(local,drive).request("/api/drive",{headers:{host,authorization:"Bearer paired"}});
    expect(await(await get(true)).json()).toEqual({available:false});
    expect((await get(false,a.service)).status).toBe(403);
    const local=app(true,a.service);
    const post=(path:string,body:object,origin="http://"+host)=>local.request("/api/drive/"+path,{method:"POST",headers:{host,origin,
      "content-type":"application/json"},body:JSON.stringify(body)});
    expect((await post("sync",{},"http://192.168.1.4:4320")).status).toBe(403);
    expect((await post("folder",{id:folder.id,unknown:true})).status).toBe(400);
    expect((await post("pick",{})).status).toBe(200);await a.service.settled();
    expect(a.service.status().folder).toEqual(folder);
    expect((await post("folder",{id:folder.id})).status).toBe(200);
    await a.service.settled();expect(io.listed).toBeGreaterThan(0);expect(io.sent).toBe(0);
    expect((await post("sync",{})).status).toBe(200);await a.service.settled();
    expect(JSON.stringify(await(await get(true,a.service)).json())).not.toContain(owner.id);
    expect((await post("connect",{})).status).toBe(200);expect(a.service.status().pendingAuth).toBe(true);
    expect((await post("cancel",{})).status).toBe(200);
    await a.service.settled();
    expect((await post("disconnect",{})).status).toBe(200);
    expect(a.service.status()).toMatchObject({account:null,folder:null,phase:"disconnected"});
    expect(!existsSync(a.profile)||readdirSync(a.profile).length===0).toBe(true);
  });
});
