/** Test-only fs fault injection at deterministic boundaries, invisible to the packaged importer. */
import { beforeEach,afterEach,expect,it,vi } from "vitest";
import * as fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { desktopImport } from "../src/desktop-import.ts";
import { DatabaseSync } from "node:sqlite";
const hooks=vi.hoisted(()=>({afterFileWrite:undefined as ((p:string)=>void)|undefined}));
vi.mock("node:fs",async(importOriginal)=>{
  const real=await importOriginal<typeof import("node:fs")>();
  return {...real,writeFileSync:(...args:Parameters<typeof real.writeFileSync>)=>{
    const result=real.writeFileSync(...args);if(typeof args[0]==="string")hooks.afterFileWrite?.(args[0]);return result;
  }};
});
let root="",src="",dst="";
const NOTE="notes/why-typescript-monorepo.md", golden=fs.readFileSync(new URL("../../../../prototype/tauri-sidecar/test/migration/rc3-classroom.sql",import.meta.url),"utf8");
beforeEach(()=>{
  // The native handoff sends physical paths; Windows runner TEMP may be a DOS short spelling.
  const physicalTemp=fs.realpathSync.native(os.tmpdir());
  root=fs.mkdtempSync(path.join(physicalTemp,"private-transaction-fixture-"));src=path.join(root,"old");dst=path.join(root,"stage");
  fs.cpSync(new URL("../../../fixtures/sample-data/",import.meta.url),src,{recursive:true});fs.mkdirSync(path.join(src,".classroom"));
  const db=new DatabaseSync(path.join(src,".classroom/classroom.sqlite"));try{db.exec(golden);}finally{db.close();}
});
afterEach(()=>{hooks.afterFileWrite=undefined;fs.rmSync(root,{recursive:true,force:true});});
it.each(["same size source mutation","WAL appears during copying","corrupt staged record","inject unexpected staged file"])("rolls back on %s",fault=>{
  const digest=desktopImport({op:"preview",sourcePath:src}).preview.digest;
  const original=fs.readFileSync(path.join(src,NOTE),"utf8");let hit=false;
  hooks.afterFileWrite=p=>{
    if(p!==path.join(dst,NOTE)||hit)return;hit=true;hooks.afterFileWrite=undefined;
    switch(fault){
      case "same size source mutation":fs.writeFileSync(path.join(src,NOTE),original.replace("Chose TypeScript","Using TypeScript"));break;
      case "WAL appears during copying":fs.writeFileSync(path.join(src,".classroom/classroom.sqlite-wal"),"");break;
      case "corrupt staged record":fs.writeFileSync(p,original.replace("Chose TypeScript","Using TypeScript"));break;
      case "inject unexpected staged file":fs.writeFileSync(path.join(dst,"synthetic_extra"),"excluded");break;
    }
  };
  const verdict=fault==="same size source mutation"?"SOURCE_CHANGED":fault==="WAL appears during copying"?"SOURCE_BUSY":"OUTPUT_MISMATCH";
  expect(()=>desktopImport({op:"stage",sourcePath:src,stagePath:dst,expectedDigest:digest,sourceKind:"offline-backup",offlineConfirmed:true})).toThrow(verdict);
  expect(hit).toBe(true);expect(fs.existsSync(dst)).toBe(false);expect(fs.readdirSync(root)).toEqual(["old"]);
  if(fault!=="same size source mutation")expect(fs.readFileSync(path.join(src,NOTE),"utf8")).toBe(original);
  if(fault==="WAL appears during copying")expect(fs.existsSync(path.join(src,".classroom/classroom.sqlite-wal"))).toBe(true);
});
it("rejects over-budget inputs before allocating or copying their contents",()=>{
  fs.truncateSync(path.join(src,".classroom/classroom.sqlite"),256*1024*1024+1);
  expect(()=>desktopImport({op:"preview",sourcePath:src})).toThrow("LIMIT_EXCEEDED");expect(fs.existsSync(dst)).toBe(false);
});
