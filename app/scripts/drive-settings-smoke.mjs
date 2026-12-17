// Compiled app, disposable workspaces and a synthetic Google API. No external accounts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const driver = process.env.TESSERACT_PLAYWRIGHT_ENTRY;
assert(driver, "Provide an isolated Playwright Core installation");
const { chromium } = await import(pathToFileURL(resolve(driver)).href);
const root = await mkdtemp(join(tmpdir(), "tesseract-drive-smoke-"));
const remote = join(root, "fake-drive.json");
const counters = async () => JSON.parse(await readFile(remote, "utf8"));
const capture = process.env.TESSERACT_STUDIO_EVIDENCE;
const fixture = new URL("./drive-google-fixture.mjs", import.meta.url).href;
const bundle = fileURLToPath(new URL("../apps/server/dist/server.mjs", import.meta.url));
const sensitive = /synthetic-(?:access|refresh|secret|code)|[?&](?:state|code_challenge)=/;
const note = { id: "drive-proof", title: "A synthetic note on two computers" };
let browser, step = "start";

async function until(read) {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (value) return value;
    await delay(80);
  }
  throw Error("Condition not met");
}

async function launch(name, test) {
  step = name + ": launch";
  const home = join(root, name);
  await mkdir(join(home, "workspace"), { recursive: true, mode: 0o700 });
  const settings = join(home, ".tesseract");
  await mkdir(settings, { recursive: true, mode: 0o700 });
  const file = join(settings, "google-drive-client.json");
  const install = () => writeFile(file, JSON.stringify({ installed: {
    client_id: "000000000000-demo.apps.googleusercontent.com", client_secret: "synthetic-secret",
  } }), { mode: 0o600, flag: "wx" });
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = String(socket.address().port);
  await new Promise(resolve => socket.close(resolve));
  const base = "http://127.0.0.1:" + port;
  const launchId = randomUUID();
  const child = spawn(process.execPath, ["--import", fixture, bundle, "--desktop", "--port", port, "--data", join(home, "workspace")],
    { cwd: root, env: { HOME: home, USERPROFILE: home, PATH: "", TMPDIR: root, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home,
      TESSERACT_SUPERVISED: "1", TESSERACT_LAUNCH_ID: launchId } });
  const exited = once(child, "close");
  child.stdin.on("error", () => {});
  let log = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => { log += bytes; });
  let context;
  const api = async (path, body, origin = base, status = body ? 201 : 200) => {
    const result = await fetch(base + "/api/" + path, { signal: AbortSignal.timeout(5000), redirect: "error",
      ...(body && { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) }) });
    assert.equal(result.status, status);
    const text = await result.text();
    assert(!sensitive.test(text));
    return JSON.parse(text);
  };
  try {
    const info = await until(async () => {
      assert(child.exitCode === null && child.signalCode === null);
      return api("session").catch(() => null);
    });
    assert(info.local && info.desktop?.launchId === launchId && info.desktop.release === "1.0.2");
    context = await browser.newContext({ serviceWorkers: "block", reducedMotion: "reduce" });
    let violations = 0;
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin === base) return route.continue();
      violations++;
      return route.abort();
    });
    // Confirm the UI hands off a real authorization URL, but never navigate to it.
    await context.addInitScript(() => { window.open = url => { window.testLogin = url; return null; }; });
    const page = await context.newPage();
    page.on("pageerror", () => violations++);
    page.setDefaultTimeout(12_000);
    const card = page.locator(".panel").filter({ has: page.getByRole("heading", { name: /^Google Drive$/i }) });
    const button = name => card.getByRole("button", { name, exact: true });
    const connect = async (picker = false, cancelPicker = false) => {
      step = name + (picker ? ": folder Picker handoff" : ": desktop OAuth handoff");
      await page.evaluate(() => { window.testLogin = null; });
      await button(picker ? "Choose from Google Drive" : "Connect Google Drive").click();
      await page.waitForFunction(() => !!window.testLogin);
      const grant = new URL(await page.evaluate(() => window.testLogin));
      assert(grant.origin === "https://accounts.google.com" && grant.pathname === "/o/oauth2/v2/auth");
      const query = grant.searchParams;
      assert(query.get("scope") === "https://www.googleapis.com/auth/drive.file");
      assert(query.get("state") && query.get("code_challenge_method") === "S256" && query.get("code_challenge"));
      if (picker) {
        assert.equal(query.get("trigger_onepick"), "true");
        assert.equal(query.get("allow_folder_selection"), "true");
        assert.equal(query.get("mimetypes"), "application/vnd.google-apps.folder");
        assert.equal(query.get("prompt"), "consent");
      } else assert(!query.has("trigger_onepick"));
      const callback = new URL(query.get("redirect_uri"));
      assert(callback.protocol === "http:" && callback.hostname === "127.0.0.1" && Number(callback.port) > 0 &&
        callback.pathname === "/callback" && !callback.username && !callback.password && !callback.hash && !callback.search);
      callback.search = new URLSearchParams({ state: query.get("state"),
        ...(cancelPicker ? { error: "access_denied" } : { code: "synthetic-code" }) }).toString();
      if (picker && !cancelPicker) callback.searchParams.set("picked_file_ids", "folder_A");
      const response = await fetch(callback, { signal: AbortSignal.timeout(5000), redirect: "error" });
      assert.equal(response.status, cancelPicker ? 400 : 200);
      await response.text();
      await card.getByText("learner@example.invalid", { exact: true }).waitFor();
    };
    await test({ page, card, button, api, connect, install, base });
    assert.equal(violations, 0, "Browser error or external request");
    assert.equal((await counters()).rejected, 0, "Unexpected fetch in supervised child");
  } finally {
    await context?.close().catch(() => {});
    if (child.stdin.writable) child.stdin.end("QUIT\n");
    const guard = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { assert.deepEqual(await exited, [0, null]); } finally { clearTimeout(guard); }
    assert(!sensitive.test(log), "OAuth material was printed");
  }
}

