#!/usr/bin/env node
/**
 * node src/main.ts [--data <dir>] [--port 4320] [--lan] [--allow-host a,b] [--reset-token] [--idle-exit <min>] [--restore-preview]
 *
 * Default: listens on 127.0.0.1 only — nothing else on the network can reach it.
 * --lan:   also listens on this machine's network addresses (Wi-Fi, Tailscale) for your phone.
 *          Other devices must pair once with the access token printed at start.
 * --allow-host: extra Host names to answer to, e.g. a Tailscale name used with `tailscale serve`.
 * Env: PORT, BRAIN_DATA_DIR, BRAIN_GIT_COMMIT=1
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { desktopIdentity } from "../../../scripts/desktop-identity.ts";
import { serve } from "@hono/node-server";
import { Store } from "@tesseract/core";
import { googleService } from "@tesseract/gcal";
import { DriveSync } from "./drive-sync.ts";
import { createApp } from "./app.ts";
import { windowControl } from "./window.ts";
import { remoteControl } from "./remote.ts";
import { geminiControl } from "./gemini/control.ts";
import { localMcpControl, windowsLocalMcpPersistence } from "./local-mcp.ts";
import { phoneAddresses, phoneControl } from "./phone.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

/** Token lives outside the repo and data folder, so it is never committed. */
function loadToken(reset: boolean): string {
  const dir = join(homedir(), ".tesseract");
  const file = join(dir, "token");
  if (!reset && existsSync(file)) {
    const saved = readFileSync(file, "utf8").trim();
    if (saved.length >= 32) return saved;
  }
  mkdirSync(dir, { recursive: true });
  const token = randomBytes(24).toString("base64url");
  writeFileSync(file, token + "\n", { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows: ACLs of the user profile apply */
  }
  return token;
}

function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i!.address);
}

const port = Number(arg("--port") ?? process.env.PORT ?? 4320);
const preview = flag("--restore-preview");
const dataDir = arg("--data");
if (preview && (!dataDir || dataDir.startsWith("--") || ["--lan", "--desktop", "--allow-host", "--reset-token"].some(flag))) {
  throw new Error("Restore preview requires explicit --data and loopback only");
}
const supervised = process.env.TESSERACT_SUPERVISED === "1";
const webOverride = process.env.TESSERACT_WEB_DIR;
if (webOverride !== undefined && (!isAbsolute(webOverride) || !existsSync(join(webOverride, "index.html")))) {
  throw new Error("TESSERACT_WEB_DIR must be an absolute built web directory containing index.html");
}
const webDir = webOverride ?? resolve(import.meta.dirname, "../../web/dist");
const store = new Store({ agent: "web-ui", dataDir, readOnly: preview, gitCommit: !preview && process.env.BRAIN_GIT_COMMIT === "1", failFastWhenBusy: true });

// Google Calendar: syncs at start and every 15 min while running (once connected).
const google = preview ? undefined : googleService(store);
google?.startAutoSync(15);

