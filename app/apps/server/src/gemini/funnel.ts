import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { GEMINI_INTERNAL_PORT, geminiOrigin } from "./gateway.ts";

const exec = promisify(execFile);
const port = "8443";
const target = "http://127.0.0.1:"+GEMINI_INTERNAL_PORT;
export type FunnelInfo =
  | { state:"not-installed"|"not-connected"|"unavailable" }
  | { state:"free"|"conflict"|"configured"; url:string };

function record(x: unknown):Record<string,unknown> {
  if (x && typeof x === "object" && !Array.isArray(x)) return x as Record<string,unknown>;
  if (x === undefined || x === null) return {};
  throw Error("Unexpected Tailscale status");
}
export function inspectFunnel(status: unknown, config: unknown): FunnelInfo {
  const node = record(status);
  const self = record(node.Self);
  if (node.BackendState !== "Running" || typeof self.DNSName !== "string") return {state:"not-connected"};
  const url = geminiOrigin("https://"+self.DNSName.replace(/\.$/,"")+":"+port);
  const host = new URL(url).host;
  const cfg = record(config);
  const web = record(cfg.Web), tcp = record(cfg.TCP), allow = record(cfg.AllowFunnel);
  // A foreground or named Tailscale service must never be overwritten by this app.
  const nested = [...Object.values(record(cfg.Foreground)),...Object.values(record(cfg.Services))];
  const occupiesPort = (v: unknown):boolean => {
    const c = record(v), matches = (name:string)=>name.endsWith(":"+port);
    return Object.hasOwn(record(c.TCP),port) || Object.keys(record(c.Web)).some(matches) ||
      Object.entries(record(c.AllowFunnel)).some(([k,on])=>matches(k)&&on===true) ||
      [...Object.values(record(c.Foreground)),...Object.values(record(c.Services))].some(occupiesPort);
  };
  const handlers = record(record(web[host]).Handlers);
  const ours = Object.keys(handlers).length === 1 &&
    record(handlers["/"]).Proxy === target && allow[host] === true && record(tcp[port]).HTTPS === true &&
    Object.keys(web).filter(name=>name.endsWith(":"+port)).length === 1 && !nested.some(occupiesPort);
  return {url:url+"/mcp",state:ours?"configured":occupiesPort(cfg)?"conflict":"free"};
}

function tailscaleBinary():string {
  const windows = process.platform === "win32";
  const installed = windows ? join(process.env.ProgramFiles ?? "C:\\Program Files","Tailscale","tailscale.exe") : "";
  return windows ? (existsSync(installed)?installed:"tailscale.exe") : "tailscale";
}

export async function detectFunnel():Promise<FunnelInfo> {
  const binary = tailscaleBinary();
  const run = async (args:string[]) => JSON.parse((await exec(binary,args,{shell:false,windowsHide:true,timeout:4500,maxBuffer:1024*1024})).stdout);
  try {
    const status = await run(["status","--json"]);
    if (record(status).BackendState !== "Running") return {state:"not-connected"};
    const config = await run(["funnel","status","--json"]);
    return inspectFunnel(status,config);
  } catch (error) {
    return {state:(error as NodeJS.ErrnoException).code==="ENOENT"?"not-installed":"unavailable"};
  }
}

export class GeminiSetupError extends Error {}

export function requireFunnel(info:FunnelInfo):Extract<FunnelInfo,{url:string}> {
  switch (info.state) {
    case "configured": case "free": return info;
    case "not-installed": throw new GeminiSetupError("Install Tailscale on this computer, then try again.");
    case "not-connected": throw new GeminiSetupError("Sign in to Tailscale on this computer, then try again.");
    case "conflict": throw new GeminiSetupError("Port 8443 is already used by another Tailscale route. Nothing was changed.");
    case "unavailable": throw new GeminiSetupError("Could not check Tailscale safely. Open Tailscale and try again.");
  }
}

const funnelArgs = ["funnel","--bg","--https="+port,target];
async function change(expected:string, enable:boolean):Promise<void> {
  const check = requireFunnel(await detectFunnel());
  if (check.url !== expected) throw new GeminiSetupError("This Tailscale address changed. Nothing was changed.");
  if (check.state === (enable?"configured":"free")) return;
  try {
    await exec(tailscaleBinary(),enable?funnelArgs:[...funnelArgs,"off"],{
      shell:false,windowsHide:true,timeout:9500,maxBuffer:1024*1024,
    });
  } catch {
    // Trust the resulting configuration, not exit status alone.
  }
  const result = await detectFunnel();
  if (result.state === (enable?"configured":"free") && "url" in result && result.url === expected) return;
  throw new GeminiSetupError(enable
    ? "Tailscale could not confirm Funnel is on. Check Funnel permissions in Tailscale, then retry."
    : "Tailscale could not confirm Funnel is off. Reconnect Tailscale and retry Disconnect.");
}

export const geminiFunnel = {
  detect:detectFunnel,
  open:(url:string)=>change(url,true),
  close:(url:string)=>change(url,false),
};
