import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { Button, ErrorNote } from "./ui.tsx";

const command = "tailscale funnel --bg --https=8443 http://127.0.0.1:43821";
const fieldClass = "block w-full rounded border border-[var(--line)] bg-[var(--panel-solid)] p-2";
export function GeminiAccess() {
  const status = useQuery({queryKey:["gemini"],queryFn:api.gemini,retry:false,refetchInterval:5000});
  const qc = useQueryClient();
  const [url,setUrl] = useState("");
  const [credentials,setCredentials] = useState<{client:string;secret:string;pin:string}>();
  const [copied,setCopied] = useState("");
  const control = useMutation({mutationFn:async (action:"pair"|"disconnect"|"retry"|"enable")=>{
    const result = await api.geminiSwitch(action,status.data?.available && status.data.url ? status.data.url : url.trim());
    if (!result.available) return result;
    const {credential,...safe} = result;
    setCredentials(credential);
    return safe;
  },onSuccess:(value)=>qc.setQueryData(["gemini"],value)});
  const detect = useMutation({mutationFn:api.geminiFunnel,onSuccess:(found)=>{if(found.url&&found.state!=="conflict")setUrl(found.url);}});
  async function copy(value: string,label: string) {
    try { await navigator.clipboard.writeText(value);setCopied(label+" copied."); }
    catch { setCopied("Could not copy. Select and copy the field directly."); }
  }
  if (status.isPending) return <p role="status" className="text-sm muted">Checking Gemini…</p>;
  if (status.isError) return <ErrorNote error={status.error}/>;
  if (!status.data?.available) return <p className="text-sm muted">Available only in Settings on the main computer.</p>;
  const data = status.data;
  const pair = () => {
    if (data.authorized && !window.confirm("Replace the current Gemini authorization? Its existing tokens will stop working.")) return;
    setCredentials(undefined);setCopied("");control.mutate("pair");
  };
  return <div className="space-y-3 text-sm">
    <p className="muted">Gemini uses a separate, OAuth-protected HTTPS gateway. Local MCP and OpenAI Tunnel are unchanged. Gemini can use remote reads, limited edits and Classroom drafts, but cannot publish.</p>
    <p role="status" className="font-medium">{data.error?"Gemini needs attention":data.authorized?"Authorized":data.on?"Gateway running · awaiting Gemini authorization":"Gateway off"}</p>
    <div className="flex flex-wrap items-center gap-2">
      {(!data.on||data.error)&&<Button onClick={()=>{setCopied("");control.mutate("enable");}} disabled={control.isPending}>
        {control.isPending?"Opening Gemini…":"Open Gemini"}
      </Button>}
      <a className="underline" href="https://gemini.google.com/customize/connectors" target="_blank" rel="noreferrer">Open Gemini connected apps</a>
    </div>
    {(!data.on||data.error)&&<p className="text-xs muted">Open Gemini enables public HTTPS on port 8443 for the OAuth-protected gateway. It leaves other routes alone. The first connection still needs approval in Gemini.</p>}
    <details><summary className="cursor-pointer muted">Manual setup and diagnostics</summary>
    <div className="space-y-3 pt-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button onClick={()=>detect.mutate()} disabled={detect.isPending}>Check Tailscale on this PC</Button>
      {detect.data&&<span role="status">{{
        "not-installed":"Tailscale was not found.",
        "not-connected":"Tailscale is not connected.",
        unavailable:"Could not check automatically. Use tailscale funnel status.",
        configured:"Dedicated Funnel route found. This does not verify public reachability.",
        free:"Port 8443 is free. Run the Funnel command once.",
        conflict:"Port 8443 is already in use. Do not replace the existing route.",
      }[detect.data.state]}</span>}
    </div>
    <p className="text-xs muted">Use this command only when port 8443 is free. Never point Funnel at Local MCP or the web UI.</p>
    <div className="flex flex-wrap items-center gap-2">
      <code className="select-all break-all">{command}</code>
      <Button disabled={detect.data?.state==="conflict"} onClick={()=>void copy(command,"Funnel command")}>Copy command</Button>
    </div>
    <label className="block">Funnel URL on port 8443
      <input className={fieldClass} placeholder="https://device.tailnet.ts.net:8443" value={data.url??url} readOnly={!!data.url} onChange={e=>setUrl(e.target.value)} onFocus={e=>e.target.select()}/>
    </label>
    </div></details>
    <div className="flex flex-wrap gap-2">
      {((data.on&&!data.error)||(!data.on&&url))&&<Button onClick={pair} disabled={control.isPending||(!data.url&&!url.trim())}>{data.authorized?"Replace pairing":"Get a new pairing code"}</Button>}
      {data.url&&<Button onClick={()=>void copy(data.url!,"MCP URL")}>Copy MCP URL</Button>}
      {(data.on||data.url||data.error)&&<Button disabled={control.isPending} onClick={()=>{setCredentials(undefined);setCopied("");control.mutate("disconnect");}}>Disconnect Gemini</Button>}
    </div>
    {credentials&&!data.authorized&&!data.error&&<div className="space-y-2">
      <p className="muted">In Gemini, add a custom app using the MCP URL and the Client ID and Secret below. Enter the pairing code in the Tesseract approval page within five minutes, then choose Continue to Gemini.</p>
      {([["Client ID",credentials.client],["Client Secret",credentials.secret],["Pairing code",credentials.pin]] as const).map(([label,value])=><div key={label} className="flex items-end gap-2"><label className="min-w-0 flex-1">{label}<input readOnly type="password" className={fieldClass} value={value} onFocus={e=>e.target.select()}/></label><Button onClick={()=>void copy(value,label)}>Copy</Button></div>)}
      <Button onClick={()=>{setCredentials(undefined);setCopied("");}}>Hide credentials</Button>
    </div>}
    {data.error&&<p role="alert">{data.error}</p>}
    {copied&&<p role="status" className="text-xs muted">{copied}</p>}
    <ErrorNote error={control.error}/>
  </div>;
}
