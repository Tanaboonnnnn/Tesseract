import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { describe,expect,it } from "vitest";
import { checkedWorkspaceRoot } from "../src/desktop-import.ts";
import { resumeDriveApply } from "../src/drive-apply.ts";
import { captureDriveSnapshotSync,stageDriveSnapshot } from "../src/drive-snapshot.ts";
import { checkedDriveRecoverySibling, checkedDriveWorkspaceRoot, driveLocalPathSpelling } from "../src/drive-workspace-path.ts";

const v="\\\\?\\";
describe("Windows Drive filesystem namespace, not account identity or desktop import",()=>{
  it("reproduces released Windows spelling chain with Node win32.resolve",()=>{
    const dos=String.raw`C:\Users\Example\AppData\Local\Tesseract Desktop Candidate Data\workspace`;
    const launch=v+dos;
    const existing=path.win32.resolve(path.win32.resolve(launch));
    expect(existing).toBe(launch); // Store resolve + DriveSync resolve
    // Exact v1.0.2 local shape clauses, with Node's Windows path APIs on any host.
    // This rejects before filesystem access, mapping INVALID_PATH -> local-path.
    const oldWinGuard=(s:string)=>typeof s==="string"&&s.length>0&&s.length<=4096&&!/[\x00-\x1f]/.test(s)&&path.win32.isAbsolute(s)&&
      !s.split(/[\\/]/).some(p=>p===".."||p===".")&&!/^[/\\]{2}/.test(s)&&
      /^[a-z]:[\\/]/i.test(s)&&!s.slice(2).includes(":");
    expect(oldWinGuard(existing)).toBe(false);
    expect(oldWinGuard(driveLocalPathSpelling(existing,"win32"))).toBe(true);
    expect(driveLocalPathSpelling(existing,"win32")).toBe(dos);
    expect(driveLocalPathSpelling(dos,"win32")).toBe(dos);
    expect(driveLocalPathSpelling(existing,"linux")).toBe(existing);
  });
  it("refuses every unsafe verbatim family or DOS ambiguity without probing it",()=>{
    for (const tail of ["UNC\\host\\share\\workspace","GLOBALROOT\\Device\\HarddiskVolume1\\workspace",
      "Volume{01234567-89AB-CDEF-0123-456789ABCDEF}\\workspace", "C:workspace", "C:\\",
      "C:\\real\\..\\secret","C:\\real\\.\\secret", "C:\\real/aliased",
      "C:\\folder.\\workspace","C:\\folder \\workspace","C:\\real\\NUL.txt",
      "C:\\real\\secret:ADS","C:\\real\\\\workspace","C:\\real\\workspace\\"]) {
      expect(()=>driveLocalPathSpelling(v+tail,"win32")).toThrowError(expect.objectContaining({code:"INVALID_PATH"}));
    }
    // Common UNC/device paths are NOT converted into allowed DOS roots.
    for (const raw of [String.raw`\\server\share\workspace`,String.raw`\\.\C:\workspace`])
      expect(driveLocalPathSpelling(raw,"win32")).toBe(raw);
  });
  it.skipIf(process.platform!=="win32")("uses the same real directory and snapshots without modifying the source, on Windows",async()=>{
    const owner=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),"tess-drive-dos-proof-"));
    try {
      const actual=path.join(owner,"workspace ไทย");
      fs.mkdirSync(actual);
      const prefixed=path.win32.toNamespacedPath(actual);
      expect(prefixed).not.toBe(actual);
      const before=fs.readdirSync(actual);
      expect(()=>checkedWorkspaceRoot(prefixed)).toThrowError(expect.objectContaining({code:"INVALID_PATH"}));
      expect(checkedDriveWorkspaceRoot(prefixed)).toBe(checkedWorkspaceRoot(actual));
      const captured=captureDriveSnapshotSync(prefixed);
      expect(captured).toEqual(captureDriveSnapshotSync(actual));
      const shadow=await stageDriveSnapshot(prefixed,captured);
      expect(path.dirname(shadow.path)).toBe(owner);
      expect(checkedDriveRecoverySibling(prefixed,shadow.path)).toBe(shadow.path);
      expect(checkedDriveRecoverySibling(prefixed,path.win32.toNamespacedPath(shadow.path))).toBe(shadow.path);
      expect(()=>checkedDriveRecoverySibling(prefixed,path.join(owner,"missing"))).toThrow();
      expect(fs.readdirSync(actual)).toEqual(before);
      resumeDriveApply(prefixed); // no pending journal, no mutation
      expect(fs.readdirSync(actual)).toEqual(before);
      // Identity/path proof still refuses a redirected alias.
      const junction=path.join(owner,"reparse");
      fs.symlinkSync(actual,junction,"junction");
      expect(()=>checkedDriveWorkspaceRoot(path.win32.toNamespacedPath(junction))).toThrow();
      const backupJunction=path.join(owner,"tesseract-drive-recovery-symlink");
      fs.symlinkSync(shadow.path,backupJunction,"junction");
      expect(()=>checkedDriveRecoverySibling(prefixed,backupJunction)).toThrow();
    } finally { fs.rmSync(owner,{recursive:true,force:true}); }
  });
});
