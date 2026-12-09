import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Store } from "@tesseract/core";
import { geminiFunnel, GeminiSetupError, requireFunnel } from "./funnel.ts";
import { geminiOrigin, startGeminiGateway, GEMINI_INTERNAL_PORT } from "./gateway.ts";

export function geminiControl(store: Store, home = join(homedir(), ".tesseract"), port = GEMINI_INTERNAL_PORT, funnel = geminiFunnel) {
  const workspace = createHash("sha256").update(process.platform === "win32"
    ? realpathSync(store.dataDir).toLowerCase() : realpathSync(store.dataDir)).digest("hex");
  const dir = join(home,"gemini",workspace);
  const settings = join(dir,"funnel.json");
  const db = join(dir,"pairing.json");
  let active: Awaited<ReturnType<typeof startGeminiGateway>> | undefined;
  let issuer: string | undefined;
  let problem: string | undefined;
  let managed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const config = () => {
    try {
      const value = JSON.parse(readFileSync(settings,"utf8")) as { issuer?:unknown; managed?:unknown };
      return {issuer:geminiOrigin(value.issuer),managed:value.managed===true};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  };
  function save(value: string, ownsFunnel = managed) {
    const tmp = join(dir,"funnel-"+randomBytes(12).toString("hex")+".tmp");
    try {
      writeFileSync(tmp,JSON.stringify({issuer:value,managed:ownsFunnel}),{mode:0o600,flag:"wx"});
      renameSync(tmp,settings);
    } finally { rmSync(tmp,{force:true}); }
  }
  function serial<T>(action:()=>Promise<T>) {
    const result = queue.then(action);
    queue = result.catch(()=>{});
    return result;
  }
  async function state() {
    return { on: !!active, url: issuer ? issuer+"/mcp" : undefined, authorized: active ? await active.pairing.canResume() : false, error: problem, legacy: !!issuer && new URL(issuer).port==="8443" };
  }
  async function restore() {
    return serial(async ()=>{
      if (active) return;
      try {
        const saved = config();
        issuer = saved?.issuer;
        managed = saved?.managed??false;
        if (issuer) active = await startGeminiGateway(store,{issuer,db,port});
        problem = undefined;
        if (active && issuer) {
          const route=await funnel.detect(issuer);
          if (route.state!=="configured" || route.url!==issuer+"/mcp") {
            problem="Tailscale Funnel is not confirmed. Choose Open Gemini to reconnect.";
          }
        }
      } catch { problem = "Could not restore Gemini MCP. Check the gateway port or disconnect and set up again."; }
    });
  }
  async function pair(input: unknown) {
    const next = geminiOrigin(input);
    return serial(async ()=>{
      const saved = config();
      if ((issuer && issuer !== next) || (saved && saved.issuer !== next)) throw Error("Disconnect the existing Gemini URL before changing it.");
      managed = saved?.managed??managed;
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
  async function enable() {
    return serial(async ()=>{
      const found = requireFunnel(await funnel.detect());
      const next = geminiOrigin(found.url);
      const saved = config();
      if ((issuer && issuer!==next) || (saved && saved.issuer!==next)) {
        throw new GeminiSetupError("Disconnect the saved Gemini address before connecting a different Tailscale address.");
      }
      mkdirSync(dir,{recursive:true,mode:0o700});
      // Bind the authenticated listener first. Never publish an occupied loopback port.
      if (!active) active = await startGeminiGateway(store,{issuer:next,db,port});
      issuer = next;
      managed = saved?.managed??false;
      if (found.state==="partial" && !managed) throw new GeminiSetupError("Gemini routes are only partly configured and are not managed by this workspace. Nothing was overwritten.");
      if (found.state==="free" || found.state==="partial") {
        save(next,true);
        managed = true;
        try { await funnel.open(found.url); }
        catch (error) {
          problem = error instanceof GeminiSetupError ? error.message : "Tailscale could not confirm Funnel is on. Try again.";
          return state();
        }
      } else {
        save(next,managed);
      }
      problem = undefined;
      if (await active.pairing.canResume()) return state();
      const credential = await active.pairing.arm({manual:true});
      return {...await state(),credential};
    });
  }
  async function disconnect() {
    return serial(async ()=>{
      if (active) await active.pairing.revoke();
      let saved: ReturnType<typeof config>;
      try { saved=config(); } catch { if (issuer) saved={issuer,managed}; }
      // All profiles use the same loopback port. A stale managed flag or an
      // identical proxy URL does not prove that this process owns the listener.
      const leftRoute = saved?.managed && (!active || saved.issuer !== issuer);
      if (saved?.managed && !leftRoute) {
        const expected=saved.issuer+"/mcp";
        const found=await funnel.detect(saved.issuer);
        // Do not remove a route that has been taken over by something else.
        if (found.state!=="conflict") await funnel.close(expected);
      }
      if (active) {
        await active.close();
        active = undefined;
      }
      rmSync(db,{force:true});
      rmSync(settings,{force:true});
      issuer = undefined;
      problem = leftRoute ? "Local pairing was cleared. The existing Tailscale route was left unchanged because this session did not own the gateway." : undefined;
      managed = false;
      return state();
    });
  }
  return {state,restore,pair,enable,disconnect, running:()=>!!active};
}
export type GeminiControl = ReturnType<typeof geminiControl>;
