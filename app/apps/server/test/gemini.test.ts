import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createServer as createMcp } from "@tesseract/mcp";
import { Store } from "@tesseract/core";
import { expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { geminiControl } from "../src/gemini/control.ts";
import { inspectFunnel } from "../src/gemini/funnel.ts";
import { geminiOrigin, startGeminiGateway } from "../src/gemini/gateway.ts";
import { localMcpControl } from "../src/local-mcp.ts";

const issuer = "https://desk.example-tail.ts.net:8443";
const redirect = "https://oauth-redirect.googleusercontent.com/a/test-app";
const form = (x: Record<string,string>, headers: Record<string,string> = {}) =>
  ({method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",...headers},body:new URLSearchParams(x)});
const rpc = (method: string, token?: string, params?: unknown) => ({
  method:"POST", headers: {Accept:"application/json, text/event-stream","Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{})},
  body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),
});

it("restricts the Tailscale public origin to a dedicated HTTPS port", ()=>{
  expect(geminiOrigin(issuer+"/mcp")).toBe(issuer);
  for (const v of ["http://desk.example-tail.ts.net:8443","https://desk.example-tail.ts.net","https://desk.example-tail.ts.net.evil.test:8443",
    issuer+"/api","https://aaa:bbb@desk.example-tail.ts.net:8443",issuer+"?x=1",issuer+"#x",null]) expect(()=>geminiOrigin(v)).toThrow();
});

it("pairs with Google's redirect shape, restricts remote MCP, refreshes after restart, and revokes", async ()=>{
  const dir = mkdtempSync(join(tmpdir(),"tesseract-gemini-"));
  const store = new Store({dataDir:dir,agent:"test-gemini"});
  const db = join(dir,"pairing.json");
  let gateway = await startGeminiGateway(store,{issuer,db,port:0});
  let base = "http://127.0.0.1:"+gateway.port;
  const auth = (path:string, opts?:RequestInit) => fetch(base+path,opts);
  try {
    const unsigned = await auth("/mcp",rpc("tools/list"));
    expect(unsigned.status).toBe(401);
    expect(unsigned.headers.get("www-authenticate")).toContain(issuer+"/.well-known/oauth-protected-resource/mcp");
    expect(await (await auth("/.well-known/oauth-protected-resource/mcp")).json()).toMatchObject({resource:issuer+"/mcp",authorization_servers:[issuer]});
    expect(await (await auth("/.well-known/oauth-authorization-server")).json()).toMatchObject({issuer,token_endpoint:issuer+"/token",code_challenge_methods_supported:["S256"]});
    expect((await auth("/api/session")).status).toBe(404);
    expect((await auth("/register",{method:"POST"})).status).toBe(404);
    const credentials = await gateway.pairing.arm({manual:true});
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const request = {response_type:"code",client_id:credentials.client,redirect_uri:redirect,code_challenge:challenge,code_challenge_method:"S256",state:"synthetic-state",resource:issuer+"/mcp"};
    const authorize = (fields:Record<string,string>)=>auth("/authorize?"+new URLSearchParams(fields));
    expect((await authorize({...request,redirect_uri:redirect.replace("googleusercontent.com","googleusercontent.com.evil.test")})).status).toBe(400);
    expect((await authorize({...request,resource:issuer+"/other"})).status).toBe(400);
    const start = await authorize(request);
    expect(start.status).toBe(200);
    const html = await start.text();
    const confirmation = /name="confirmation" value="([^"]+)"/.exec(html)?.[1];
    expect(confirmation).toBeTruthy();
    expect((await auth("/authorize",form({...request,pin:credentials.pin,confirmation:confirmation!},{Origin:"https://evil.test"}))).status).toBe(403);
    expect((await auth("/authorize",form({...request,pin:credentials.pin,confirmation:confirmation!,state:"tampered"}))).status).toBe(400);
    expect((await auth("/authorize",form({...request,pin:"AAAA-AAAA-AAAA",confirmation:confirmation!}))).status).toBe(400);
    const accept = await auth("/authorize",form({...request,pin:credentials.pin,confirmation:confirmation!},{Origin:issuer}));
    expect(accept.status).toBe(200);
    const code = /[?&]code=([A-Za-z0-9_-]+)/.exec(await accept.text())?.[1];
    expect(code).toBeTruthy();
    const clientAuth = {Authorization:"Basic "+Buffer.from(credentials.client+":"+credentials.secret).toString("base64")};
    const exchange = {grant_type:"authorization_code",code:code!,code_verifier:verifier,redirect_uri:redirect};
    expect((await auth("/token",form({...exchange,code_verifier:"x".repeat(43)},clientAuth))).status).toBe(400);
    const tokenRes = await auth("/token",form(exchange,clientAuth));
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json();
    expect((await auth("/token",form(exchange,clientAuth))).status).toBe(400);
    expect(await gateway.pairing.canResume()).toBe(true);
    const disk = readFileSync(db,"utf8");
    for (const secret of [credentials.pin,credentials.secret,tokens.access_token,tokens.refresh_token,code]) expect(disk).not.toContain(secret);
    const welcome = await auth("/mcp",rpc("initialize",tokens.access_token,{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"Synthetic Gemini",version:"1"}}));
    expect((await welcome.json()).result.serverInfo.name).toBe("tesseract");
    const list = await auth("/mcp",rpc("tools/list",tokens.access_token));
    const tools = (await list.json()).result.tools.map((x:{name:string})=>x.name);
    expect(tools).toEqual(expect.arrayContaining(["get_overview","classroom_format","submit_course_draft","get_draft_status"]));
    const reference = createMcp(store,{profile:"remote"});
    const client = new Client({name:"OpenAI profile comparison",version:"1"});
    const [clientLink,serverLink] = InMemoryTransport.createLinkedPair();
    try {
      await reference.connect(serverLink);
      await client.connect(clientLink);
      const expected = (await client.listTools()).tools.map(tool=>tool.name).sort();
      expect([...tools].sort()).toEqual(expected);
    } finally { await client.close(); await reference.close(); }
    for(const blocked of ["create_course","publish_course","sync_calendar","delete_task","exec_command"]) expect(tools).not.toContain(blocked);
    expect((await auth("/mcp",rpc("tools/call",tokens.access_token,{name:"get_overview",arguments:{}}))).status).toBe(200);
    const call = async (name:string, args:unknown) => {
      const response = await auth("/mcp",rpc("tools/call",tokens.access_token,{name,arguments:args}));
      const message = (await response.json()).result;
      expect(message?.isError).not.toBe(true);
      return JSON.parse(message.content[0].text);
    };
    const {example} = await call("classroom_format",{});
    await call("submit_course_draft",{request_id:"gemini-synthetic-test",bundle:example});
    expect(await call("get_draft_status",{request_id:"gemini-synthetic-test"})).toMatchObject({status:"staged"});
    const read = rpc("tools/list",tokens.access_token);
    expect((await auth("/mcp",{...read,headers:{...read.headers,Origin:issuer}})).status).toBe(403);

    const oldPort = gateway.port;
    await gateway.close();
    gateway = await startGeminiGateway(store,{issuer,db,port:oldPort});
    base = "http://127.0.0.1:"+gateway.port;
    expect(await gateway.pairing.canResume()).toBe(true);
    const refresh = {grant_type:"refresh_token",refresh_token:tokens.refresh_token};
    const result = await auth("/token",form(refresh,clientAuth));
    expect(result.status).toBe(200);
    const rotated = await result.json();
    expect((await auth("/token",form(refresh,clientAuth))).status).toBe(400);
    expect((await auth("/mcp",rpc("tools/list",tokens.access_token))).status).toBe(401);
    expect((await auth("/mcp",rpc("tools/list",rotated.access_token))).status).toBe(200);
    await gateway.pairing.revoke();
    expect((await auth("/mcp",rpc("tools/list",rotated.access_token))).status).toBe(401);
  } finally { await gateway.close(); rmSync(dir,{recursive:true,force:true}); }
});

