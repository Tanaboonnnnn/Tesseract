import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Store } from "@tesseract/core";
import { geminiOrigin, startGeminiGateway, GEMINI_INTERNAL_PORT } from "./gateway.ts";

export function geminiControl(store: Store, home = join(homedir(), ".tesseract"), port = GEMINI_INTERNAL_PORT) {
  const workspace = createHash("sha256").update(process.platform === "win32"
    ? realpathSync(store.dataDir).toLowerCase() : realpathSync(store.dataDir)).digest("hex");
  const dir = join(home,"gemini",workspace);
  const settings = join(dir,"funnel.json");
  const db = join(dir,"pairing.json");
  let active: Awaited<ReturnType<typeof startGeminiGateway>> | undefined;
  let issuer: string | undefined;
  let problem: string | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const config = () => {
    try {
      const value = JSON.parse(readFileSync(settings,"utf8")) as { issuer?:unknown };
      return geminiOrigin(value.issuer);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  };
  function save(value: string) {
    const tmp = join(dir,"funnel-"+randomBytes(12).toString("hex")+".tmp");
    try {
      writeFileSync(tmp,JSON.stringify({issuer:value}),{mode:0o600,flag:"wx"});
      renameSync(tmp,settings);
    } finally { rmSync(tmp,{force:true}); }
  }
  function serial<T>(action:()=>Promise<T>) {
    const result = queue.then(action);
    queue = result.catch(()=>{});
    return result;
  }
  async function state() {
    return { on: !!active, url: issuer ? issuer+"/mcp" : undefined, authorized: active ? await active.pairing.canResume() : false, error: problem };
  }
  async function restore() {
    return serial(async ()=>{
      if (active) return;
      try {
        issuer = config();
        if (issuer) active = await startGeminiGateway(store,{issuer,db,port});
        problem = undefined;
      } catch { problem = "Could not restore Gemini MCP. Check the gateway port or disconnect and set up again."; }
    });
  }
  async function pair(input: unknown) {
    const next = geminiOrigin(input);
    return serial(async ()=>{
      const saved = config();
      if ((issuer && issuer !== next) || (saved && saved !== next)) throw Error("Disconnect the existing Gemini URL before changing it.");
      const wasOn = !!active;
      mkdirSync(dir,{recursive:true,mode:0o700});
      if (!active) active = await startGeminiGateway(store,{issuer:next,db,port});
      try {
        // Preparing a new code explicitly revokes any existing authorization.
        await active.pairing.revoke();
        const credential = await active.pairing.arm({manual:true});
        save(next);
        issuer = next;
        problem = undefined;
        return {...await state(), credential};
      } catch (error) {
        if (!wasOn) { await active.close(); active = undefined; }
        throw error;
      }
    });
  }
  async function disconnect() {
    return serial(async ()=>{
      if (active) {
        await active.pairing.revoke();
        await active.close();
        active = undefined;
      }
      rmSync(db,{force:true});
      rmSync(settings,{force:true});
      issuer = problem = undefined;
      return state();
    });
  }
  return {state,restore,pair,disconnect, running:()=>!!active};
}
export type GeminiControl = ReturnType<typeof geminiControl>;
