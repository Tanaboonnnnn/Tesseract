import { createCipheriv, createECDH, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Consent } from "./drive-provider-auth.ts";
import { DriveProviderError, object } from "./drive-provider-http.ts";
import type { DriveBrowserPickerConfig } from "./drive-release-config.ts";

const PATH = "/drive-picker";
const MIME = "application/vnd.google-apps.folder";
const PROOF_CONTEXT = "Tesseract Drive Picker v1 handoff";
const KEY_CONTEXT = "Tesseract Drive Picker v1 access envelope";
const FAILED = () => new DriveProviderError("picker");
const cancelled = () => new DriveProviderError("picker", "Folder selection was cancelled or timed out. You can still create or reuse a folder.");
const idValid = (id: unknown): id is string => typeof id === "string" && id !== "root" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
const nonce = () => randomBytes(32).toString("base64url");

const CONFIG_SCRIPT = String.raw`
  (() => {
    "use strict";
    const key = location.hash.slice(1);
    const validKey = /^[A-Za-z0-9_-]{43}$/.test(key);
    history.replaceState(null, "", location.pathname);
    const status = document.getElementById("status");
    const open = document.getElementById("open");
    const cancel = document.getElementById("cancel");
    let ended = false;
    function display(text) { status.textContent = text; }
    function from64(value) {
      const v = value.replaceAll("-", "+").replaceAll("_", "/");
      return Uint8Array.from(atob(v.padEnd(Math.ceil(v.length / 4) * 4, "=")), c => c.charCodeAt(0));
    }
    const to64 = value => btoa(String.fromCharCode(...new Uint8Array(value))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const bytes = text => new TextEncoder().encode(text);
    const salt = validKey ? from64(key) : null;
    let verifier;
    async function call(path, payload = {}) {
      const route = location.pathname + path, body = JSON.stringify(payload);
      verifier ??= crypto.subtle.importKey("raw", salt, {name:"HMAC", hash:"SHA-256"}, false, ["sign"]);
      const proof = to64(await crypto.subtle.sign("HMAC", await verifier, bytes("${PROOF_CONTEXT}\n" + route + "\n" + body)));
      return fetch(route, {
        method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
        headers: {"Content-Type": "application/json", "X-Tesseract-Picker": proof},
        body,
      });
    }
    async function browserSession() {
      const pair = await crypto.subtle.generateKey({name:"ECDH", namedCurve:"P-256"}, false, ["deriveBits"]);
      const browserKey = to64(await crypto.subtle.exportKey("raw", pair.publicKey));
      const reply = await call("/session", { browserKey });
      if (!reply.ok) throw new Error();
      const session = await reply.json();
      const sidecarKey = await crypto.subtle.importKey("raw", from64(session.sidecarKey), {name:"ECDH",namedCurve:"P-256"}, false, []);
      const shared = await crypto.subtle.deriveBits({name:"ECDH",public:sidecarKey}, pair.privateKey, 256);
      const keyMaterial = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
      const secret = await crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt,info:bytes("${KEY_CONTEXT}")},
        keyMaterial, {name:"AES-GCM",length:256}, false, ["decrypt"]);
      const token = await crypto.subtle.decrypt({name:"AES-GCM",iv:from64(session.iv),additionalData:bytes("${KEY_CONTEXT}")},
        secret, from64(session.sealed));
      return { ...session, accessToken:new TextDecoder().decode(token) };
    }
    async function finish(payload, message) {
      if (ended) return;
      ended = true;
      open.disabled = true;
      cancel.disabled = true;
      display(message || "Checking the selected folder…");
      try {
        const result = await call("/result", payload);
        display(await result.text());
      } catch {
        display("Google Drive folder selection did not finish. Return to Tesseract.");
      }
    }
    function failed() { void finish({failed:true}); }
    cancel.addEventListener("click", () => { void finish({cancel:true}); });
    if (!validKey || !globalThis.crypto?.subtle) {
      cancel.disabled = true;
      display("Start folder selection again in Tesseract.");
      return;
    }
    open.disabled = false;
    open.addEventListener("click", async () => {
      open.disabled = true;
      display("Opening Google Drive…");
      let loading = null;
      function stopLoading() { clearTimeout(loading); }
      try {
        // The request has no secrets in its URL. A fresh scoped access token is
        // delivered in this dedicated browser only, and only to the user action.
        const script = document.createElement("script");
        script.src = "https://apis.google.com/js/api.js";
        script.referrerPolicy = "origin";
        loading = setTimeout(failed, 15_000);
        script.onerror = () => { stopLoading(); failed(); };
        script.onload = () => {
          if (ended) return;
          if (!window.gapi || typeof gapi.load !== "function") { stopLoading(); failed(); return; }
          gapi.load("picker", async () => {
            stopLoading();
            if (ended) return;
            try {
              const session = await browserSession();
              if (ended) return;
              const p = google.picker;
              const view = new p.DocsView(p.ViewId.FOLDERS)
                .setIncludeFolders(true).setSelectFolderEnabled(true).setOwnedByMe(true)
                .setMimeTypes(session.mimeType).setMode(p.DocsViewMode.LIST);
              new p.PickerBuilder()
                .setOrigin(location.origin).setAppId(session.projectNumber).setDeveloperKey(session.apiKey)
                .setOAuthToken(session.accessToken).setSelectableMimeTypes(session.mimeType).addView(view)
                .setCallback((result) => {
                  if (result.action === p.Action.CANCEL) { void finish({cancel:true}); return; }
                  if (p.Action.ERROR && result.action === p.Action.ERROR) { failed(); return; }
                  if (result.action !== p.Action.PICKED) return;
                  const d = result.docs;
                  if (!Array.isArray(d) || d.length !== 1 || typeof d[0].id !== "string") { failed(); return; }
                  void finish({id:d[0].id});
                }).build().setVisible(true);
              display("Select one private folder you own in My Drive.");
            } catch { failed(); }
          });
        };
        document.head.append(script);
      } catch { stopLoading(); failed(); }
    });
  })();
`;

