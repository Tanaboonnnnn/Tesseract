import { createDecipheriv, createECDH, createHash, createHmac, hkdfSync, type ECDH } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { createDriveProvider, DriveProviderError, type DriveProvider } from "../src/drive-provider.ts";
import { request } from "../src/drive-provider-http.ts";
import { parseReleaseDriveConfig, type DriveReleaseConfig } from "../src/drive-release-config.ts";

const scope = "https://www.googleapis.com/auth/drive.file";
const client = { client_id: "000000000000-demo.apps.googleusercontent.com", client_secret: "fake-secret" };
const account = { id: "12345", email: "learner@example.invalid" };
const token = { access_token: "fake-access", refresh_token: "fake-refresh", scope, expires_in: 3600, token_type: "Bearer" };
const folder = {
  id: "folder_A", name: "Study", mimeType: "application/vnd.google-apps.folder",
  ownedByMe: true, shared: false, trashed: false, capabilities: { canAddChildren: true },
};
const released: DriveReleaseConfig = {
  installed: { ...client, client_id: "987654321000-published.apps.googleusercontent.com", client_secret: "fake-release-secret" },
  picker: { projectNumber: "987654321000", apiKey: "AIza" + "a".repeat(35) },
};
const binary = Buffer.from("sample data");
const file = {
  ...folder, id: "blob_A", name: "tesseract-draft.v1", parents: [folder.id],
  size: String(binary.length), mimeType: "application/octet-stream", capabilities: { canDownload: true },
  sha256Checksum: createHash("sha256").update(binary).digest("hex"),
};
const session = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=test";
const api = "/drive/v3/files";
const temps: string[] = [];
const providers: DriveProvider[] = [];
afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.disconnect();
  for (const root of temps.splice(0)) rmSync(root, { recursive: true, force: true });
});
type RequestLog = { url: URL; req: RequestInit };
type Responder = (url: URL, req: RequestInit) => Response | undefined;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tesseract-drive-provider-"));
  temps.push(root);
  const dir = join(root, "private");
  const clientPath = join(root, "google-drive-client.json");
  writeFileSync(clientPath, JSON.stringify({ installed: { ...client, token_uri: "https://example.invalid/token" } }));
  const calls: RequestLog[] = [];
  const overrides: { respond?: Responder } = {};
  const fetchFn: typeof fetch = async (input, req = {}) => {
    const url = new URL(String(input));
    calls.push({ url, req });
    const response = overrides.respond?.(url, req);
    if (response) return response;
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json(token);
    if (url.origin !== "https://www.googleapis.com") throw new Error("unexpected API");
    if (url.pathname === "/drive/v3/about") return Response.json({ user: { permissionId: account.id, emailAddress: account.email, me: true } });
    if (url.pathname === api + "/" + folder.id) return Response.json(folder);
    if (url.pathname === api && req.method === "POST") return Response.json(folder);
    if (url.pathname === api) return Response.json({ files: [file] });
    if (url.pathname === api + "/" + file.id && url.searchParams.get("alt") === "media") return new Response(binary);
    if (url.pathname === "/upload/drive/v3/files" && req.method === "POST") return new Response(null, { headers: { Location: session } });
    if (url.href === session && req.method === "PUT") return Response.json(file);
    throw new Error("unexpected request");
  };
  function open(timeoutMs?: number, releaseConfig?: DriveReleaseConfig) {
    const provider = createDriveProvider(dir, { clientPath, fetchFn, timeoutMs, releaseConfig });
    providers.push(provider);
    return provider;
  }
  return { dir, clientPath, calls, overrides, open, p: open() };
}
function callback(url: string, code = "synthetic-code") {
  const { searchParams } = new URL(url);
  const target = new URL(searchParams.get("redirect_uri")!);
  expect(target.hostname).toBe("127.0.0.1");
  expect(target.pathname).toBe("/callback");
  target.searchParams.set("code", code);
  target.searchParams.set("state", searchParams.get("state")!);
  return target;
}
async function authorize(p: DriveProvider) {
  const auth = await p.connect();
  const res = await fetch(callback(auth.url));
  await auth.done;
  expect(res.ok).toBe(true);
  return auth.url;
}

