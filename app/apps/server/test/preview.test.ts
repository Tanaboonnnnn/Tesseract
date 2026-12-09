import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { Store } from "@tesseract/core";
import { createApp } from "../src/app.ts";

it("rejects restore preview without an explicit directory and with LAN/desktop options", () => {
  const data = mkdtempSync(join(tmpdir(), "tesseract-preview-test-"));
  const main = resolve(import.meta.dirname, "../src/main.ts");
  try {
    for (const args of [[], ["--data", data, "--lan"], ["--data", data, "--desktop"], ["--data", data, "--allow-host", "example.com"]]) {
      const r = spawnSync(process.execPath, [main, "--restore-preview", "--port", "0", ...args], {
        encoding: "utf8", timeout: 10_000, env: { ...process.env, BRAIN_DATA_DIR: data, HOME: data, USERPROFILE: data },
      });
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/Restore preview requires explicit --data and loopback only/);
    }
  } finally { rmSync(data, { recursive: true, force: true }); }
}, 45_000);


it("lets a recovery preview read but blocks same-origin writes before any mutation", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tesseract-preview-read-only-"));
  const host = "127.0.0.1:4320";
  try {
    const app = createApp(new Store({dataDir, agent:"preview-fixture"}), {
      allowedHosts:[host], remoteAddress:()=>"127.0.0.1", recoveryPreview:true,
    });
    const before = readdirSync(dataDir);
    const headers = {host, origin:"http://"+host, "content-type":"application/json"};
    expect((await app.request("/api/session",{headers})).status).toBe(200);
    expect((await app.request("/api/classroom/published",{headers})).status).toBe(200);
    for (const [method,path] of [
      ["POST","/api/learning"], ["PUT","/api/classroom/resume"],
      ["PATCH","/api/notes/fixture"], ["DELETE","/api/notes/fixture"],
    ] as const) {
      const response=await app.request(path,{method,headers,body:JSON.stringify({title:"must not save"})});
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({error:"FORBIDDEN",message:"Restore preview is read-only"});
    }
    expect(readdirSync(dataDir)).toEqual(before);
  } finally { rmSync(dataDir,{recursive:true,force:true}); }
});
