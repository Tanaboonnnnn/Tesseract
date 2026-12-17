import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { API, DriveProviderError, json, object, request, TOKEN, type JsonObject } from "./drive-provider-http.ts";

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const CONSENT = "https://accounts.google.com/o/oauth2/v2/auth";
const privateError = () => new DriveProviderError("setup", "Check this device's private Drive settings directory and account access.");
const cancelled = () => new DriveProviderError("auth", "Google authorization was cancelled or timed out. Retry in Settings.");
const changedAccount = () => new DriveProviderError("auth", "This is a different Google account. Reconnect the original account or disconnect before switching.");
const random = () => randomBytes(32).toString("base64url");
const validText = (s: unknown): s is string => typeof s === "string" && /^[\x21-\x7e]{1,8192}$/.test(s);

export type Account = { id: string; email: string };
export type Consent<T = void> = { url: string; done: Promise<T>; cancel(): void };
type DriveRequest = (url: URL, init?: RequestInit) => Promise<Response>;
type Pick<T> = { mimeType: string; validate(id: string, drive: DriveRequest): Promise<T> };
export type DriveOptions = {
  /** The issuer must be a dedicated Drive desktop client. No Calendar fallback. */
  clientPath?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
};
type Client = { client_id: string; client_secret: string };
type Stored = { clientId: string; account: Account; secret: string };
type Session = { stored: Stored; access: string; expires: number };

function readObject(path: string, sensitive = false): JsonObject {
  const info = lstatSync(path);
  if (!info.isFile() || info.size > 32_768 || info.nlink !== 1) throw privateError();
  if (sensitive && process.platform !== "win32" && ((info.mode & 0o077) || info.uid !== process.getuid?.())) throw privateError();
  return object(JSON.parse(readFileSync(path, "utf8")));
}

function readClient(path: string): Client | null {
  try {
    const { client_id, client_secret } = object(readObject(path).installed);
    if (typeof client_id === "string" && /^[a-zA-Z0-9_-]{1,250}\.apps\.googleusercontent\.com$/.test(client_id)
      && validText(client_secret)) return { client_id, client_secret };
  } catch { /* not configured */ }
  return null;
}

function accountIdentity(id: unknown, email: unknown): Account {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(id)
    || typeof email !== "string" || email.length > 320 || !/^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+$/.test(email)) {
    throw new DriveProviderError("auth");
  }
  return { id, email };
}

// A packaged Windows sidecar has no keychain binding. Use CurrentUser DPAPI via stdin,
// never a command argument. Asynchronous so cold PowerShell cannot block offline startup.
function protect(value: string, encrypt: boolean): Promise<string> {
  if (process.platform !== "win32") return Promise.resolve(value);
  const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = '$ErrorActionPreference="Stop"; Add-Type -AssemblyName System.Security; ' +
    '$v=[Console]::In.ReadToEnd(); $s=[System.Security.Cryptography.DataProtectionScope]::CurrentUser; ' +
    (encrypt
      ? '$b=[Text.Encoding]::UTF8.GetBytes($v); [Console]::Out.Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($b,$null,$s)))'
      : '$b=[Convert]::FromBase64String($v); [Console]::Out.Write([Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,$s)))');
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", timeout: 12_000, maxBuffer: 16_384, windowsHide: true },
      (error, result) => error || !validText(result) || result === value ? reject(privateError()) : resolve(result));
    child.stdin?.once("error", () => reject(privateError()));
    child.stdin?.end(value);
  });
}

function createStore(dir: string) {
  if (!isAbsolute(dir)) throw privateError();
  const path = join(dir, "drive-credential.json");
  function validateDir() {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (process.platform !== "win32" && stat.uid !== process.getuid?.())) throw privateError();
  }
  return {
    read(): Stored | null {
      try {
        if (!existsSync(path)) return null;
        validateDir();
        const raw = readObject(path, true);
        const user = object(raw.account);
        if (raw.version !== 1 || !validText(raw.clientId) || !validText(raw.secret)) throw privateError();
        return { clientId: raw.clientId, account: accountIdentity(user.id, user.email), secret: raw.secret };
      } catch {
        throw privateError();
      }
    },
    write(stored: Stored) {
      const temp = path + "." + random();
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        validateDir();
        if (process.platform !== "win32") chmodSync(dir, 0o700);
        writeFileSync(temp, JSON.stringify({ version: 1, ...stored }), { flag: "wx", mode: 0o600, flush: true });
        renameSync(temp, path);
      } catch {
        try { rmSync(temp, { force: true }); } catch { /* private temporary file only */ }
        throw privateError();
      }
    },
    remove() {
      try {
        if (!existsSync(dir)) return;
        validateDir();
        rmSync(path, { force: true });
      } catch { throw privateError(); }
    },
  };
}