const extraHosts = (arg("--allow-host") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
// Remote access (off by default): tunnel-client child process, stopped with the server.
const remote = preview ? undefined : remoteControl({ dataDir: store.dataDir });
const localMcp = preview ? undefined : localMcpControl(new Store({dataDir:store.dataDir,agent:"mcp-local-http",gitCommit:process.env.BRAIN_GIT_COMMIT==="1",failFastWhenBusy:true}), flag("--desktop")?windowsLocalMcpPersistence(store.dataDir):undefined);
const gemini = preview ? undefined : geminiControl(new Store({dataDir:store.dataDir,agent:"remote-gemini",gitCommit:process.env.BRAIN_GIT_COMMIT==="1",failFastWhenBusy:true}));
const windowCtl = preview ? undefined : windowControl();

/** LAN mode (phone & tablet). Starts from --lan; the desktop switch changes it in-process. */
const mode = { lan: flag("--lan"), addresses: [] as string[], token: undefined as string | undefined };
function setMode(lan: boolean, resetToken = false) {
  mode.lan = lan;
  mode.addresses = lan ? lanAddresses() : [];
  mode.token = lan ? loadToken(resetToken) : undefined;
}
setMode(mode.lan, flag("--reset-token"));

// Phone & tablet switch: only in the desktop app (the launcher also reads the saved choice at the next start).
const phone = flag("--desktop")
  ? phoneControl({
      state: () => ({ on: mode.lan, urls: mode.lan ? phoneAddresses(networkInterfaces()).map((a) => `http://${a}:${port}`) : [], token: mode.token }),
      // after the HTTP reply has gone out
      apply: (on) => setTimeout(() => relisten(on), 300),
    })
  : undefined;

const desktopBase = !preview && flag("--desktop") && process.argv[1] && existsSync(join(webDir,"index.html"))
  ? desktopIdentity(process.argv[1], webDir, store.dataDir) : undefined;
// A prototype shell must positively identify its own freshly started listener.
const launchId = supervised ? process.env.TESSERACT_LAUNCH_ID : undefined;
if (launchId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(launchId)) {
  throw new Error("Invalid prototype launch ID");
}
const desktop = desktopBase && (launchId === undefined ? desktopBase : { ...desktopBase, launchId });

// No automatic egress in source previews, CLI, remote MCP or non-desktop hosts.
const drive = desktop && supervised && !preview
  ? new DriveSync(store.dataDir, {calendarLinked:()=>google?.status().connected??false}) : undefined;

function buildApp() {
  return createApp(store, {
    allowedHosts: [
      `localhost:${port}`,
      `127.0.0.1:${port}`,
      // Vite dev server proxies /api here.
      "localhost:5180",
      "127.0.0.1:5180",
      ...mode.addresses.map((a) => `${a}:${port}`),
      ...extraHosts,
    ],
    webDir,
    recoveryPreview: preview,
    desktop,
    token: mode.token,
    google,
    window: windowCtl,
    remote,
    localMcp,
    gemini,
    phone,
    drive,
  });
}
let app = buildApp();
process.on("exit", () => remote?.dispose());
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  // A remote client may keep a connection open. Never wait forever to release our own ports.
  const deadline = setTimeout(() => {
    console.error("Sidecar shutdown deadline expired with work still in progress.");
    process.exit(1);
  }, 2500);
  // A request waiting for the workspace lock can finish after close() checks idle sockets.
  // Drain newly idle keep-alive connections without cutting off the in-flight response.
  const drain = setInterval(() => server.closeIdleConnections?.(), 50);
  try {
    const drained = new Promise<void>((done) => server.close(() => done()));
    // close() preserves remembered links; stop() and Gemini disconnect() change saved settings.
    await Promise.all([drained, localMcp?.close({ drain: true }), google?.stopSync()]);
    process.exit(0);
  } catch (error) {
    console.error("Sidecar shutdown failed:", error);
    process.exit(1);
  } finally {
    clearInterval(drain);
    clearTimeout(deadline);
  }
}
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { void shutdown(); });

// --idle-exit <minutes>: quit after this long without requests (desktop launcher restarts it).
// An open app window pings /api/session every few minutes, so this only fires once it is closed.
const idleMinutes = Number(arg("--idle-exit") ?? 0);
let lastRequest = Date.now();
if (idleMinutes > 0) {
  setInterval(() => {
    // While remote access is on, ChatGPT needs this server even with the window closed.
    if (Date.now() - lastRequest > idleMinutes * 60_000 && !remote?.state().on && !localMcp?.state().on && !gemini?.running()) {
      console.log(`Idle for ${idleMinutes} min, exiting.`);
      void shutdown();
    }
  }, 30_000).unref();
}
const fetch: typeof app.fetch = (req, ...rest) => {
  if (closing) return new Response("Tesseract is shutting down.", { status: 503, headers: { Connection: "close" } });
  lastRequest = Date.now();
  return app.fetch(req, ...rest);
};

function listen() {
  const s = serve({ fetch, port, hostname: mode.lan ? "0.0.0.0" : "127.0.0.1" }, () => {
    console.log(`Tesseract → http://localhost:${port}`);
    console.log(`Data: ${store.dataDir}`);
    if (mode.lan) {
      console.log("\nOn your phone (same Wi-Fi or Tailscale):");
      for (const a of mode.addresses) console.log(`  http://${a}:${port}`);
      for (const h of extraHosts) console.log(`  https://${h}`);
      console.log(`\nAccess token (pair each device once): ${mode.token}`);
      console.log("Keep it private. New token: add --reset-token (paired devices must pair again).");
    }
  });
  return s as typeof s & { closeAllConnections?: () => void; closeIdleConnections?: () => void };
}
let server = listen();
server.once("listening", () => {
  if (closing) return;
  void localMcp?.restore();
  void gemini?.restore();
  // Only once per desktop launch, after listen. Rebinding the phone port must not resync.
  setImmediate(()=>{ if(!closing) drive?.start(); });
});
if (supervised) {
  // This pipe belongs to the GUI server only; external MCP clients own their own stdio.
  let line = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    for (const c of chunk) {
      if (c === "\n") {
        if (line === "QUIT" || line === "QUIT\r") void shutdown();
        line = "";
      } else if (line.length < 6) line += c;
    }
  });
  process.stdin.once("end", () => { void shutdown(); });
  process.stdin.once("error", () => { void shutdown(); });
}

/** Phone switch: rebuild the app for the new mode and listen again on the new address — no process restart. */
function relisten(lan: boolean) {
  if (closing) return;
  setMode(lan);
  app = buildApp();
  const old = server;
  old.close(() => {
    if (closing) return;
    server = listen();
    server.on("error", (e) => {
      // e.g. the LAN address can't be bound: fall back to this computer only, so the app keeps working
      console.error("Could not listen:", e);
      if (mode.lan) relisten(false);
    });
  });
  old.closeAllConnections?.();
}
