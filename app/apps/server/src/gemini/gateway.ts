import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createMcp } from "@tesseract/mcp";
import type { Store } from "@tesseract/core";
import { createPairing, type CodeRequest } from "./pairing.mjs";

export const GEMINI_INTERNAL_PORT = 43821;
export const GEMINI_HTTPS_PATH = "/tesseract-gemini";
const host = "127.0.0.1";
const maxMcpBody = 1024 * 1024;
const callbackHosts = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);
export function geminiOrigin(input: unknown): string {
  if (typeof input !== "string" || input.length > 253) throw Error("Enter a Tailscale Funnel HTTPS URL.");
  const u = new URL(input.trim());
  if (u.protocol !== "https:" || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ts\.net$/.test(u.hostname)
      || u.username || u.password || u.hash || u.search) {
    throw Error("Enter a valid Tailscale Funnel HTTPS URL.");
  }
  if (!u.port && [GEMINI_HTTPS_PATH,GEMINI_HTTPS_PATH+"/",GEMINI_HTTPS_PATH+"/mcp"].includes(u.pathname)) return u.origin+GEMINI_HTTPS_PATH;
  if (u.port==="8443" && ["/","/mcp"].includes(u.pathname)) return u.origin;
  throw Error("Use the Tesseract Gemini HTTPS URL from Settings (never the ComGu URL).");
}
function googleCallback(value: string) {
  if (typeof value !== "string" || value.length > 512) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && callbackHosts.has(u.host) && u.href === value &&
      !u.username && !u.password && !u.search && !u.hash && /^\/(a|r)\/[A-Za-z0-9._~/-]+$/.test(u.pathname);
  } catch { return false; }
}
type Fields = Record<string, string | undefined>;
const names = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "resource"];
const escape = (x: string) => x.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const policy = { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", "X-Frame-Options": "DENY" };
function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string,string> = {}) {
  res.writeHead(status, { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
class RequestError extends Error {
  status: number;
  constructor(status: number) { super("Invalid request"); this.status = status; }
}
async function body(req: IncomingMessage, type: string, limit: number) {
  if (req.headers["content-type"]?.split(";",1)[0]?.trim().toLowerCase() !== type) throw new RequestError(415);
  if (Number(req.headers["content-length"] ?? 0) > limit) throw new RequestError(413);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > limit) throw new RequestError(413);
    chunks.push(bytes);
  }
  return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
}
function fields(params: URLSearchParams): Fields {
  if ([...params.keys()].length !== new Set(params.keys()).size) throw Error("Duplicate field");
  return Object.fromEntries(params);
}
export async function startGeminiGateway(store: Store, { issuer, db, port = GEMINI_INTERNAL_PORT }: { issuer: string; db: string; port?: number }) {
  if (geminiOrigin(issuer) !== issuer) throw Error("Invalid issuer");
  const origin = new URL(issuer).origin;
  const mount = issuer.slice(origin.length);
  const resource = issuer + "/mcp";
  const prm = "/.well-known/oauth-protected-resource";
  const as = "/.well-known/oauth-authorization-server";
  const discovery = origin+prm+mount+"/mcp";
  const pairing = await createPairing({ issuer, db, acceptRedirect: googleCallback, pinStyle: "grouped" });
  const formKey = randomBytes(32);
  const mac = (x: Fields, expires: string) => createHmac("sha256",formKey).update(JSON.stringify([expires,...names.map(k=>x[k]??"")])).digest("base64url");
  const authorizeParams = (x: Fields): CodeRequest => {
    if (x.response_type !== "code" || !x.redirect_uri || !googleCallback(x.redirect_uri)
        || x.code_challenge_method !== "S256" || (x.resource !== undefined && x.resource !== resource)) throw Error("Invalid OAuth request");
    return {client: x.client_id ?? "", redirect: x.redirect_uri, challenge: x.code_challenge ?? "",
      method: x.code_challenge_method, state: x.state ?? "", resource};
  };
  function approval(x: Fields, retry = false) {
    const expires = String(Date.now() + 120_000);
    const hidden = names.flatMap(k => x[k] === undefined ? [] : ['<input type="hidden" name="'+k+'" value="'+escape(x[k])+'">']).join("");
    return '<!doctype html><html lang="en"><meta charset="utf-8"><title>Connect Gemini to Tesseract</title>'+
      '<h1>Connect Gemini to Tesseract</h1><p>This grants access to the remote Tesseract tools, including workspace reads, limited edits and Classroom draft staging. It cannot publish courses, run commands, or control your computer.</p>'+
      (retry ? '<p role="alert">Pairing failed. Check the code or create a new one in Settings.</p>' : '')+
      '<form method="post" action="'+mount+'/authorize">'+hidden+'<input type="hidden" name="confirmation" value="'+expires+'.'+mac(x,expires)+'">'+
      '<label>Pairing code from Tesseract Settings <input name="pin" type="password" autocomplete="off" required></label> <button>Approve once</button></form></html>';
  }
  let localHost = "";
  const publicHost = new URL(issuer).host;
  const publicName = new URL(issuer).hostname;
  const http = createServer({maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 15_000, keepAliveTimeout: 2_000}, (req,res) => {
    void (async () => {
      if (req.socket.remoteAddress !== host || req.headersDistinct.host?.length !== 1 || ![publicHost,publicName,localHost].includes(req.headers.host ?? "")) return reply(res,403,{error:"invalid_host"});
      if (req.headersDistinct.origin && req.headersDistinct.origin.length !== 1) return reply(res,403,{error:"invalid_origin"});
      if (!req.url?.startsWith("/") || req.url.startsWith("//") || req.url.length > 4096 || /[\\]/.test(req.url.split("?")[0]!)) return reply(res,404,{error:"not_found"});
      const u = new URL(req.url,issuer);
      if (u.origin !== origin || u.pathname !== req.url.split("?")[0]) return reply(res,404,{error:"not_found"});
      let route=u.pathname;
      if (mount && route.startsWith(mount+"/")) route=route.slice(mount.length);
      if (mount && route===prm+mount+"/mcp") route=prm+"/mcp";
      if (mount && route===as+mount) route=as;
      if (route === "/mcp" && !u.search) {
        if (req.headersDistinct.origin) return reply(res,403,{error:"browser_origin"});
        const token = /^Bearer ([\w-]{43})$/i.exec(req.headers.authorization ?? "")?.[1];
        if (req.headersDistinct.authorization?.length !== 1 || !token || !await pairing.verify(token))
          return reply(res,401,{error:"unauthorized"}, { "WWW-Authenticate": 'Bearer resource_metadata="'+discovery+'"' });
        if (req.method !== "POST") return reply(res,405,{error:"stateless_mcp"},{Allow:"POST"});
        if (req.headersDistinct["mcp-session-id"]) return reply(res,400,{error:"unexpected_session"});
        const rpc: unknown = JSON.parse(await body(req,"application/json",maxMcpBody));
        if (!rpc || typeof rpc !== "object" || Array.isArray(rpc)) return reply(res,400,{error:"invalid_request"});
        if (res.destroyed) return;
        const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
        const mcp = createMcp(store,{profile:"remote"});
        res.setHeader("Cache-Control","no-store");
        res.once("close",()=>void mcp.close().catch(()=>{}));
        await mcp.connect(transport);
        return await transport.handleRequest(req,res,rpc);
      }
      if (req.method === "GET" && !u.search && [prm,prm+"/mcp"].includes(route))
        return reply(res,200,{resource,authorization_servers:[issuer],scopes_supported:["mcp"],bearer_methods_supported:["header"]});
      if (req.method === "GET" && !u.search && route === as)
        return reply(res,200,{issuer,authorization_endpoint:issuer+"/authorize",token_endpoint:issuer+"/token",
          response_types_supported:["code"],grant_types_supported:["authorization_code","refresh_token"],
          code_challenge_methods_supported:["S256"],token_endpoint_auth_methods_supported:["client_secret_basic","client_secret_post"],scopes_supported:["mcp"]});
      if (req.method === "GET" && route === "/authorize") {
        const x = fields(u.searchParams);
        const valid = await pairing.inspectAuthorization(authorizeParams(x));
        if (!Object.values(valid).every(Boolean)) throw Error("Invalid OAuth request");
        return reply(res,200,approval(x),policy);
      }
      if (req.method === "POST" && !u.search && route === "/authorize") {
        const origin = req.headers.origin;
        if (origin && origin !== new URL(issuer).origin && origin !== "null") return reply(res,403,{error:"invalid_origin"});
        const x = fields(new URLSearchParams(await body(req,"application/x-www-form-urlencoded",8192)));
        const key = /^(\d{13})\.([\w-]{43})$/.exec(x.confirmation ?? "");
        if (!key || Date.now() >= Number(key[1]) || !timingSafeEqual(Buffer.from(key[2]!),Buffer.from(mac(x,key[1]!)))) throw Error("Invalid approval form");
        const params = authorizeParams(x);
        let code: string;
        try { code = await pairing.authorize(params,x.pin ?? ""); }
        catch { return reply(res,400,approval(x,true),policy); }
        const next = new URL(params.redirect);
        next.searchParams.set("code",code);
        next.searchParams.set("state",params.state);
        return reply(res,200,'<!doctype html><html lang="en"><meta charset="utf-8"><title>Tesseract approved</title><h1>Tesseract approved</h1><p><a rel="noreferrer" href="'+escape(next.href)+'">Continue to Gemini</a></p></html>',policy);
      }
      if (req.method === "POST" && !u.search && route === "/token") {
        if (req.headersDistinct.origin) return reply(res,403,{error:"invalid_origin"});
        const x = fields(new URLSearchParams(await body(req,"application/x-www-form-urlencoded",8192)));
        let client = x.client_id ?? "", secret = x.client_secret ?? "", authMethod = "client_secret_post";
        if (req.headers.authorization !== undefined) {
          const basic = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(req.headers.authorization);
          if (!basic || req.headersDistinct.authorization?.length !== 1 || x.client_id !== undefined || x.client_secret !== undefined) throw Error("Invalid client");
          const s = Buffer.from(basic[1]!,"base64").toString("utf8");
          const i = s.indexOf(":");
          if (i < 1) throw Error("Invalid client");
          [client,secret,authMethod] = [decodeURIComponent(s.slice(0,i)),decodeURIComponent(s.slice(i+1)),"client_secret_basic"];
        }
        const credentials = {client,secret,authMethod,resource:x.resource ?? resource};
        if (x.grant_type === "authorization_code")
          return reply(res,200,await pairing.exchange({...credentials,code:x.code ?? "",verifier:x.code_verifier ?? "",redirect:x.redirect_uri ?? ""}));
        if (x.grant_type === "refresh_token") return reply(res,200,await pairing.refresh({...credentials,token:x.refresh_token ?? ""}));
        throw Error("Invalid grant");
      }
      return reply(res,404,{error:"not_found"});
    })().catch((error: unknown) => {
      if (!res.headersSent && !res.destroyed) reply(res,error instanceof RequestError?error.status:400,{error:"invalid_request"},{Connection:"close"});
      else if (!res.writableEnded) res.destroy();
    });
  });
  const bound = await new Promise<number>((resolve,reject)=>{
    http.once("error",reject);
    http.listen({host,port,exclusive:true},()=>{
      http.off("error",reject);
      const address = http.address();
      if (!address || typeof address === "string") return reject(Error("Invalid gateway listener"));
      localHost = host+":"+address.port;
      resolve(address.port);
    });
  });
  return {pairing,port:bound,close:()=>new Promise<void>((resolve,reject)=>{
    http.close(error=>error?reject(error):resolve());
    http.closeAllConnections();
  })};
}