it("keeps host-only settings separate from Local MCP and a workspace copy",async ()=>{
  const home = mkdtempSync(join(tmpdir(),"tesseract-gemini-settings-"));
  for (const name of ["data","copy"]) mkdirSync(join(home,name));
  const store = new Store({dataDir:join(home,"data"),agent:"test-gemini"});
  const gemini = geminiControl(store,home,0);
  const localMcp = localMcpControl(store);
  const host = "localhost:4320";
  const local = createApp(store,{allowedHosts:[host],gemini,localMcp,remoteAddress:()=>"127.0.0.1"});
  const phone = createApp(store,{allowedHosts:[host],gemini,localMcp,remoteAddress:()=>"192.168.0.9"});
  const post = (origin: string) => ({method:"POST",headers:{Host:host,Origin:origin,"Content-Type":"application/json"},body:JSON.stringify({url:issuer})});
  try {
    expect((await phone.request("http://"+host+"/api/gemini/pair",post("http://"+host))).status).toBe(403);
    expect((await local.request("http://"+host+"/api/gemini/pair",post("https://evil.test"))).status).toBe(403);
    const start = await localMcp.start("link");
    expect(start?.on).toBe(true);
    const res = await local.request("http://"+host+"/api/gemini/pair",post("http://"+host));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({on:true,url:issuer+"/mcp",credential:{pin:expect.any(String),secret:expect.any(String)}});
    expect(await gemini.state()).not.toHaveProperty("credential");
    const other = geminiControl(new Store({dataDir:join(home,"copy"),agent:"test-copy"}),home,0);
    await other.restore();
    expect(await other.state()).toMatchObject({on:false,authorized:false});
    await expect(gemini.pair("https://other.example-tail.ts.net:8443")).rejects.toThrow("Disconnect");
    await gemini.disconnect();
    expect(await gemini.state()).toMatchObject({on:false,authorized:false});
    expect(localMcp.state().on).toBe(true);
  } finally { await gemini.disconnect(); await localMcp.close(); rmSync(home,{recursive:true,force:true}); }
});

