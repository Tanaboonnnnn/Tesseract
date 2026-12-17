import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store, captureDriveSnapshot } from "@tesseract/core";
import { createApp } from "../src/app.ts";
import { DriveSync } from "../src/drive-sync.ts";
import { DriveProviderError, type DriveProvider } from "../src/drive-provider.ts";
import { sha256 } from "../src/drive-protocol.ts";

const folder={id:"folder-seven",name:"Semester 2"};
const owner={id:"owner-id",email:"example@example.invalid"};
let root:string;
beforeEach(()=>{root=mkdtempSync(join(realpathSync.native(tmpdir()),"tesseract-sync-"));});
afterEach(()=>rmSync(root,{recursive:true,force:true}));
function cloud() {
  const files=new Map<string,{name:string;bytes:Buffer}>();
  const io={read:0,sent:0,listed:0};
  const faults:{list?:()=>Promise<void>;get?:()=>void;afterPut?:(name:string)=>void;put?:(name:string)=>Promise<void>}={};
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
    async put(id,name,bytes){
      expect(id).toBe(folder.id);await faults.put?.(name);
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
    await b.service.choose({id:folder.id});b.service.start();await b.service.settled();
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
    expect(io.listed).toBe(0);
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