/** Loopback redirect per RFC 8252. Only one valid response may initiate an exchange. */
async function consent<T>(client: Client, timeout: number, exchange: (body: URLSearchParams, query: URLSearchParams) => Promise<T>,
  controller: AbortController, picker?: { mimeType: string; loginHint: string }): Promise<Consent<T>> {
  const verifier = random();
  const state = random();
  let resolve!: (value: T) => void;
  let reject!: (error: DriveProviderError) => void;
  const done = new Promise<T>((r, j) => { resolve = r; reject = j; });
  void done.catch(() => {});
  let settled = false;
  let claimed = false;
  let redirect: URL;
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 10_000, maxHeaderSize: 16_384 }, (req, res) => {
    function reply(ok: boolean) {
      res.writeHead(ok ? 200 : 400, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        connection: "close",
      });
      res.end(ok
        ? picker ? "Google Drive folder verified. Return to Tesseract." : "Google Drive connected. Return to Tesseract."
        : "Google Drive authorization did not complete. Check Tesseract Settings.");
    }
    if (!redirect || settled || claimed || req.method !== "GET" || req.headers.host !== redirect.host
      || !req.url?.startsWith("/callback?")) return reply(false);
    const params = new URLSearchParams(req.url.slice("/callback?".length));
    if (params.getAll("state").length !== 1 || params.get("state") !== state) return reply(false);
    if (params.has("error")) {
      reply(false);
      return finish({ error: cancelled() });
    }
    const code = params.get("code");
    if (params.getAll("code").length !== 1 || !validText(code)) return reply(false);
    claimed = true;
    void exchange(new URLSearchParams({
      ...client, grant_type: "authorization_code", code_verifier: verifier, code, redirect_uri: redirect.href,
    }), params).then(value => {
      reply(!settled);
      finish({ value });
    }, error => {
      reply(false);
      finish({ error: error instanceof DriveProviderError ? error : new DriveProviderError("auth") });
    });
  });
  server.setTimeout(60_000);
  server.unref();
  const timer = setTimeout(() => finish({ error: cancelled() }), timeout);
  timer.unref();
  function finish(result: { value: T } | { error: DriveProviderError }) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    if ("error" in result) {
      controller.abort();
      reject(result.error);
    } else resolve(result.value);
  }
  try {
    await new Promise<void>((start, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", start);
    });
    const addr = server.address();
    if (settled || !addr || typeof addr !== "object") throw cancelled();
    redirect = new URL("http://127.0.0.1:" + addr.port + "/callback");
  } catch {
    const error = new DriveProviderError("unavailable", "Local Google sign-in could not start. Try Connect again.");
    finish({ error });
    throw error;
  }
  server.on("error", () => finish({ error: new DriveProviderError("unavailable") }));
  const url = new URL(CONSENT);
  url.search = new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirect.href,
    response_type: "code", scope: SCOPE, access_type: "offline", prompt: picker ? "consent" : "consent select_account",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", state,
  }).toString();
  if (picker) {
    // Native Google Picker does not need a JS API key or any extra OAuth scopes.
    url.searchParams.set("trigger_onepick", "true");
    url.searchParams.set("allow_folder_selection", "true");
    url.searchParams.set("mimetypes", picker.mimeType);
    url.searchParams.set("login_hint", picker.loginHint);
  }
  return { url: url.href, done, cancel: () => finish({ error: cancelled() }) };
}