it("detects an exact Tesseract Funnel separately from an occupied or private port",()=>{
  const status={BackendState:"Running",Self:{DNSName:"desk.example-tail.ts.net."}};
  expect(inspectFunnel({BackendState:"NeedsLogin"},{})).toEqual({state:"not-connected"});
  expect(inspectFunnel(status,null)).toEqual({state:"free",url:issuer+"/mcp"});
  const host="desk.example-tail.ts.net:8443";
  const route={TCP:{"8443":{HTTPS:true}},Web:{[host]:{Handlers:{"/":{Proxy:"http://127.0.0.1:43821"}}}}};
  expect(inspectFunnel(status,route).state).toBe("conflict");
  const exact={...route,AllowFunnel:{[host]:true}};
  expect(inspectFunnel(status,exact).state).toBe("configured");
  expect(inspectFunnel(status,{...exact,Web:{[host]:{Handlers:{"/":{Proxy:"http://127.0.0.1:4320"}}}}}).state).toBe("conflict");
  expect(inspectFunnel(status,{Foreground:{id:route}}).state).toBe("conflict");
  expect(inspectFunnel(status,{TCP:{"443":{HTTPS:true}}}).state).toBe("free");
});

it("opens a dedicated route only from the local Settings button and removes only routes it creates", async ()=>{
  const home = mkdtempSync(join(tmpdir(),"tesseract-gemini-button-"));
  const data = join(home,"data");
  mkdirSync(data);
  const store = new Store({dataDir:data,agent:"test-gemini-button"});
  const url = issuer+"/mcp";
  let route: "configured"|"free"|"conflict" = "conflict";
  const calls:string[]=[];
  const gemini=geminiControl(store,home,0,{
    detect:async ()=>({state:route,url}),
    open:async (target)=>{
      expect(target).toBe(url);
      expect(gemini.running()).toBe(true);
      expect(route).toBe("free");
      calls.push("open"); route="configured";
    },
    close:async (target)=>{
      expect(target).toBe(url);
      calls.push("close"); route="free";
    },
  });
  const host="localhost:4320";
  const local=createApp(store,{allowedHosts:[host],gemini,remoteAddress:()=>"127.0.0.1"});
  const lan=createApp(store,{allowedHosts:[host],gemini,remoteAddress:()=>"192.168.0.10"});
  const post=(origin="http://"+host)=>({method:"POST",headers:{Host:host,Origin:origin,"Content-Type":"application/json"},body:"{}"});
  const endpoint="http://"+host+"/api/gemini/enable";
  try {
    expect((await lan.request(endpoint,post())).status).toBe(403);
    expect((await local.request(endpoint,post("https://foreign.test"))).status).toBe(403);
    expect(calls).toEqual([]);
    const conflict=await local.request(endpoint,post());
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({message:expect.stringContaining("already used")});
    expect(gemini.running()).toBe(false);
    expect(calls).toEqual([]);
    route="free";
    const result=await local.request(endpoint,post());
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toMatchObject({available:true,on:true,authorized:false,url,credential:{pin:expect.any(String),client:expect.any(String),secret:expect.any(String)}});
    expect(calls).toEqual(["open"]);
    expect(await gemini.state()).not.toHaveProperty("credential");
    await gemini.disconnect();
    expect(calls).toEqual(["open","close"]);
    expect(gemini.running()).toBe(false);
    route="configured"; // pre-existing exact manual route
    await gemini.enable();
    await gemini.disconnect();
    expect(calls).toEqual(["open","close"]);
    expect(route).toBe("configured");
  } finally {
    await gemini.disconnect();
    rmSync(home,{recursive:true,force:true});
  }
});

it("does not publish a route if the authenticated loopback listener cannot bind", async ()=>{
  const net = await import("node:net");
  const occupying=net.createServer();
  await new Promise<void>(resolve=>occupying.listen(0,"127.0.0.1",resolve));
  const address=occupying.address();
  if (!address || typeof address==="string") throw Error("Missing fixture listener");
  const home=mkdtempSync(join(tmpdir(),"tesseract-gemini-occupied-"));
  let publishes=0;
  const gemini=geminiControl(new Store({dataDir:home,agent:"test-occupied"}),home,address.port,{
    detect:async()=>({state:"free",url:issuer+"/mcp"}),
    open:async()=>{publishes++;},
    close:async()=>{},
  });
  try {
    await expect(gemini.enable()).rejects.toThrow();
    expect(publishes).toBe(0);
  } finally {
    await new Promise<void>((resolve,reject)=>occupying.close(e=>e?reject(e):resolve()));
    rmSync(home,{recursive:true,force:true});
  }
});