function page(scriptNonce: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tesseract • Google Drive</title></head>
    <body><main><h1>Choose a Google Drive folder</h1><p id="status" role="status">Select a private folder that you own in My Drive.</p>
    <button id="open" type="button" disabled>Open Google Drive</button> <button id="cancel" type="button">Cancel</button></main>
    <script nonce="${scriptNonce}">${CONFIG_SCRIPT}</script></body></html>`;
}

async function readPayload(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 512) throw FAILED();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** The public desktop shell only gets a one-time page capability, never a Google token.
 * Serve the picker on a separate, temporary origin, for one local in-browser transaction.
 */
export async function openDriveBrowserPicker<T>(
  config: DriveBrowserPickerConfig, timeout: number,
  acquire: (signal: AbortSignal) => Promise<string>, verify: (id: string, signal: AbortSignal) => Promise<T>,
): Promise<Consent<T>> {
  const key = nonce(), scriptNonce = nonce(), salt = Buffer.from(key, "base64url");
  const controller = new AbortController();
  let resolve!: (folder: T) => void, reject!: (error: DriveProviderError) => void;
  const done = new Promise<T>((r, j) => { resolve = r; reject = j; });
  void done.catch(() => {});
  let url: URL | undefined;
  let settled = false, issuing = false, issued = false, completing = false;
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000, maxHeaderSize: 8_192 }, (req, res) => {
    const reply = (status: number, type: string, body: string) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, {
        "Content-Type": type, "Cache-Control": "no-store", "Referrer-Policy": "origin",
        "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Cross-Origin-Opener-Policy": "same-origin",
        "Content-Security-Policy": "default-src 'none'; script-src 'nonce-" + scriptNonce + "' https://apis.google.com; "
          + "style-src 'unsafe-inline'; connect-src 'self' https://apis.google.com; "
          + "frame-src https://docs.google.com https://drive.google.com https://accounts.google.com; "
          + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        Connection: "close",
      });
      res.end(body);
    };
    const text = (status: number, message: string) => reply(status, "text/plain; charset=utf-8", message);
    const denied = () => text(403, "Start folder selection in the Tesseract desktop app.");
    if (!url || settled || req.headers.host !== url.host) return denied();
    if (req.method === "GET" && req.url === PATH) {
      return reply(200, "text/html; charset=utf-8", page(scriptNonce));
    }
    const supplied = req.headers["x-tesseract-picker"];
    if (req.method !== "POST" || req.headers.origin !== url.origin || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")
      || !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "") || typeof supplied !== "string"
      || !/^[A-Za-z0-9_-]{43}$/.test(supplied)) return denied();
    const path = req.url;
    if (path !== PATH + "/session" && path !== PATH + "/result") return denied();

    void (async () => {
      const payload = await readPayload(req).catch(() => null);
      if (!payload) return denied();
      const proof = createHmac("sha256", salt).update(PROOF_CONTEXT + "\n" + path + "\n").update(payload).digest("base64url");
      if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(proof))) return denied();
      let data;
      try { data = object(JSON.parse(payload.toString("utf8"))); } catch { return denied(); }
      if (settled) return denied();
      if (path === PATH + "/session") {
        const browserKey = data.browserKey;
        if (issuing || completing || Object.keys(data).length !== 1
          || typeof browserKey !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(browserKey)) return denied();
        const publicPoint = Buffer.from(browserKey, "base64url");
        if (publicPoint.length !== 65 || publicPoint[0] !== 4 || publicPoint.toString("base64url") !== browserKey) return denied();
        // The bootstrap uses two independent ephemeral P-256 keys so no bearer
        // appears in HTTP, even if an observer also sees the bootstrap URL.
        const ephemeral = createECDH("prime256v1");
        const sidecarKey = ephemeral.generateKeys("base64url", "uncompressed");
        let material: Buffer;
        try { material = ephemeral.computeSecret(publicPoint); } catch { return denied(); }
        const secret = Buffer.from(hkdfSync("sha256", material, salt, KEY_CONTEXT, 32));
        issuing = true;
        try {
          const token = await acquire(controller.signal);
          if (settled || completing) return denied();
          const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", secret, iv);
          cipher.setAAD(Buffer.from(KEY_CONTEXT, "utf8"));
          const sealed = Buffer.concat([cipher.update(token, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
          issued = true;
          reply(200, "application/json; charset=utf-8",
            JSON.stringify({ ...config, mimeType: MIME, sidecarKey, iv: iv.toString("base64url"), sealed }));
        } finally {
          material.fill(0);
          secret.fill(0);
        }
        return;
      }
      if (completing || Object.keys(data).length !== 1) return denied();
      if (data.cancel === true || data.failed === true) {
        text(200, data.cancel ? "Folder selection was cancelled. Return to Tesseract." : "Google Drive could not open the folder chooser. Return to Tesseract.");
        finish(data.cancel ? cancelled() : FAILED());
        return;
      }
      if (!issued) return denied();
      if (!idValid(data.id)) {
        text(400, "Choose one private folder in My Drive. Return to Tesseract.");
        finish(new DriveProviderError("folder"));
        return;
      }
      completing = true;
      const selected = await verify(data.id, controller.signal);
      if (settled) return denied();
      text(200, "Google Drive folder verified. Return to Tesseract.");
      finish(undefined, selected);
    })().catch(error => {
      text(400, "Google Drive folder selection did not finish. Check Tesseract Settings.");
      finish(error instanceof DriveProviderError ? error : FAILED());
    });
  });
  server.setTimeout(20_000);
  server.unref();
  const timer = setTimeout(() => finish(cancelled()), timeout);
  timer.unref();
  function finish(error?: DriveProviderError, value?: T) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    controller.abort();
    server.close();
    if (error) reject(error); else resolve(value as T);
  }
  try {
    await new Promise<void>((start, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", start);
    });
    const address = server.address();
    if (settled || !address || typeof address !== "object" || address.port < 1024) throw FAILED();
    url = new URL("http://127.0.0.1:" + address.port + PATH + "#" + key);
  } catch {
    const failure = FAILED();
    finish(failure);
    throw failure;
  }
  server.on("error", () => finish(FAILED()));
  return { url: url.href, done, cancel: () => finish(cancelled()) };
}