describe("Drive desktop OAuth (loopback + synthetic Google responses)", () => {
  it("never uses web clients, Calendar credentials, or arbitrary OAuth endpoints", async () => {
    const { p, clientPath, calls } = fixture();
    writeFileSync(clientPath, JSON.stringify({ web: client }));
    expect(p.state()).toEqual({ configured: false, account: null });
    await expect(p.connect()).rejects.toMatchObject({ code: "setup" });
    expect(calls).toHaveLength(0);
  });
  it("protects the callback, binds PKCE, requests drive.file only and reconnects after restart", async () => {
    const { p, dir, open, calls } = fixture();
    expect(p.state()).toEqual({ configured: true, account: null, pickerMode: "native" });
    const auth = await p.connect();
    const url = new URL(auth.url);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.getAll("scope")).toEqual([scope]);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")!.length).toBeGreaterThan(31);
    expect(auth.url).not.toContain(client.client_secret);
    const invalid = callback(auth.url);
    invalid.searchParams.set("state", "bogus");
    expect((await fetch(invalid)).ok).toBe(false);
    const duplicate = callback(auth.url);
    duplicate.searchParams.append("code", "second");
    expect((await fetch(duplicate)).ok).toBe(false);
    expect(calls).toHaveLength(0);
    const ok = await fetch(callback(auth.url));
    await auth.done;
    expect(ok.status).toBe(200);
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await ok.text()).not.toContain("synthetic-code");
    const params = new URLSearchParams(String(calls[0]!.req.body));
    expect(params.get("redirect_uri")).toBe(url.searchParams.get("redirect_uri"));
    expect(createHash("sha256").update(params.get("code_verifier")!).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
    expect(calls[1]!.url.pathname).toBe("/drive/v3/about");
    expect(p.state()).toEqual({ configured: true, account, pickerMode: "native" });
    const saved = join(dir, "drive-credential.json");
    expect(readFileSync(saved, "utf8")).not.toContain(token.access_token);
    if (process.platform === "win32") expect(readFileSync(saved, "utf8")).not.toContain(token.refresh_token);
    else {
      expect(statSync(saved).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    const reopened = open();
    expect(reopened.state().account).toEqual(account);
    await reopened.folder(folder.id);
    const refresh = new URLSearchParams(String(calls[2]!.req.body));
    expect(refresh.get("grant_type")).toBe("refresh_token");
    expect(refresh.get("refresh_token")).toBe(token.refresh_token);
    for (const { url: u, req } of calls) {
      expect(req.redirect).toBe("error");
      expect(req.signal).toBeTruthy();
      expect(u.href).not.toContain("fake-");
      if (u.hostname === "www.googleapis.com") expect(new Headers(req.headers).get("authorization")).toBe("Bearer fake-access");
    }
    await reopened.disconnect();
    expect(reopened.state().account).toBeNull();
    expect(existsSync(saved)).toBe(false);
    await expect(reopened.folder(folder.id)).rejects.toMatchObject({ code: "auth" });
  }, 45_000);
  it("rejects extraneous scopes without persisting credentials", async () => {
    const { p, calls, overrides } = fixture();
    overrides.respond = () => Response.json({ ...token, scope: scope + " https://www.googleapis.com/auth/drive" });
    const auth = await p.connect();
    const res = await fetch(callback(auth.url));
    await expect(auth.done).rejects.toMatchObject({ code: "auth" });
    expect(res.ok).toBe(false);
    expect(calls).toHaveLength(1);
    expect(p.state().account).toBeNull();
  });
  it("supports cancel, timeout and user denial, never reusing pending codes", async () => {
    const { p, open, calls } = fixture();
    const auth = await p.connect();
    await expect(p.connect()).rejects.toBeInstanceOf(DriveProviderError);
    auth.cancel();
    await expect(auth.done).rejects.toMatchObject({ code: "auth-cancelled" });
    const denial = await p.connect();
    const denied = callback(denial.url);
    denied.searchParams.delete("code");
    denied.searchParams.set("error", "access_denied");
    expect((await fetch(denied)).ok).toBe(false);
    await expect(denial.done).rejects.toMatchObject({ code: "auth-cancelled" });
    const abandoned = await open(30).connect();
    await expect(abandoned.done).rejects.toMatchObject({ code: "auth-cancelled" });
    expect(calls).toHaveLength(0);
    expect(p.state().account).toBeNull();
  });
  it("refuses to use another account's tokens after restart or client replacement", async () => {
    const { p, open, overrides, calls, clientPath } = fixture();
    await authorize(p);
    const second = open();
    overrides.respond = u => u.pathname.endsWith("/about") ? Response.json({ user: { me: true, permissionId: "wrong", emailAddress: "other@example.invalid" } }) : undefined;
    await expect(second.folder(folder.id)).rejects.toMatchObject({ code: "auth" });
    expect(calls.some(c => c.url.pathname.includes("/files"))).toBe(false);
    expect(second.state().account).toEqual(account);
    writeFileSync(clientPath, JSON.stringify({ installed: { ...client, client_id: "999-new.apps.googleusercontent.com" } }));
    const before = calls.length;
    await expect(p.folder(folder.id)).rejects.toMatchObject({ code: "auth" });
    expect(calls).toHaveLength(before);
  }, 45_000);
  it("cancels a pending sign-in on disconnect and preserves the last known identity on revocation", async () => {
    const { p, open, calls, overrides } = fixture();
    const cancelled = await p.connect();
    await p.disconnect();
    await expect(cancelled.done).rejects.toMatchObject({ code: "auth-cancelled" });
    expect(calls).toHaveLength(0);
    await authorize(p);
    const reopened = open();
    overrides.respond = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    await expect(reopened.folders()).rejects.toMatchObject({ code: "auth" });
    expect(reopened.state().account).toEqual(account);
    expect(calls.at(-1)!.url.pathname).toBe("/token");
    await reopened.disconnect();
    expect(p.state().account).toBeNull();
    await expect(p.folder(folder.id)).rejects.toMatchObject({ code: "auth" });
  }, 45_000);
  it("does not treat a corrupt device credential as a fresh identity", async () => {
    const { p, dir, calls } = fixture();
    await authorize(p);
    const saved = join(dir, "drive-credential.json");
    writeFileSync(saved, "invalid synthetic-private-data");
    const before = calls.length;
    await expect(p.folders()).rejects.toMatchObject({ code: "setup", message: expect.not.stringContaining("synthetic") });
    await expect(p.connect()).rejects.toMatchObject({ code: "setup" });
    expect(calls).toHaveLength(before);
    await p.disconnect();
    expect(p.state().account).toBeNull();
  }, 30_000);
  it("does not disclose server-provided errors or refresh tokens", async () => {
    const { p, overrides } = fixture();
    overrides.respond = () => Response.json({ error: "invalid_grant", error_description: "fake-refresh" }, { status: 400 });
    const auth = await p.connect();
    const res = await fetch(callback(auth.url));
    expect(await res.text()).not.toContain("fake-");
    await expect(auth.done).rejects.toMatchObject({ code: "auth", message: expect.not.stringContaining("fake-") });
    expect(p.state().account).toBeNull();
  });
});

describe("Private, append-only Drive transport", () => {
  it("uses canonical folder IDs, validates permissions and enumerates all authorized pages", async () => {
    const { p, calls, overrides } = fixture();
    await authorize(p);
    await expect(p.folder("https://drive.google.com/drive/u/0/folders/folder_A?usp=sharing")).resolves.toEqual({ id: folder.id, name: folder.name });
    await expect(p.createFolder("Study")).resolves.toEqual({ id: folder.id, name: folder.name });
    const body = JSON.parse(String(calls.at(-1)!.req.body));
    expect(body).toEqual({ name: folder.name, mimeType: folder.mimeType });
    const before = calls.length;
    for (const invalid of ["root", "https://example.invalid/drive/folders/folder_A", "https://evil@drive.google.com/drive/folders/folder_A", "' or '", "folder_A/.."]) {
      await expect(p.folder(invalid)).rejects.toMatchObject({ code: "folder" });
    }
    await expect(p.createFolder("../escape")).rejects.toMatchObject({ code: "folder" });
    expect(calls).toHaveLength(before);
    overrides.respond = u => u.searchParams.has("pageToken")
      ? Response.json({ files: [{ ...folder, id: "folder_B", name: "Study 2" }] })
      : Response.json({ nextPageToken: "next", files: [folder, { ...folder, shared: true, id: "skip" }] });
    expect(await p.folders()).toEqual([{ id: "folder_A", name: "Study" }, { id: "folder_B", name: "Study 2" }]);
    for (const unsafe of [{ shared: true }, { ownedByMe: false }, { trashed: true }, { driveId: "x" }, { capabilities: {} }, { mimeType: file.mimeType }, { id: "other" }]) {
      overrides.respond = () => Response.json({ ...folder, ...unsafe });
      await expect(p.folder(folder.id)).rejects.toMatchObject({ code: "folder" });
    }
  }, 30_000);
  it("bounds listing and access to direct children, checks metadata plus body digests", async () => {
    const { p, calls, overrides } = fixture();
    await authorize(p);
    await expect(p.get(file.id, 100)).rejects.toBeInstanceOf(DriveProviderError);
    expect(await p.list(folder.id)).toEqual([{ id: file.id, name: file.name, size: binary.length, sha256Checksum: file.sha256Checksum }]);
    expect(calls.at(-1)!.url.searchParams.get("q")).toContain("'folder_A' in parents");
    expect(await p.get(file.id, binary.length)).toEqual(binary);
    await expect(p.get(file.id, binary.length - 1)).rejects.toMatchObject({ code: "corrupt" });
    overrides.respond = u => u.searchParams.get("alt") === "media" ? new Response(Buffer.alloc(binary.length, "x")) : undefined;
    await expect(p.get(file.id, 100)).rejects.toMatchObject({ code: "corrupt" });
    overrides.respond = u => u.searchParams.get("alt") === "media" ? new Response(binary, { headers: { "content-length": "4294967296" } }) : undefined;
    await expect(p.get(file.id, 100)).rejects.toMatchObject({ code: "corrupt" });
    for (const corrupt of [{ parents: ["other"] }, { sha256Checksum: "" }, { shared: true }, { size: "-1" }]) {
      overrides.respond = u => u.pathname === api ? Response.json({ files: [{ ...file, ...corrupt }] }) : undefined;
      await expect(p.list(folder.id)).rejects.toBeInstanceOf(DriveProviderError);
    }
    overrides.respond = u => u.pathname === api ? Response.json({ nextPageToken: "repeated", files: [] }) : undefined;
    await expect(p.list(folder.id)).rejects.toBeInstanceOf(DriveProviderError);
    overrides.respond = u => u.pathname === api ? Response.json({ incompleteSearch: true, files: [] }) : undefined;
    await expect(p.list(folder.id)).rejects.toBeInstanceOf(DriveProviderError);
  }, 30_000);
  it("creates immutable blobs, never sending bearer or body to off-site upload URLs", async () => {
    const { p, calls, overrides } = fixture();
    await authorize(p);
    await expect(p.put(folder.id, file.name, binary)).resolves.toEqual({ id: file.id });
    expect(calls.at(-1)!.url.href).toBe(session);
    expect(Buffer.from(calls.at(-1)!.req.body as Uint8Array)).toEqual(binary);
    expect(JSON.parse(String(calls.at(-2)!.req.body))).toMatchObject({ name: file.name, parents: [folder.id], mimeType: file.mimeType });
    await expect(p.put(folder.id, "../other", binary)).rejects.toBeInstanceOf(DriveProviderError);
    for (const location of ["https://evil.invalid/steal", "https://www.googleapis.com/token?upload_id=x", "http://www.googleapis.com/upload/drive/v3/files?upload_id=x"]) {
      overrides.respond = u => u.pathname.startsWith("/upload/") ? new Response(null, { headers: { Location: location } }) : undefined;
      await expect(p.put(folder.id, file.name, binary)).rejects.toBeInstanceOf(DriveProviderError);
    }
    expect(calls.filter(c => c.req.method === "PUT")).toHaveLength(1);
    overrides.respond = u => u.href === session ? Response.json({ ...file, sha256Checksum: "0".repeat(64) }) : undefined;
    await expect(p.put(folder.id, file.name, binary)).rejects.toMatchObject({ code: "corrupt" });
    overrides.respond = u => u.pathname.endsWith(folder.id) ? Response.json({ ...folder, shared: true }) : undefined;
    await expect(p.put(folder.id, file.name, binary)).rejects.toMatchObject({ code: "folder" });
    expect(calls.at(-1)!.url.pathname).toBe(api + "/" + folder.id);
  }, 30_000);
  it("fences final request only after validating the upload session and before dispatching its body",async()=>{
    const {p,calls,overrides}=fixture();
    await authorize(p);
    let prepared=0;
    const mark=()=>{
      prepared++;
      expect(calls.filter(call=>call.req.method==="PUT")).toHaveLength(0);
    };
    overrides.respond=u=>u.pathname.startsWith("/upload/")?new Response(null,{headers:{Location:"https://evil.invalid/upload"}}):undefined;
    await expect(p.put(folder.id,file.name,binary,mark)).rejects.toMatchObject({code:"unavailable"});
    expect(prepared).toBe(0);
    delete overrides.respond;
    await expect(p.put(folder.id,file.name,binary,()=>{
      mark();throw new DriveProviderError("setup");
    })).rejects.toMatchObject({code:"setup"});
    expect(prepared).toBe(1);
    expect(calls.filter(call=>call.req.method==="PUT")).toHaveLength(0);
    await expect(p.put(folder.id,file.name,binary,mark)).resolves.toEqual({id:file.id});
    expect(prepared).toBe(2);
    expect(calls.filter(call=>call.req.method==="PUT")).toHaveLength(1);
  },30_000);
  it("does not invoke the network if canceled after preparing the publication fence",async()=>{
    const controller=new AbortController();
    let dispatched=0,prepared=0;
    const network:typeof fetch=async()=>{dispatched++;return new Response(null);};
    await expect(request(network,new URL(session),{method:"PUT",body:new Uint8Array(binary)},controller.signal,()=>{
      prepared++;
      controller.abort();
    })).rejects.toMatchObject({code:"sync-not-dispatched"});
    expect(prepared).toBe(1);
    expect(dispatched).toBe(0);
  });
  it("verifies a partial upload response with a metadata read instead of uploading twice", async () => {
    const { p, calls, overrides } = fixture();
    await authorize(p);
    overrides.respond = u => {
      if (u.href === session) return Response.json({ id: file.id });
      if (u.pathname === api + "/" + file.id) return Response.json(file);
    };
    await expect(p.put(folder.id, file.name, binary)).resolves.toEqual({ id: file.id });
    expect(calls.at(-1)!.url.searchParams.get("fields")).toContain("sha256Checksum");
    expect(calls.filter(c => c.req.method === "PUT")).toHaveLength(1);
  }, 30_000);
  it("sanitizes missing folder, quota, expired authorization, and offline errors", async () => {
    const { p, overrides } = fixture();
    await authorize(p);
    for (const [status, code] of [[404, "folder"], [429, "quota"], [401, "auth"]] as const) {
      overrides.respond = () => Response.json({ error: "fake-refresh" }, { status });
      await expect(p.folder(folder.id)).rejects.toMatchObject({ code, message: expect.not.stringContaining("fake-") });
    }
    overrides.respond = () => { throw new Error("fake-access"); };
    await expect(p.folder(folder.id)).rejects.toMatchObject({ code: "offline", message: expect.not.stringContaining("fake-") });
  }, 30_000);
});

describe("Desktop Google Picker folder authorization", () => {
  function selected(url: string, ids = folder.id) {
    const result = callback(url);
    result.searchParams.set("picked_file_ids", ids);
    result.searchParams.set("scope", scope);
    return result;
  }

  it("requires an attached account and validates a single privately owned folder with the new scoped grant", async () => {
    const { p, dir, calls, overrides } = fixture();
    await expect(p.pickFolder()).rejects.toMatchObject({ code: "auth" });
    await authorize(p);
    const saved = join(dir, "drive-credential.json");
    const before = readFileSync(saved);
    const onepick = await p.pickFolder();
    const params = new URL(onepick.url).searchParams;
    expect(params.get("prompt")).toBe("consent");
    expect(params.get("trigger_onepick")).toBe("true");
    expect(params.get("allow_folder_selection")).toBe("true");
    expect(params.get("mimetypes")).toBe(folder.mimeType);
    expect(params.get("allow_multiple")).toBeNull();
    expect(params.get("login_hint")).toBe(account.email);
    expect(params.get("scope")).toBe(scope);
    expect(params.get("code_challenge_method")).toBe("S256");
    const grant = { ...token, access_token: "picked-token", refresh_token: undefined };
    overrides.respond = u => u.pathname === "/token" ? Response.json(grant) : undefined;
    expect((await fetch(selected(onepick.url))).ok).toBe(true);
    await expect(onepick.done).resolves.toEqual({ id: folder.id, name: folder.name });
    expect(calls.slice(-3).map(call => call.url.pathname)).toEqual(["/token", "/drive/v3/about", api + "/" + folder.id]);
    expect(new Headers(calls.at(-1)!.req.headers).get("authorization")).toBe("Bearer " + grant.access_token);
    expect(readFileSync(saved)).toEqual(before);
    expect(p.state().account).toEqual(account);
  }, 30_000);

  it("rejects multiple or missing picked IDs even when returned with an OAuth code", async () => {
    const { p, calls } = fixture();
    await authorize(p);
    const prior = calls.length;
    for (const ids of ["folder_A,folder_B", "root", "", "not/valid"]) {
      const picker = await p.pickFolder();
      expect((await fetch(selected(picker.url, ids))).ok).toBe(false);
      await expect(picker.done).rejects.toMatchObject({ code: ids ? "folder" : "picker" });
    }
    const picker = await p.pickFolder();
    const repeated = selected(picker.url);
    repeated.searchParams.append("picked_file_ids", folder.id);
    expect((await fetch(repeated)).ok).toBe(false);
    await expect(picker.done).rejects.toMatchObject({ code: "folder" });
    expect(calls).toHaveLength(prior);
  }, 30_000);

  it("never changes the stored grant on a cancelled, wrong-account or non-private selection", async () => {
    const { p, dir, calls, overrides } = fixture();
    await authorize(p);
    const saved = join(dir, "drive-credential.json");
    const before = readFileSync(saved);
    const denial = await p.pickFolder();
    const denied = selected(denial.url);
    denied.searchParams.delete("code");
    denied.searchParams.set("error", "access_denied");
    expect((await fetch(denied)).ok).toBe(false);
    await expect(denial.done).rejects.toMatchObject({ code: "picker" });
    expect(calls).toHaveLength(2);

    overrides.respond = u => u.pathname.endsWith("/about")
      ? Response.json({ user: { permissionId: "different", emailAddress: "different@example.invalid", me: true } }) : undefined;
    const wrongAccount = await p.pickFolder();
    expect((await fetch(selected(wrongAccount.url))).ok).toBe(false);
    await expect(wrongAccount.done).rejects.toMatchObject({ code: "auth" });
    expect(calls.at(-1)!.url.pathname).toBe("/drive/v3/about");

    for (const change of [{ shared: true }, { ownedByMe: false }, { trashed: true }, { mimeType: file.mimeType }, { capabilities: {} }]) {
      overrides.respond = u => u.pathname.endsWith("/" + folder.id) ? Response.json({ ...folder, ...change })
        : u.pathname === "/token" ? Response.json({ ...token, refresh_token: "unnecessary-rotation" }) : undefined;
      const invalid = await p.pickFolder();
      expect((await fetch(selected(invalid.url))).ok).toBe(false);
      await expect(invalid.done).rejects.toMatchObject({ code: "folder" });
    }
    expect(p.state().account).toEqual(account);
    expect(readFileSync(saved)).toEqual(before);
  }, 30_000);
});

describe("Release identity and isolated browser Drive Picker (synthetic Google)", () => {
  const proofContext = "Tesseract Drive Picker v1 handoff", keyContext = "Tesseract Drive Picker v1 access envelope";
  const capability = (url: URL) => Buffer.from(url.hash.slice(1), "base64url");
  function browserKey() {
    const pair = createECDH("prime256v1");
    const key = pair.generateKeys("base64url", "uncompressed");
    return { pair, body: { browserKey: key } };
  }
  function unseal(blob: { sidecarKey: string; iv: string; sealed: string }, url: URL, pair: ECDH) {
    const data = Buffer.from(blob.sealed, "base64url");
    const secret = Buffer.from(hkdfSync("sha256", pair.computeSecret(blob.sidecarKey, "base64url"), capability(url), keyContext, 32));
    const decipher = createDecipheriv("aes-256-gcm", secret, Buffer.from(blob.iv, "base64url"));
    decipher.setAAD(Buffer.from(keyContext));
    decipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString("utf8");
  }
  function sign(url: URL, mode: "session" | "result", payload: object) {
    return createHmac("sha256", capability(url)).update(proofContext + "\n" + url.pathname + "/" + mode + "\n" + JSON.stringify(payload)).digest("base64url");
  }
  function call(url: URL, mode: "session" | "result", payload: object = {}, overrides: Record<string, string> = {}) {
    const proof = sign(url, mode, payload);
    return fetch(new URL(url.pathname + "/" + mode, url), {
      method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json", "X-Tesseract-Picker": proof, ...overrides },
      body: JSON.stringify(payload),
    });
  }

  it("only accepts dedicated public installed-client and restricted Picker config fields", () => {
    expect(parseReleaseDriveConfig(released)).toEqual(released);
    for (const bad of [
      { ...released, refresh_token: "user-token" },
      { web: released.installed, picker: released.picker },
      { ...released, installed: { ...released.installed, redirect_uris: ["https://example.invalid"] } },
      { ...released, picker: { ...released.picker, projectNumber: "none" } },
      { ...released, picker: { ...released.picker, apiKey: "arbitrary" } },
    ]) expect(parseReleaseDriveConfig(bad)).toBeNull();
  });

  it("defaults clean installs to the bundled choice without migrating a connected BYO identity", async () => {
    const one = fixture();
    rmSync(one.clientPath);
    const packaged = one.open(undefined, released);
    expect(packaged.state()).toEqual({ configured: true, account: null, pickerMode: "browser" });
    const bundle = await authorize(packaged);
    expect(new URL(bundle).searchParams.get("client_id")).toBe(released.installed.client_id);
    writeFileSync(one.clientPath, JSON.stringify({ installed: client }));
    const retainedBundle = one.open(undefined, released);
    expect(await retainedBundle.folder(folder.id)).toEqual({ id: folder.id, name: folder.name });
    expect(new URLSearchParams(String(one.calls.at(-3)!.req.body)).get("client_id")).toBe(released.installed.client_id);

    const two = fixture();
    await authorize(two.p);
    const existing = two.open(undefined, released);
    expect(existing.state().pickerMode).toBe("native");
    await existing.folder(folder.id);
    expect(new URLSearchParams(String(two.calls.at(-3)!.req.body)).get("client_id")).toBe(client.client_id);
  }, 45_000);

  it("opens a bounded private Picker, verifies its callback via Drive, and never emits a refresh token", async () => {
    const { clientPath, calls, open, dir } = fixture();
    rmSync(clientPath);
    const p = open(undefined, released);
    await authorize(p);
    const saved = readFileSync(join(dir, "drive-credential.json"));
    const auth = await p.pickFolder();
    const url = new URL(auth.url);
    expect(url.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(url.pathname).toBe("/drive-picker");
    expect(url.search).toBe("");
    expect(url.hash).toMatch(/^#[A-Za-z0-9_-]{43}$/);
    const page = await fetch(url);
    expect(page.ok).toBe(true);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
    const html = await page.text();
    expect(html).toContain("setSelectFolderEnabled(true)");
    for (const privateValue of [released.installed.client_secret, token.access_token, token.refresh_token, url.hash.slice(1)]) {
      expect(auth.url.includes(privateValue)).toBe(privateValue === url.hash.slice(1));
      expect(html).not.toContain(privateValue);
    }
    expect((await call(url, "result", { id: folder.id })).status).toBe(403);
    expect((await call(url, "session", {}, { Origin: "https://example.invalid" })).status).toBe(403);
    expect((await call(url, "session", {}, { "X-Tesseract-Picker": "x".repeat(43) })).status).toBe(403);
    const browser = browserKey();
    expect((await call(url, "session", browser.body, { "X-Tesseract-Picker": url.hash.slice(1) })).status).toBe(403);
    expect((await call(url, "session", { browserKey: Buffer.alloc(65).toString("base64url") })).status).toBe(403);
    const proof = sign(url, "session", browser.body);
    expect((await call(url, "session", browserKey().body, { "X-Tesseract-Picker": proof })).status).toBe(403);
    expect((await call(url, "result", { cancel: true }, { "X-Tesseract-Picker": proof })).status).toBe(403);
    expect(calls).toHaveLength(2);
    const bootstrap = await call(url, "session", browser.body);
    expect(bootstrap.headers.get("cache-control")).toBe("no-store");
    const wire = await bootstrap.text();
    for (const hidden of [token.access_token, token.refresh_token, released.installed.client_secret, url.hash.slice(1)]) expect(wire).not.toContain(hidden);
    const sealed = JSON.parse(wire);
    expect(Object.keys(sealed).sort()).toEqual(["apiKey", "iv", "mimeType", "projectNumber", "sealed", "sidecarKey"]);
    expect(sealed).toMatchObject({ ...released.picker, mimeType: folder.mimeType });
    expect(Buffer.from(sealed.iv, "base64url")).toHaveLength(12);
    expect(unseal(sealed, url, browser.pair)).toBe(token.access_token);
    expect(() => unseal(sealed, url, browserKey().pair)).toThrow();
    expect((await call(url, "session", browser.body)).status).toBe(403);
    expect((await call(url, "result", { id: folder.id })).status).toBe(200);
    await expect(auth.done).resolves.toEqual({ id: folder.id, name: folder.name });
    expect(calls.map(x => x.url.pathname)).toEqual(["/token", "/drive/v3/about", api + "/" + folder.id]);
    expect(readFileSync(join(dir, "drive-credential.json"))).toEqual(saved);
  }, 45_000);

  it("supports an explicitly configured BYO Browser Picker, preserving the credential after denial or cancel", async () => {
    const { clientPath, overrides, p } = fixture();
    await authorize(p);
    writeFileSync(clientPath, JSON.stringify({ installed: client, picker: released.picker }));
    expect(p.state().pickerMode).toBe("browser");
    const auth = await p.pickFolder();
    const url = new URL(auth.url);
    expect((await call(url, "session", browserKey().body)).ok).toBe(true);
    overrides.respond = u => u.pathname === api + "/" + folder.id ? Response.json({ ...folder, shared: true }) : undefined;
    expect((await call(url, "result", { id: folder.id })).ok).toBe(false);
    await expect(auth.done).rejects.toMatchObject({ code: "folder" });
    const attempt = await p.pickFolder();
    expect((await call(new URL(attempt.url), "result", { cancel: true })).ok).toBe(true);
    await expect(attempt.done).rejects.toMatchObject({ code: "picker" });
    expect(p.state().account).toEqual(account);
    overrides.respond = undefined;
    await expect(p.createFolder("New private folder")).resolves.toEqual({ id: folder.id, name: folder.name });
  }, 45_000);

  it("executes the isolated browser JS Web Crypto and renders Google’s folder-only selection contract", async () => {
    const { clientPath, open } = fixture();
    rmSync(clientPath);
    const p = open(undefined, released);
    await authorize(p);
    const auth = await p.pickFolder();
    const location = new URL(auth.url);
    const html = await (await fetch(location)).text();
    const source = html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)?.[1];
    expect(source).toBeTypeOf("string");
    type Callback = () => unknown;
    const controls = new Map<string, { disabled: boolean; textContent: string; addEventListener(name: string, callback: Callback): void }>();
    const callbacks = new Map<string, Callback>();
    for (const id of ["open", "cancel", "status"]) controls.set(id, {
      disabled: true, textContent: "", addEventListener(name, callback) { if (name === "click") callbacks.set(id, callback); },
    });
    class DocsView {
      constructor(view: string) { expect(view).toBe("folders"); }
      setIncludeFolders(b: boolean) { expect(b).toBe(true); return this; }
      setSelectFolderEnabled(b: boolean) { expect(b).toBe(true); return this; }
      setOwnedByMe(b: boolean) { expect(b).toBe(true); return this; }
      setMimeTypes(m: string) { expect(m).toBe(folder.mimeType); return this; }
      setMode(m: string) { expect(m).toBe("list"); return this; }
    }
    class PickerBuilder {
      private cb!: (value: object) => void;
      setOrigin(origin: string) { expect(origin).toBe(location.origin); return this; }
      setAppId(project: string) { expect(project).toBe(released.picker.projectNumber); return this; }
      setDeveloperKey(key: string) { expect(key).toBe(released.picker.apiKey); return this; }
      setOAuthToken(value: string) { expect(value).toBe(token.access_token); return this; }
      setSelectableMimeTypes(m: string) { expect(m).toBe(folder.mimeType); return this; }
      addView(view: DocsView) { expect(view).toBeInstanceOf(DocsView); return this; }
      setCallback(cb: (value: object) => void) { this.cb = cb; return this; }
      build() { return { setVisible: (active: boolean) => {
        expect(active).toBe(true);
        this.cb({ action: "picked", docs: [{ id: folder.id }] });
      } }; }
    }
    const gapi = { load(name: string, receiver: Callback) { expect(name).toBe("picker"); void receiver(); } };
    const document = {
      getElementById: (id: string) => controls.get(id),
      createElement(tag: string) { expect(tag).toBe("script"); return {}; },
      head: { append(script: { src: string; onload: Callback }) {
        expect(script.src).toBe("https://apis.google.com/js/api.js");
        void script.onload();
      } },
    };
    const browserFetch = (path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("Origin", location.origin);
      headers.set("Sec-Fetch-Site", "same-origin");
      return fetch(new URL(path, location), { ...init, headers });
    };
    runInNewContext(source!, {
      crypto, atob, btoa, Uint8Array, TextEncoder, TextDecoder, setTimeout, clearTimeout,
      history: { replaceState() { location.hash = ""; } }, location, document,
      window: { gapi }, gapi, google: { picker: { DocsView, ViewId: { FOLDERS: "folders" }, DocsViewMode: { LIST: "list" },
        PickerBuilder, Action: { PICKED: "picked", CANCEL: "cancel" } } }, fetch: browserFetch,
    });
    expect(location.hash).toBe("");
    expect(controls.get("open")?.disabled).toBe(false);
    callbacks.get("open")?.();
    await expect(auth.done).resolves.toEqual({ id: folder.id, name: folder.name });
  }, 45_000);
});