try {
  await writeFile(remote, JSON.stringify({ files: [], listings: 0, downloads: 0, refreshes: 0, rejected: 0 }), { mode: 0o600 });
  browser = await chromium.launch({ headless: true, executablePath: process.env.TESSERACT_CHROMIUM });
  let lastSync;
  await launch("sender", async ({ page, card, button, api, connect, install, base }) => {
    step = "disconnected by default";
    await api("notes", note);
    await page.goto(base + "/settings");
    await card.getByText("Advanced setup", { exact: true }).click();
    assert((await card.locator("code").innerText()).endsWith("google-drive-client.json"));
    await install();
    await button("Check setup").click();
    await connect();
    step = "create a private folder, waiting for explicit sync";
    await button("Create a new folder").click();
    await card.getByLabel("New folder name in My Drive").fill("Study on both");
    await button("Create folder").click();
    await button("Sync now").waitFor();
    await api("drive/sync", {}, "https://invalid.example", 403);
    await card.getByText(/no study data has been uploaded/i).waitFor();
    assert.equal((await api("drive")).initialUploadPending, true);
    assert.equal((await counters()).files.length, 0);
  });
  await launch("sender", async ({ page, card, button, api, base }) => {
    step = "reopening a newly linked folder does not upload before first Sync now";
    await page.goto(base + "/settings");
    await card.getByText(/no study data has been uploaded/i).waitFor();
    assert.equal((await api("drive")).initialUploadPending, true);
    assert.equal((await counters()).files.length, 0);
    step = "manual upload";
    await button("Sync now").click();
    await card.getByText(/Last sync:/).waitFor();
    const status = await api("drive");
    assert(!status.busy && !status.error && status.folder?.id === "folder_A" && status.lastSync && !status.initialUploadPending);
    lastSync = status.lastSync;
    if (capture) {
      for (const [theme, width] of [["light", 1280], ["dark", 390]]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), theme === "dark");
        await card.screenshot({ path: join(capture, "drive-" + theme + ".png") });
        assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      }
    }
  });
  const sent = await counters();
  assert(sent.files.some(f => f.meta.name.startsWith("tesseract-blob-")));
  assert(sent.files.filter(f => f.meta.name.startsWith("tesseract-v1-root-")).length === 1);
  await launch("sender", async ({ api }) => {
    step = "automatic sync without opening Settings";
    await until(async () => {
      const current = await api("drive");
      assert(!current.error);
      return !current.busy && !!current.lastSync && current.lastSync !== lastSync;
    });
  });
  const restarted = await counters();
  assert(restarted.refreshes > sent.refreshes && restarted.listings > sent.listings);
  assert(restarted.files.length === sent.files.length && restarted.downloads === sent.downloads);
  await launch("receiver", async ({ page, card, button, api, connect, install, base }) => {
    await install();
    await page.goto(base + "/settings");
    await connect();
    step = "dismissed Picker leaves normal folder choices available";
    await connect(true, true);
    await button("Choose from Google Drive").waitFor();
    assert(await button("Create a new folder").isEnabled());
    assert.equal(await button("Reconnect Google Drive").count(), 0);
    assert.equal((await api("drive")).folder, null);
    step = "choose an existing authorized folder";
    await card.getByRole("combobox", { name: "Drive folder", exact: true }).selectOption("id:folder_A");
    assert.equal((await api("notes")).length, 0);
    await button("Choose folder").click();
    step = "new workspace loads the verified copy without manual transfer";
    await until(async () => (await api("notes")).some(n => n.id === note.id && n.title === note.title));
    await card.getByText(/Last sync:/).waitFor();
    assert.equal(await button("Use on this PC").count(), 0);
    assert.deepEqual((await counters()).files, sent.files, "Choosing the existing folder must not upload");
    step = "disconnect this computer";
    await button("Disconnect").click();
    await button("Connect Google Drive").waitFor();
    assert.equal((await api("drive")).account, null);
    assert.equal((await api("notes")).length, 1);
    // Reconnect into the same local data and explicitly authorize the private folder in Picker.
    await connect();
    await connect(true);
    await button("Sync now").waitFor();
    assert.equal((await api("drive")).folder?.id, "folder_A");
  });
  assert.deepEqual((await counters()).files, sent.files);
  console.log(JSON.stringify({ transport: "synthetic", desktopProfiles: 2, create: true, choose: true, picker: true,
    cancelledPickerPreservesChoices: true, manual: true,
    firstUploadRequiresManualSync: true, startup: true, unchangedPayload: 0, autoRestore: true, restoredNotes: 1, disconnect: true }));
} catch (error) {
  // Never let a URL, OAuth code, request body, account, path, or trace escape into the job log.
  const line = String(error.stack).match(/drive-settings-smoke\.mjs:(\d+)/)?.[1];
  throw Error("Compiled Drive smoke failed at " + step + (line ? " (line " + line + ")" : ""));
} finally {
  await browser?.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
}