export function createDriveAuth(dir: string, options: DriveOptions) {
  const store = createStore(dir);
  const clientPath = options.clientPath ?? join(homedir(), ".tesseract", "google-drive-client.json");
  const fetchFn = options.fetchFn ?? fetch;
  let session: Session | undefined;
  let pending: Promise<Consent<unknown>> | undefined;
  let refreshing: Promise<Session> | undefined;
  let lifetime = new AbortController();

  function requireClient(): Client {
    const client = readClient(clientPath);
    if (!client) throw new DriveProviderError("setup");
    return client;
  }

  function driveWithToken(token: string, signal: AbortSignal): DriveRequest {
    return (url, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", "Bearer " + token);
      return request(fetchFn, url, { ...init, headers }, signal);
    };
  }

  async function exchange(client: Client, form: URLSearchParams, expected: Stored | null, signal: AbortSignal,
    verify?: (drive: DriveRequest) => Promise<void>): Promise<Session> {
    const tokens = await json(await request(fetchFn, new URL(TOKEN), {
      method: "POST", body: form, headers: { "content-type": "application/x-www-form-urlencoded" },
    }, signal));
    if (!validText(tokens.access_token) || tokens.token_type !== "Bearer"
      || (tokens.scope !== undefined && tokens.scope !== SCOPE)
      || typeof tokens.expires_in !== "number" || !Number.isSafeInteger(tokens.expires_in) || tokens.expires_in <= 0) {
      throw new DriveProviderError("auth");
    }
    const about = new URL("/drive/v3/about", API);
    about.searchParams.set("fields", "user(me,permissionId,emailAddress)");
    const authorized = driveWithToken(tokens.access_token, signal);
    const result = await json(await authorized(about));
    const user = object(result.user);
    if (user.me !== true) throw new DriveProviderError("auth");
    const account = accountIdentity(user.permissionId, user.emailAddress);
    if (expected && account.id !== expected.account.id) throw changedAccount();
    // Do not rotate saved credentials for a cancelled or invalid Picker result.
    if (verify) await verify(authorized);
    let secret: string;
    if (validText(tokens.refresh_token)) secret = await protect(tokens.refresh_token, true);
    else if ((verify || form.get("grant_type") === "refresh_token") && expected) secret = expected.secret;
    else throw new DriveProviderError("auth", "Offline access was not granted. Reconnect Google Drive and approve access.");
    if (signal.aborted) throw cancelled();
    if (requireClient().client_id !== client.client_id || store.read()?.secret !== expected?.secret) throw changedAccount();
    const stored = { clientId: client.client_id, account, secret };
    if (secret !== expected?.secret || expected.account.email !== account.email) store.write(stored);
    session = { stored, access: tokens.access_token, expires: Date.now() + Math.min(3600, tokens.expires_in) * 1000 };
    return session;
  }

  async function access(signal: AbortSignal) {
    const client = requireClient();
    const saved = store.read();
    if (!saved || signal.aborted) throw new DriveProviderError("auth");
    if (client.client_id !== saved.clientId) throw changedAccount();
    if (session && session.stored.secret === saved.secret && session.stored.account.id === saved.account.id
      && session.expires > Date.now() + 60_000) return session.access;
    if (!refreshing) {
      const work = protect(saved.secret, false).then(refresh_token =>
        exchange(client, new URLSearchParams({ ...client, refresh_token, grant_type: "refresh_token" }), saved, signal));
      refreshing = work;
      const clear = () => { if (refreshing === work) refreshing = undefined; };
      void work.then(clear, clear);
    }
    const refreshed = await refreshing;
    if (refreshed.stored.account.id !== saved.account.id || signal.aborted) throw changedAccount();
    return refreshed.access;
  }

  async function start<T>(execute: (client: Client, body: URLSearchParams, query: URLSearchParams,
    expected: Stored | null, signal: AbortSignal) => Promise<T>, pickMime?: string): Promise<Consent<T>> {
    if (pending || refreshing) throw new DriveProviderError("auth", "Another Google authorization is in progress.");
    const client = requireClient();
    const expected = store.read();
    if (pickMime && !expected) throw new DriveProviderError("auth", "Connect a Google account before choosing a Drive folder.");
    if (expected && client.client_id !== expected.clientId) throw changedAccount();
    const controller = new AbortController();
    const picker = pickMime && expected ? { mimeType: pickMime, loginHint: expected.account.email } : undefined;
    const work = consent(client, options.timeoutMs ?? 300_000, async (body, query) => {
      const scope = query.get("scope");
      if (query.getAll("scope").length > 1 || (scope !== null && scope !== SCOPE)) throw new DriveProviderError("auth");
      return execute(client, body, query, expected, controller.signal);
    }, controller, picker);
    pending = work;
    const clear = () => { if (pending === work) pending = undefined; };
    void work.then(auth => auth.done.then(clear, clear), clear);
    return work;
  }

  return {
    state() {
      const configured = readClient(clientPath) !== null;
      return { configured, account: store.read()?.account ?? null };
    },
    connect(): Promise<Consent> {
      return start(async (client, body, _query, expected, signal) => {
        await exchange(client, body, expected, signal);
      });
    },
    pick<T>(picker: Pick<T>): Promise<Consent<T>> {
      return start(async (client, body, query, expected, signal) => {
        const ids = query.getAll("picked_file_ids");
        if (ids.length !== 1 || ids[0] === "root" || !/^[A-Za-z0-9_-]{1,200}$/.test(ids[0]!)) {
          throw new DriveProviderError("folder", "Choose one private writable folder in Google Drive.");
        }
        let selected!: T;
        await exchange(client, body, expected, signal, async drive => { selected = await picker.validate(ids[0]!, drive); });
        return selected;
      }, picker.mimeType);
    },
    async disconnect() {
      // Local logout only. Revoking the whole Google grant could break other devices.
      lifetime.abort();
      lifetime = new AbortController();
      const active = pending;
      session = undefined;
      refreshing = undefined;
      if (active) await active.then(auth => auth.cancel(), () => {});
      store.remove();
    },
    async drive(url: URL, init: RequestInit = {}) {
      const signal = lifetime.signal;
      try {
        return await driveWithToken(await access(signal), signal)(url, init);
      } catch (error) {
        if (error instanceof DriveProviderError && error.code === "auth") session = undefined;
        throw error;
      }
    },
  };
}
