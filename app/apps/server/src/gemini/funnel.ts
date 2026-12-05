import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { GEMINI_HTTPS_PATH, GEMINI_INTERNAL_PORT, geminiOrigin } from "./gateway.ts";

const exec = promisify(execFile);
const target = "http://127.0.0.1:"+GEMINI_INTERNAL_PORT;
const prm="/.well-known/oauth-protected-resource", as="/.well-known/oauth-authorization-server";
const sharedRoutes:Readonly<Record<string,string>>=Object.freeze({
  [GEMINI_HTTPS_PATH]:target,
  [prm+GEMINI_HTTPS_PATH+"/mcp"]:target+prm+"/mcp",
  [as+GEMINI_HTTPS_PATH]:target+as,
});
export type FunnelMode = "shared"|"legacy";
export type FunnelInfo =
  | { state:"not-installed"|"not-connected"|"unavailable" }
  | { state:"free"|"conflict"|"configured"|"partial"; url:string; present?:string[] };
const modeOf=(url:string|undefined):FunnelMode=>url && new URL(geminiOrigin(url)).port==="8443"?"legacy":"shared";
function record(x: unknown):Record<string,unknown> {
  if (x && typeof x==="object" && !Array.isArray(x)) return x as Record<string,unknown>;
  if (x===undefined || x===null) return {};
  throw Error("Unexpected Tailscale status");
}
function routes(mode:FunnelMode):Readonly<Record<string,string>> { return mode==="legacy"?{"/":target}:sharedRoutes; }
export function inspectFunnel(status:unknown,config:unknown,mode:FunnelMode="shared"):FunnelInfo {
  const node=record(status), self=record(node.Self);
  if (node.BackendState!=="Running" || typeof self.DNSName!=="string") return {state:"not-connected"};
  const port=mode==="legacy"?"8443":"443";
  const name=self.DNSName.replace(/\.$/,"");
  const url=geminiOrigin("https://"+name+(mode==="legacy"?":8443":GEMINI_HTTPS_PATH))+"/mcp";
  const host=name+":"+port, cfg=record(config);
  const web=record(cfg.Web), tcp=record(cfg.TCP), allow=record(cfg.AllowFunnel);
  const matches=(n:string)=>n.endsWith(":"+port);
  const occupiesPort=(v:unknown):boolean=>{
    const t=record(v);
    return Object.hasOwn(record(t.TCP),port) || Object.keys(record(t.Web)).some(matches) ||
      Object.entries(record(t.AllowFunnel)).some(([k,on])=>matches(k)&&on===true) ||
      [...Object.values(record(t.Foreground)),...Object.values(record(t.Services))].some(occupiesPort);
  };
  const conflict: FunnelInfo={state:"conflict",url};
  const nested=[...Object.values(record(cfg.Foreground)),...Object.values(record(cfg.Services))];
  if(nested.some(occupiesPort) || Object.keys(web).some(x=>matches(x)&&x!==host) ||
      Object.entries(allow).some(([x,on])=>matches(x)&&x!==host&&on===true)) return conflict;
  const occupied=occupiesPort(cfg);
  // Never convert an existing private Serve or TCP service into a public one.
  if(occupied && (record(tcp[port]).HTTPS!==true || allow[host]!==true || !Object.hasOwn(web,host))) return conflict;
  const handlers=record(record(web[host]).Handlers);
  const desired=routes(mode);
  const present:string[]=[];
  for (const [mount,h] of Object.entries(handlers)) {
    if(Object.hasOwn(desired,mount)) {
      const entry=record(h);
      if(entry.Proxy!==desired[mount] || Object.keys(entry).length!==1) return conflict;
      present.push(mount);
    } else if (mode==="legacy" || Object.keys(desired).some(p=>mount.startsWith(p+"/") || (mount!=="/" && p.startsWith(mount.replace(/\/$/,"")+"/")))) {
      return conflict;
    }
  }
  const state=present.length===Object.keys(desired).length?"configured":present.length?"partial":"free";
  return {state,url,...(mode==="shared"?{present}:{})};
}
function tailscaleBinary():string {
  const windows=process.platform==="win32";
  const installed=windows?join(process.env.ProgramFiles??"C:\\Program Files","Tailscale","tailscale.exe"):"";
  return windows?(existsSync(installed)?installed:"tailscale.exe"):"tailscale";
}
type Run = (args:string[])=>Promise<string>;
const runCli:Run=async args=>(await exec(tailscaleBinary(),args,{
  shell:false,windowsHide:true,timeout:9500,maxBuffer:1024*1024,
})).stdout;
export class GeminiSetupError extends Error {}
export function requireFunnel(info:FunnelInfo):Extract<FunnelInfo,{url:string}> {
  switch(info.state) {
    case "configured": case "free": case "partial": return info;
    case "not-installed": throw new GeminiSetupError("Install Tailscale on this computer, then try again.");
    case "not-connected": throw new GeminiSetupError("Sign in to Tailscale on this computer, then try again.");
    case "conflict": throw new GeminiSetupError("The Gemini paths overlap another route or HTTPS is private. Existing routes were not changed.");
    case "unavailable": throw new GeminiSetupError("Could not check Tailscale safely. Open Tailscale and try again.");
  }
}
export function makeGeminiFunnel(run:Run=runCli) {
  async function detect(issuer?:string):Promise<FunnelInfo> {
    try {
      const status=JSON.parse(await run(["status","--json"]));
      if(record(status).BackendState!=="Running") return {state:"not-connected"};
      return inspectFunnel(status,JSON.parse(await run(["funnel","status","--json"])),modeOf(issuer));
    } catch(error) {
      return {state:(error as NodeJS.ErrnoException).code==="ENOENT"?"not-installed":"unavailable"};
    }
  }
  async function change(expected:string,enable:boolean):Promise<void> {
    const mode=modeOf(expected);
    const mounts=Object.entries(routes(mode));
    // Publish discovery first; remove MCP first on disconnect.
    if(enable && mode==="shared") mounts.push(mounts.shift()!);
    const port=mode==="legacy"?"8443":"443";
    const refreshed=async()=>{
      const result=requireFunnel(await detect(expected));
      if(result.url!==expected) throw new GeminiSetupError("The Tailscale name changed. No other route was changed.");
      return result;
    };
    const has=(s:Extract<FunnelInfo,{url:string}>,mount:string)=>s.state==="configured" || !!s.present?.includes(mount);
    for(const [mount,backend] of mounts){
      const before=await refreshed();
      if(has(before,mount)===enable) continue;
      const args=["funnel","--bg","--https="+port];
      if(mode==="shared") args.push("--set-path="+mount);
      args.push(backend);
      if(!enable) args.push("off");
      try{await run(args);}catch{/* Verify actual state instead of trusting CLI exit status. */}
      if(has(await refreshed(),mount)!==enable) throw new GeminiSetupError(enable
        ?"Tailscale could not confirm this Gemini path. Check Funnel access and retry."
        :"Tailscale could not confirm removal of this Gemini path. Retry Disconnect.");
    }
    const after=await refreshed();
    if(after.state!==(enable?"configured":"free")) throw new GeminiSetupError("Gemini route verification did not finish; retry from Settings.");
  }
  return {detect,open:(url:string)=>change(url,true),close:(url:string)=>change(url,false)};
}
export const geminiFunnel=makeGeminiFunnel();
export const detectFunnel=geminiFunnel.detect;
