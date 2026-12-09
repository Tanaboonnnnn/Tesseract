// Run after npm ci in app/. Only ephemeral loopback listeners, never run a real Funnel or Google auth.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL("../../../../",import.meta.url));
const home=mkdtempSync(join(tmpdir(),"Tesseract ทดสอบ "));
const temp=join(home,"temp");mkdirSync(temp);
const env={HOME:home,USERPROFILE:home,TMPDIR:temp,TMP:temp,TEMP:temp,PATH:process.env.PATH,
  XDG_CONFIG_HOME:join(home,"config"),APPDATA:join(home,"appdata"),LOCALAPPDATA:join(home,"localappdata"),
  ...(process.platform==="win32"?{SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec}:{}),CI:"1"};
const run=(cwd,args)=>{
  const r=spawnSync(process.execPath,args,{cwd,env,stdio:"inherit",timeout:120000});
  if(r.error) throw r.error;
  if(r.status!==0) throw Error("Protocol regression failed: "+(r.status??r.signal));
};
try {
  run(root,["--test","prototype/tauri-sidecar/test/integration/calendar-loopback.mjs"]);
  run(root,["prototype/tauri-sidecar/test/integration/gemini-pairing.mjs"]);
  const vitest=join(root,"app","node_modules","vitest","vitest.mjs");
  run(join(root,"app","apps","server"),[vitest,"run","test/gemini.test.ts","-t","pairs with Google's redirect shape"]);
  run(join(root,"app","apps","mcp"),[vitest,"run","test/local-http.test.ts","-t","exposes a distinct loopback URL"]);
} finally { rmSync(home,{recursive:true,force:true}); }
