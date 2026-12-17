// Exercise the exact installed Node/backend/assets on isolated profiles.
// Transport-only preload replaces Google fetch; this does not prove live Google or native Picker.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [payload, arg2, arg3, extra] = process.argv.slice(2);
const shortProbe = arg2 === "--win-dpapi-preflight" && arg3 === undefined;
const mode = shortProbe ? arg2 : arg3;
const preflight = mode === "--win-dpapi-preflight";
const sourceSmoke = mode === "--source-test";
const suppliedBuild = shortProbe ? undefined : arg2;
const nativeAllowed = process.env.TESSERACT_INSTALLER_SMOKE === "1" &&
  process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
assert(extra === undefined && typeof payload === "string" && isAbsolute(payload));
assert(shortProbe || /^[a-f0-9]{64}$/.test(suppliedBuild ?? ""));
assert(sourceSmoke || (mode === undefined || preflight) && nativeAllowed,
       "Native smoke requires the explicitly enabled disposable CI runner");
assert(!preflight || process.platform === "win32", "DPAPI preflight requires a Windows hosted runner");
assert(!sourceSmoke || process.platform !== "win32", "Windows requires the hosted staged or installed DPAPI helper");
const runtime = sourceSmoke ? process.execPath : join(payload, "node", process.platform === "win32" ? "node.exe" : "node");
const backend = join(payload, "backend", "server.mjs"), webIndex = join(payload, "web", "index.html");
for (const file of [runtime, backend, webIndex]) assert((await lstat(file)).isFile());
let build = suppliedBuild;
if (preflight) {
  // Same build identity as the launcher; no arbitrary target or live provider.
  const hash = createHash("sha256");
  for (const file of [backend, webIndex]) {
    const bytes = await readFile(file);
    hash.update(String(bytes.length) + ":").update(bytes);
  }
  build = hash.digest("hex");
  assert(!suppliedBuild || suppliedBuild === build, "Staged build identity mismatch");
}
const baseTemp = await realpath(sourceSmoke ? tmpdir() : process.env.RUNNER_TEMP);
const root = await mkdtemp(join(baseTemp, "tesseract-drive-smoke-"));
const remote = join(root, "fake-drive.json"), modeFile = join(root, "synthetic-mode.txt");
const manifestCount = db => db.files.filter(f => /^tesseract-v1-(root|[a-f0-9]{64})-[a-f0-9]{64}\.json$/.test(f.meta.name)).length;
const counters = async () => JSON.parse(await readFile(remote, "utf8"));
const transport = new URL("./installed-drive-transport.mjs", import.meta.url).href;
const sensitive = /synthetic-(?:access|refresh|secret|code)|[?&](?:state|code_challenge)=/;
const noteId = "native-drive-proof";
const asset = Buffer.from("89504e470d0a1a0a0001020304050607", "hex");
const assetName = "ภาพ ทดสอบ.png";
const account = "learner@example.invalid";
const quizId = "2026-11-23-kubernetes-deployments";
const quizAnswers = [1, null, 0, null];
const courseId = "native-drive-partial", lessonId = "lesson";
const lessonAnswers = { multiple: [0, 2], explain: "เริ่มตอบข้ามเครื่อง แต่ยังไม่ได้ส่ง" };
const lessonFixture = {
  schema_version: 1, course_id: courseId, title: "Native Drive partial answers", language: "en",
  sources: [{ id: "fixture", title: "Synthetic", url: "https://example.invalid/reference", accessed_on: "2026-01-01",
    rights: "reference-only", summary: "Fixture only." }],
  lessons: [{ id: lessonId, title: "First lesson", objective: "Verify unfinished answers", source_ids: ["fixture"],
    blocks: [{ type: "text", markdown: "Synthetic." }],
    questions: [
      { id: "single", type: "single", prompt: "Choose A.", choices: ["A", "B"], correct: [0], explanation: "A." },
      { id: "multiple", type: "multi", prompt: "Choose A and C.", choices: ["A", "B", "C"], correct: [0, 2], explanation: "A and C." },
      { id: "explain", type: "explain", prompt: "Explain this.", rubric: ["Uses an example"], model_answer: "One example." },
    ] }],
};
let step = "fixture", lastIssue = null, lastCallback = null, nativeHelper;
const setMode = value => writeFile(modeFile, value);
const safeIssues = new Set(["setup", "auth", "auth-cancelled", "picker", "offline", "folder", "quota", "corrupt",
  "unavailable", "local-space", "local-permission", "local-busy", "local-limit", "local-visual", "local-asset",
  "local-reference", "local-classroom", "local-path", "local-invalid", "local", "internal", "conflict"]);
function rememberIssue(state) {
  const code = state?.error?.code;
  if (code) lastIssue = safeIssues.has(code) ? code : "other";
}
function freshRemote() {
  return writeFile(remote, JSON.stringify({ files: [], listings: 0, downloads: 0, refreshes: 0, grantCodes: 0, rejected: 0 }), { mode: 0o600 });
}
const defaultProfile = process.platform === "win32" ? "launcher-profile" : "legacy-collapsed";

async function sterileEnv(home, launchId, profile) {
  if (profile === "legacy-collapsed") {
    // Retain the prior private profile shape for comparison, using the same native helper.
    const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: "",
      TMPDIR: root, TEMP: root, TMP: root, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home };
    for (const name of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) if (process.env[name]) env[name] = process.env[name];
    return { ...env, TESSERACT_SUPERVISED: "1", TESSERACT_LAUNCH_ID: launchId, TESSERACT_WEB_DIR: join(payload, "web") };
  }
  assert.equal(profile, "launcher-profile");
  // Mirror main.rs's profile structure and Windows environment allowlist.
  // Only PATH and TEMP are intentionally pointed at existing sterile dirs.
  // The fixture cwd remains isolated for synthetic transport, not a real profile.
  const temp = join(root, "temp"), emptyPath = join(root, "empty-path");
  await mkdir(temp, { recursive: true, mode: 0o700 });
  await mkdir(emptyPath, { recursive: true, mode: 0o700 });
  const env = { PATH: emptyPath, TEMP: temp, TMP: temp, TMPDIR: temp };
  for (const name of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  for (const [name, rel] of [
    ["HOME", ""], ["USERPROFILE", ""], ["APPDATA", "roaming"], ["LOCALAPPDATA", "local"],
    ["XDG_CONFIG_HOME", "config"], ["XDG_DATA_HOME", "share"], ["XDG_CACHE_HOME", "cache"], ["XDG_STATE_HOME", "state"],
  ]) {
    env[name] = join(home, rel);
    await mkdir(env[name], { recursive: true, mode: 0o700 });
  }
  return { ...env, TESSERACT_SUPERVISED: "1", TESSERACT_LAUNCH_ID: launchId, TESSERACT_WEB_DIR: join(payload, "web") };
}

async function resolveNativeHelper() {
  if (process.platform !== "win32" || sourceSmoke) return;
  // An installed launch resolves the exact private sibling that the production
  // supervisor would inject. Before bundling, alias the exact staged executable
  // under its installed basename in the private synthetic fixture.
  assert.equal(basename(payload).toLowerCase(), preflight ? "staged" : "p5");
  const stagedOrInstalled = preflight
    ? join(dirname(payload), "binaries", "tesseract-sidecar-x86_64-pc-windows-msvc.exe")
    : join(dirname(payload), "tesseract-sidecar.exe");
  assert((await lstat(stagedOrInstalled)).isFile(), "Missing verified native credential helper");
  if (!preflight) return stagedOrInstalled;

  const stagedBytes = await readFile(stagedOrInstalled);
  const helper = join(root, "tesseract-sidecar.exe");
  await copyFile(stagedOrInstalled, helper);
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  assert.equal(digest(await readFile(helper)), digest(stagedBytes), "Staged helper did not match its fixture copy");
  return helper;
}

async function verifyDpapiLegacyInterop() {
  step = "CurrentUser DPAPI legacy compatibility";
  const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const fixture = Buffer.from("synthetic-refresh-dpapi-interop");
  // Use the original .NET codec with a synthetic string and inherited hosted
  // account environment, as in the passing source DPAPI tests. No live token.
  const ownEnv = await sterileEnv(root, randomUUID(), "launcher-profile");
  const legacyArgs = encrypt => ["-NoProfile", "-NonInteractive", "-Command",
    '$ErrorActionPreference="Stop"; Add-Type -AssemblyName System.Security; ' +
    '$v=[Console]::In.ReadToEnd(); $s=[System.Security.Cryptography.DataProtectionScope]::CurrentUser; ' +
    (encrypt
      ? '$b=[Text.Encoding]::UTF8.GetBytes($v); [Console]::Out.Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($b,$null,$s)))'
      : '$b=[Convert]::FromBase64String($v); [Console]::Out.Write([Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,$s)))')];
  function result(binary, args, input, env, label, expectFail = false) {
    const proc = spawnSync(binary, args, { input, env, cwd: root, windowsHide: true, timeout: 12_000, maxBuffer: 16_384 });
    assert(!proc.error && (expectFail ? proc.status === 1 : proc.status === 0), label);
    assert(!proc.stderr?.length || expectFail && !sensitive.test(proc.stderr.toString()), "Unexpected native credential diagnostics");
    return proc.stdout;
  }
  function native(operation, value, label) {
    const frame = Buffer.alloc(value.length + 4);
    frame.writeUInt32LE(value.length);
    value.copy(frame, 4);
    return result(nativeHelper, ["drive-dpapi", operation], frame, ownEnv, label);
  }
  const legacy = result(exe, legacyArgs(true), fixture, undefined, "Old .NET protector did not complete");
  const encoded = legacy.toString("ascii"), decoded = Buffer.from(encoded, "base64");
  assert(decoded.length > 32 && decoded.toString("base64") === encoded, "Legacy test blob was not canonical");
  assert(native("unprotect", decoded, "Native could not read legacy DPAPI").equals(fixture), "Old DPAPI envelope did not round trip through native code");
  const protectedBytes = native("protect", fixture, "Native protector failed");
  assert(protectedBytes.length > 32 && !protectedBytes.includes(fixture), "Native produced no valid ciphertext");
  const restored = result(exe, legacyArgs(false), Buffer.from(protectedBytes.toString("base64")), undefined, "Old .NET could not read native DPAPI");
  assert(restored.equals(fixture), "Native DPAPI envelope did not round trip through old code");
  for (const malformed of [Buffer.from([1, 32, 0, 0]), Buffer.from([5, 0, 0, 0, 1])]) {
    const output = result(nativeHelper, ["drive-dpapi", "protect"], malformed, ownEnv, "Native accepted a malformed frame", true);
    assert.equal(output.length, 0, "Malformed frame exposed native output");
  }
  for (const [operation, bytes] of [["protect", Buffer.from("invalid newline\n")], ["unprotect", Buffer.alloc(128, 7)]]) {
    const frame = Buffer.alloc(bytes.length + 4);
    frame.writeUInt32LE(bytes.length);
    bytes.copy(frame, 4);
    const output = result(nativeHelper, ["drive-dpapi", operation], frame, ownEnv, "Native accepted malformed credential bytes", true);
    assert.equal(output.length, 0, "Malformed credential exposed native output");
  }
  return { legacyToNative: true, nativeToLegacy: true, malformedRejected: 4 };
}

async function until(read, budget) {
  const end = performance.now() + 30000;
  while (performance.now() < end) {
    budget?.throwIfAborted();
    const value = await read();
    if (value) return value;
    await delay(80, undefined, { signal: budget });
  }
  throw Error("condition-not-met");
}

// Rust std::fs::canonicalize supplies verbatim DOS paths on Windows. The
// synthetic provider requires starting packaged Node directly with a fetch
// preload; reproduce that exact launcher argument instead of testing a DOS
// spelling that the regular installed Windows path would never pass.
function launchWorkspace(path) {
  const plain=resolve(path);
  if(process.platform!=="win32")return plain;
  const actual=win32.toNamespacedPath(plain);
  assert.notEqual(actual,plain,"Windows native fixture failed to construct sidecar-equivalent data argv");
  return actual;
}

async function launch(name, test, profile = defaultProfile, budget, program) {
  budget?.throwIfAborted();
  step = name + " boot";
  lastIssue = null;
  lastCallback = null;
  const installedCase=name==="v103-retained-account"&&process.env.TESSERACT_QA_STABLE_UPGRADE_ROOT;
  const legacyState=installedCase?join(process.env.LOCALAPPDATA,"Tesseract Desktop Candidate Data"):null;
  const home = legacyState ? join(legacyState,"sidecar-profile") : join(root,name);
  const workspace= legacyState ? join(legacyState,"workspace") : join(home,"workspace");
  const config=join(home,".tesseract");
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await mkdir(config, { recursive: true, mode: 0o700 });
  const client = join(config, "google-drive-client.json");
  await writeFile(client, JSON.stringify({ installed: {
    client_id: "000000000000-demo.apps.googleusercontent.com", client_secret: "synthetic-secret",
  }}), { mode: 0o600, flag: "wx" }).catch(error => { if (error.code !== "EEXIST") throw error; });
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = "http://127.0.0.1:" + port, launchId = randomUUID();
  const env = await sterileEnv(home, launchId, profile);
  const effective=program??{payload,runtime,backend,helper:nativeHelper,build,release:"1.0.4"};
  if(effective.helper)env.TESSERACT_DRIVE_DPAPI_EXE=effective.helper;
  env.TESSERACT_WEB_DIR=join(effective.payload,"web");
  const installedWindows=process.platform==="win32"&&!preflight&&!sourceSmoke;
  if(installedWindows) {
    assert(nativeAllowed&&effective.helper,"Installed Windows runtime must launch through its actual sidecar");
    const marker=join(workspace,".tesseract-prototype-workspace");
    await writeFile(marker,"",{flag:"wx"}).catch(error=>{if(error.code!=="EEXIST")throw error;});
    const cleanMarker=await lstat(marker);
    assert(cleanMarker.isFile()&&cleanMarker.size===0&&cleanMarker.nlink===1,"Unexpected installed data marker");
    // Isolated test transport only. The shipped sidecar owns the real Job and
    // Rust-canonicalizes --data itself; no production flag or startup changed.
    const argvCheck=join(root,"verify-native-drive-argv.mjs");
    const preflightSource='import assert from "node:assert/strict";\n'+
      'const marker=process.argv.indexOf("--data");\n'+
      'assert(marker>0&&process.argv[marker+1]===process.env.TESSERACT_QA_DRIVE_ARGV,"Missing exact native Drive argv");\n'+
      'await import('+JSON.stringify(transport)+');\n';
    await writeFile(argvCheck,preflightSource);
    env.NODE_OPTIONS="--import="+pathToFileURL(argvCheck).href;
    env.TESSERACT_QA_DRIVE_ARGV=launchWorkspace(await realpath(workspace));
  }
  const child = installedWindows
    ? spawn(effective.helper, ["server", "--resources", effective.payload, "--port", String(port), "--data", workspace],
        {cwd:root,env,windowsHide:true})
    : spawn(effective.runtime, ["--import", transport, effective.backend, "--desktop", "--port", String(port),
        "--data", launchWorkspace(workspace)], { cwd: root, env, windowsHide: true });
  const closed = once(child, "close");
  child.stdin.on("error", () => {});
  let leaked = false, lastTail = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => {
    lastTail = lastTail.slice(-256) + String(bytes);
    leaked ||= sensitive.test(lastTail);
  });
  const bounded = ms => budget ? AbortSignal.any([budget, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  const api = async (route, { method = "GET", body, status = method === "POST" ? 201 : 200, headerOrigin = origin } = {}) => {
    const result = await fetch(origin + "/api/" + route, { method, redirect: "error", signal: bounded(6000),
      ...(body !== undefined ? { headers: { Origin: headerOrigin, "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    assert.equal(result.status, status, "unexpected local status");
    const content = await result.text();
    // An intentional connect response can carry browser continuation state. Never log it.
    if (route !== "drive/connect") assert(!sensitive.test(content), "credentials in status");
    return content ? JSON.parse(content) : undefined;
  };
  const action = (name, body = {}) => api("drive/" + name, { method: "POST", status: 200, body });
  const settled = fn => until(async () => {
    const state = await api("drive");
    rememberIssue(state);
    return !state.busy && fn(state) ? state : null;
  }, budget);
  const connect = async () => {
    const { url } = await action("connect");
    const query = new URL(url).searchParams;
    assert.equal(new URL(url).origin, "https://accounts.google.com");
    assert.equal(query.get("scope"), "https://www.googleapis.com/auth/drive.file");
    assert.equal(query.get("code_challenge_method"), "S256");
    const callback = new URL(query.get("redirect_uri"));
    assert.equal(callback.hostname, "127.0.0.1");
    assert.equal(callback.pathname, "/callback");
    callback.search = new URLSearchParams({ code: "synthetic-code", state: query.get("state") });
    const before = performance.now();
    let status = null, drained = false;
    try {
      const consent = await fetch(callback, { redirect: "error", signal: bounded(25000) });
      status = consent.status;
      await consent.text(); // never expose callback content
      drained = true;
    } catch { /* a browser-side network/timeout failure still gets a safe local diagnosis */ }
    lastCallback = { status, elapsedMs: Math.round(performance.now() - before), drained };
    if (status !== 200 || !drained) {
      // Do not poll a UI condition for 30s on a rejected callback. A bounded
      // status read captures the synchronously published static error code.
      for (let i = 0; i < 3; i++) {
        const state = await api("drive").catch(() => null);
        if (!state) break;
        rememberIssue(state);
        if (lastIssue || !state.busy) break;
        await delay(80);
      }
      throw Error("Synthetic OAuth callback did not complete");
    }
    await settled(s => s.account?.email === account && !s.error);
    return lastCallback;
  };
  try {
    const session = await until(async () => {
      assert(child.exitCode === null && child.signalCode === null);
      return api("session").catch(() => null);
    }, budget);
    assert(session.local && session.desktop?.launchId === launchId && session.desktop.release === effective.release);
    assert.equal(session.desktop.build, effective.build);
    await test({ api, action, settled, connect, home, workspace });
  } finally {
    if (child.stdin.writable) child.stdin.end("QUIT\n");
    const guard = setTimeout(() => child.kill("SIGKILL"), 12_000);
    try { assert.deepEqual(await closed, [0, null]); } finally { clearTimeout(guard); }
    assert(!leaked, "OAuth material in child output");
    assert.equal((await counters()).rejected, 0, "synthetic Google rejected a call");
  }
}

async function probeDpapi(profile) {
  await freshRemote();
  const name = "dpapi-" + profile;
  // Bound the *whole* informational comparison (both launches) separately
  // from the required matched gate; process shutdown stays guarded in launch.
  const budget = AbortSignal.timeout(profile === "launcher-profile" ? 45_000 : 22_000);
  let callback = null, ciphertext = false, refresh = false;
  try {
    await launch(name, async ({ connect, home, workspace }) => {
      step = "DPAPI " + profile + " authorize";
      callback = await connect();
      step = "DPAPI " + profile + " ciphertext";
      const key = createHash("sha256").update(launchWorkspace(workspace)).digest("hex");
      const serialized = await readFile(join(home, ".tesseract", "drive", key, "drive-credential.json"), "utf8");
      const secret = JSON.parse(serialized).secret;
      ciphertext = typeof secret === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(secret) &&
        Buffer.from(secret, "base64").length > 32 && Buffer.from(secret, "base64").toString("base64") === secret &&
        !sensitive.test(serialized);
      assert(ciphertext, "No verified DPAPI ciphertext at rest");
    }, profile, budget);
    const before = (await counters()).refreshes;
    await launch(name, async ({ api }) => {
      step = "DPAPI " + profile + " reopen";
      const status = await api("drive");
      rememberIssue(status);
      assert(status.account?.email === account && !status.error, "Cannot reopen protected account");
      await api("drive/folders");
      refresh = (await counters()).refreshes === before + 1;
      assert(refresh, "Reopened process did not refresh its encrypted credential");
      assert.equal((await counters()).files.length, 0);
    }, profile, budget);
    return { profile, passed: true, callback, issue: null, ciphertext, refresh };
  } catch {
    return { profile, passed: false, step, callback: callback ?? lastCallback,
      issue: lastIssue ?? (budget.aborted ? "probe-deadline" : null), ciphertext, refresh };
  }
}

async function nativePublicationMatrix(){
  for(const [mode,expected] of [["lag-one-manifest","current"],["lag-one-post-blob","current"],["wrong-present-size","corrupt"],["hide-new","sync-pending"]]){
    await freshRemote();await setMode(mode);
    const name="v104-"+mode;
    await launch(name,async({api,connect,action,settled})=>{
      await connect();await action("folder",{name:"Study on both"});
      await api("notes",{method:"POST",body:{id:"audit-note",title:"QA only",body:"Keep the saved lesson."}});
      await action("sync");await settled(s=>expected==="current"?s.phase==="current"&&!!s.lastSync&&!s.error:s.error?.code===expected&&!s.lastSync);
      assert.equal(manifestCount(await counters()),expected==="corrupt"?0:1);
      assert.equal((await api("notes/audit-note")).body,"Keep the saved lesson.");
      if(expected==="sync-pending"){
        const n=(await counters()).files.length;await action("sync");await settled(s=>s.error?.code==="sync-pending"&&!s.lastSync);
        assert.equal((await counters()).files.length,n);
      }
    },defaultProfile,AbortSignal.timeout(75000));
    if(expected==="sync-pending"){
      const n=(await counters()).files.length;
      await launch(name,async({settled})=>{await settled(s=>s.error?.code==="sync-pending"&&!s.lastSync);
        assert.equal((await counters()).files.length,n);},defaultProfile,AbortSignal.timeout(75000));
      await setMode("healthy");
      await launch(name,async({settled,api})=>{await settled(s=>s.phase==="current"&&!!s.lastSync&&!s.error);
        assert.equal((await api("notes/audit-note")).body,"Keep the saved lesson.");},defaultProfile,AbortSignal.timeout(75000));
      assert.equal((await counters()).files.length,n);
      assert.equal(manifestCount(await counters()),1);
    }
    assert.equal((await counters()).grantCodes,1);
  }
  console.log(JSON.stringify({exercised:"installed-drive-v104-visibility",wrongSizeRejected:true,oneReadLagRecovered:true,
    pendingSurvivedRestart:true,oneManifest:true,liveProvider:false}));
}

async function hotfixInstalledUpgrade() {
  assert(process.platform==="win32"&&nativeAllowed&&!preflight&&!sourceSmoke);
  const instrumented=process.env.TESSERACT_QA_STABLE_UPGRADE_ROOT;
  assert(instrumented&&isAbsolute(instrumented));
  const ownTemp=await realpath(process.env.RUNNER_TEMP);
  const owned=await realpath(instrumented);
  assert.equal(relative(ownTemp,owned),"tesseract-v104-upgrade");
  const manifest=JSON.parse(await readFile(join(owned,"previous-install-receipt.json"),"utf8"));
  assert.deepEqual([manifest.version,manifest.installerBytes,manifest.installerSha256],
    ["1.0.3",27893912,"c73f6e367f3c3c46fae380650f30a1a2cbacc750cfe0b87bfa003318453863d9"]);
  const expectedPayload=join(process.env.LOCALAPPDATA,"Tesseract Desktop Candidate","p5");
  assert.equal((await realpath(payload)).toLowerCase(),(await realpath(expectedPayload)).toLowerCase());
  const preferred=expectedPayload;
  const helper=join(dirname(preferred),"tesseract-sidecar.exe");
  const priorNode=join(preferred,"node","node.exe"), priorEntry=join(preferred,"backend","server.mjs");
  const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
  const verify=async(p,h)=>{
    assert.match(h,/^[a-f0-9]{64}$/);
    const stat=await lstat(p);
    assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
    assert.equal(digest(await readFile(p)),h);
  };
  const setup=join(owned,"Tesseract-1.0.3-Windows-x64-Setup.exe");
  await verify(setup,manifest.installerSha256);
  assert.equal((await lstat(setup)).size,manifest.installerBytes);
  const update=JSON.parse(await readFile(join(owned,"qualified-new-windows-setup.json"),"utf8"));
  assert.match(update.setupSha256,/^[a-f0-9]{64}$/);
  assert.equal(update.source,process.env.GITHUB_SHA);
  async function runNSIS(file,args) {
    assert([file,...args].every(x=>!/["\r\n]/.test(x)));
    const proc=spawn(file,args,{argv0:'"'+file+'"',windowsVerbatimArguments:true,
      cwd:dirname(file),stdio:"ignore",windowsHide:true});
    const settled=once(proc,"exit");
    const timeout=setTimeout(()=>proc.kill(),100000);
    try{assert.deepEqual(await settled,[0,null]);}finally{clearTimeout(timeout);}
  }
  let switched=0;
  async function replaceOwnedInstallation(installer,digestExpected,lengthExpected) {
    await verify(installer,digestExpected);
    assert.equal((await lstat(installer)).size,lengthExpected);
    const under=dirname(expectedPayload);
    const best=await realpath(under);
    assert.equal(best.toLowerCase(),under.toLowerCase());
    const uninstaller=join(under,"uninstall.exe"),copy=join(owned,"owned-uninstall-"+(++switched)+".exe");
    const status=await lstat(uninstaller);
    assert(status.isFile()&&!status.isSymbolicLink()&&status.nlink===1);
    await copyFile(uninstaller,copy);
    await runNSIS(copy,["/S","_?="+under]);
    await runNSIS(installer,["/S"]);
    assert.equal((await realpath(expectedPayload)).toLowerCase(),expectedPayload.toLowerCase());
  }
  await verify(helper,manifest.helperSha256);
  await verify(priorEntry,manifest.backendSha256);
  await verify(priorNode,manifest.nodeSha256);
  const priorBuild=createHash("sha256");
  for(const rel of ["backend/server.mjs","web/index.html"]){
    const bytes=await readFile(join(preferred,rel));priorBuild.update(String(bytes.length)+":").update(bytes);
  }
  const prior={payload:preferred,runtime:priorNode,backend:priorEntry,helper,build:priorBuild.digest("hex"),release:"1.0.3"};
  let oldLink, oldCipher, authBefore, oldKey, profileRoot;
  const runName="v103-retained-account";
  await launch(runName,async({connect,action,api,settled,home,workspace})=>{
    step="prior exact 1.0.3 opens installed namespace, previously linked fixture";
    await connect();
    await action("folder",{name:"Study on both"});
    await api("notes",{method:"POST",body:{id:"legacy-namespace",title:"Existing 1.0.3 content",
      body:"Synthetic old Workspace annotation; keep after upgrade."}});
    await settled(s=>s.folder?.id==="folder_A");
    await setMode("lag-one-manifest");await action("sync");
    const broken=await settled(s=>s.error?.code==="corrupt"&&!s.lastSync);
    assert.equal(broken.account?.email,account);
    assert.equal(manifestCount(await counters()),1);await setMode("healthy");
    oldKey=digest(launchWorkspace(await realpath(workspace)));
    profileRoot=join(home,".tesseract","drive",oldKey);
    oldLink=await readFile(join(profileRoot,"drive-sync.json"));
    oldCipher=await readFile(join(profileRoot,"drive-credential.json"));
    const parsed=JSON.parse(oldCipher.toString("utf8"));
    assert(typeof parsed.secret==="string"&&Buffer.from(parsed.secret,"base64").length>32&&!sensitive.test(oldCipher.toString("utf8")));
    authBefore=(await counters()).grantCodes;
    assert.equal(authBefore,1);
  },defaultProfile,AbortSignal.timeout(75000),prior);
  step="binary-only v1.0.3-to-v1.0.4 NSIS replacement, never removing AppData";
  const newSetup=join(owned,"Tesseract-1.0.4-Windows-x64-Setup.exe");
  await replaceOwnedInstallation(newSetup,update.setupSha256,update.setupBytes);
  step="same AppData profile and ciphertext verified before new installed launcher";
  await verify(helper,update.helperSha256);
  await verify(priorEntry,update.backendSha256);
  await verify(priorNode,update.nodeSha256);
  assert.deepEqual(await readFile(join(profileRoot,"drive-sync.json")),oldLink);
  assert.deepEqual(await readFile(join(profileRoot,"drive-credential.json")),oldCipher);
  const beforeRefresh=await counters();
  await launch(runName,async({action,api,settled,home,workspace})=>{
    step="new actual installed sidecar reopens legacy DPAPI and selected folder with no OAuth call";
    const loaded=await settled(s=>s.folder?.id==="folder_A");
    assert.equal(loaded.account?.email,account);
    assert.equal(loaded.folder?.id,"folder_A");
    assert.equal(digest(launchWorkspace(await realpath(workspace))),oldKey);
    assert.equal(join(home,".tesseract","drive",oldKey),profileRoot);
    await action("sync");
    const repaired=await settled(s=>s.phase==="current"&&s.lastSync&&!s.error);
    assert.equal(repaired.recovery,null);
    assert.equal((await api("notes/legacy-namespace")).title,"Existing 1.0.3 content");
    const after=await counters();
    assert.equal(manifestCount(after),1);
    // Only the old callback authorized. New runtime reuses the old ciphertext
    // through DPAPI and can refresh it, not request a new authorization.
    assert.equal(after.grantCodes,authBefore);
    assert(after.refreshes>beforeRefresh.refreshes);
  },defaultProfile,AbortSignal.timeout(75000));
  await launch(runName,async({settled,api})=>{
    step="fixed release reopens again without duplicate upload or re-authorization";
    await settled(s=>s.phase==="current"&&s.lastSync&&!s.error);
    assert.equal(manifestCount(await counters()),1);
    assert.equal((await counters()).grantCodes,authBefore);
    assert.equal((await api("notes/legacy-namespace")).title,"Existing 1.0.3 content");
  },defaultProfile,AbortSignal.timeout(75000));
  // Published second revision is acknowledged by the fake provider but omitted from the list.
  await setMode("hide-new");
  await launch(runName,async({api,settled,action})=>{
    await settled(s=>s.phase==="current");
    await api("notes",{method:"POST",body:{id:"pending-change",title:"Pending change",body:"Do not lose me."}});
    await action("sync");await settled(s=>s.error?.code==="sync-pending");
  },defaultProfile,AbortSignal.timeout(75000));
  const beforePending=await counters(), publishPrefs=join(profileRoot,"drive-sync.json"),
    hold=await readFile(publishPrefs);
  assert.equal(manifestCount(beforePending),2);
  await replaceOwnedInstallation(setup,manifest.installerSha256,manifest.installerBytes);
  await launch(runName,async({api,settled,action})=>{
    await settled(s=>s.error?.code==="setup");await action("sync");await settled(s=>s.error?.code==="setup");
    assert.equal((await api("notes/pending-change")).body,"Do not lose me.");
  },defaultProfile,AbortSignal.timeout(75000),prior);
  assert.deepEqual(await readFile(publishPrefs),hold);
  assert.equal((await counters()).files.length,beforePending.files.length);
  await replaceOwnedInstallation(newSetup,update.setupSha256,update.setupBytes);
  await setMode("healthy");
  await launch(runName,async({api,settled})=>{
    await settled(s=>s.phase==="current"&&!s.error);assert.equal((await api("notes/pending-change")).body,"Do not lose me.");
  },defaultProfile,AbortSignal.timeout(75000));
  assert.equal((await counters()).files.length,beforePending.files.length);
  // Check rollback can safely reopen rather than re-authenticate or silently
  // publish a second copy. The old release's known Sync Now flaw still exists;
  // preserve its retained data and inspect status/notes without invoking it.
  step="binary-only rollback to pinned v1.0.3 with retained profile";
  const newLink=await readFile(join(profileRoot,"drive-sync.json"));
  const newCipher=await readFile(join(profileRoot,"drive-credential.json"));
  // Seed just the disposable fixture settings with an interrupted restore;
  // never create the missing sibling or let app actions overwrite the journal.
  const recovered=JSON.parse(newLink.toString("utf8"));
  assert.match(recovered.baseline.id,/^[a-f0-9]{64}$/);
  const diskRoot=join(process.env.LOCALAPPDATA,"Tesseract Desktop Candidate Data");
  const missing=join(diskRoot,"tesseract-drive-recovery-missing");
  const study=join(diskRoot,"workspace","notes","legacy-namespace.md");
  await assert.rejects(lstat(missing),{code:"ENOENT"});
  const studyBefore=await readFile(study);
  recovered.applying={before:"f".repeat(64),target:recovered.baseline,backup:launchWorkspace(missing)};
  const pending=Buffer.from(JSON.stringify(recovered));
  const prefs=join(profileRoot,"drive-sync.json");
  await writeFile(prefs,pending);
  const beforeBlocked=await readFile(remote);
  await launch(runName,async({action,settled})=>{
    step="actual installed Windows refuses a missing recovery folder without touching data";
    const blocked=await settled(s=>s.restorePending===true&&s.error?.code==="local-path");
    assert.equal(blocked.recovery,null);
    await action("sync");
    await settled(s=>s.restorePending===true&&s.error?.code==="local-path");
  },defaultProfile,AbortSignal.timeout(75000));
  assert.deepEqual(await readFile(remote),beforeBlocked);
  assert.deepEqual(await readFile(study),studyBefore);
  assert.deepEqual(await readFile(prefs),pending);
  assert.deepEqual(await readFile(join(profileRoot,"drive-credential.json")),newCipher);
  await assert.rejects(lstat(missing),{code:"ENOENT"});
  // Reset only this test-injected record after asserting it survived byte for byte.
  await writeFile(prefs,newLink);
  step="binary-only rollback to pinned v1.0.3 with retained profile";
  await replaceOwnedInstallation(setup,manifest.installerSha256,manifest.installerBytes);
  assert.deepEqual(await readFile(join(profileRoot,"drive-sync.json")),newLink);
  assert.deepEqual(await readFile(join(profileRoot,"drive-credential.json")),newCipher);
  await launch(runName,async({api})=>{
    step="rollback opens original installed runtime and preserved study entry";
    assert.equal((await api("drive")).account?.email,account);
    assert.equal((await api("notes/legacy-namespace")).title,"Existing 1.0.3 content");
    assert.equal((await counters()).grantCodes,authBefore);
    assert.equal(manifestCount(await counters()),2);
  },defaultProfile,AbortSignal.timeout(75000),prior);
  await replaceOwnedInstallation(newSetup,update.setupSha256,update.setupBytes);
  await nativePublicationMatrix();
  console.log(JSON.stringify({exercised:"stable-dos-path-installed-native-upgrade",prior:"1.0.3",new:"1.0.4",
    pendingRollbackFenced:true,matrixPassed:true,oldFailure:"corrupt",newSync:"current",oldProfileKeyPreserved:true,priorCiphertextAndSettingsRetained:true,
    reauthorized:false,duplicateUpload:false,interruptedPreservedWithoutUpload:true,rollbackPreserved:true,liveProvider:false}));
}

try {
  nativeHelper = await resolveNativeHelper();
  await freshRemote();
  await setMode("healthy");
  if (preflight) {
    // Gate the matched profile first; the previous collapsed variables are
    // informative only and must not warm the matched fixture beforehand.
    const label = { exercised: "windows-dpapi-preflight", transport: "synthetic",
      liveProvider: false, installedPayloadQualification: false };
    const matched = await probeDpapi("launcher-profile");
    console.log(JSON.stringify({ ...label, matched }));
    assert(matched.passed, "Windows launcher-profile DPAPI preflight failed");
    console.log(JSON.stringify({ ...label, interop: await verifyDpapiLegacyInterop() }));
    const legacy = await probeDpapi("legacy-collapsed");
    console.log(JSON.stringify({ ...label, legacy, informational: true }));
  } else if (process.env.TESSERACT_QA_STABLE_UPGRADE_ROOT) {
    await hotfixInstalledUpgrade();
  } else {
  let revision, firstSync, publishedRevision, quizRevision;
  const quizRoute = "quizzes/" + quizId + "/draft";
  const classroomRoute = "classroom/published/" + courseId + "/draft";
  const classroomQuery = () => classroomRoute + "?" + new URLSearchParams({ revision: publishedRevision, lesson: lessonId });
  const draftSave = (api, route, body) => api(route, { method: "PUT", body });
  async function checkPartial(api) {
    const quiz = await api(quizRoute);
    assert.equal(quiz.revision, quizRevision);
    assert.equal(quiz.index, 2);
    assert.deepEqual(quiz.answers, quizAnswers);
    assert.equal((await api("quizzes/" + quizId)).status, "open");
    const lesson = await api(classroomQuery());
    assert.equal(lesson.revision, publishedRevision);
    assert.equal(lesson.index, 1);
    assert.deepEqual(lesson.answers, lessonAnswers);
  }
  await launch("sender", async ({ action, api, settled, connect, workspace }) => {
    step = "seed exact payload with a note, Thai attachment and Classroom draft";
    await mkdir(join(workspace, "attachments"), { recursive: true });
    await writeFile(join(workspace, "attachments", assetName), asset, { flag: "wx" });
    await api("notes", { method: "POST", body: { id: noteId, title: "Synthetic cross-device", body: "![Fixture](<../attachments/" + assetName + ">)" } });
    const contents = await readFile(new URL("../../../../app/fixtures/studio-queue-course.json", import.meta.url), "base64");
    revision = (await api("classroom/import", { method: "POST", body: { format: "json", contents, confirm: true, request_id: "installed-drive-ci" } })).revision_id;
    assert(revision);
    step = "save unfinished local quiz and Classroom answers without grading";
    await mkdir(join(workspace, "quizzes"), { recursive: true });
    await mkdir(join(workspace, "skills"), { recursive: true });
    const demo = new URL("../../../../app/fixtures/sample-data/", import.meta.url);
    await copyFile(new URL("skills/taxonomy.yaml", demo), join(workspace, "skills", "taxonomy.yaml"));
    const sourceQuiz = await readFile(new URL("quizzes/" + quizId + ".yaml", demo), "utf8");
    // This isolated fixture does not include the demo's original learning plan.
    const seedQuiz = sourceQuiz.replace("topic_refs:\n  - learning/kubernetes#deployments", "topic_refs: []");
    assert.notEqual(seedQuiz, sourceQuiz);
    await writeFile(join(workspace, "quizzes", quizId + ".yaml"), seedQuiz, { flag: "wx" });
    const quiz = await api(quizRoute);
    quizRevision = quiz.revision;
    await draftSave(api, quizRoute, { revision: quiz.revision, token: quiz.token, index: 2, answers: quizAnswers });
    const published = await api("classroom/import", { method: "POST", body: { format: "json", confirm: true,
      contents: Buffer.from(JSON.stringify(lessonFixture)).toString("base64"), request_id: "installed-draft-ci" } });
    assert(published.revision_id);
    publishedRevision = published.revision_id;
    await api("classroom/drafts/" + publishedRevision + "/publish", { method: "POST", status: 200, body: {} });
    const lesson = await api(classroomQuery());
    await draftSave(api, classroomRoute, { revision: publishedRevision, lesson: lessonId, token: lesson.token, index: 1, answers: lessonAnswers });
    await checkPartial(api);
    step = "seeded sender connects, creates and syncs private folder";
    await connect();
    await action("folder", { name: "Study on both" });
    await settled(s => s.folder?.id === "folder_A");
    assert.equal((await counters()).files.length, 0, "folder selection uploaded data");
    await action("sync");
    const state = await settled(s => s.lastSync && !s.error);
    firstSync = state.lastSync;
  });
  const sent = await counters();
  assert.equal(manifestCount(sent), 1);
  assert(sent.files.some(f => f.meta.name.startsWith("tesseract-blob-")));

  await launch("sender", async ({ api, settled }) => {
    step = "startup does not retransfer an unchanged snapshot";
    const status = await settled(s => s.lastSync && s.lastSync !== firstSync && !s.error);
    assert.equal(status.phase, "current");
    assert(status.transfers.lists > 0 && status.transfers.downloads === 0 && status.transfers.uploads === 0);
    await checkPartial(api);
  });
  const started = await counters();
  assert(started.listings > sent.listings);
  assert.equal(started.files.length, sent.files.length);
  assert.equal(started.downloads, sent.downloads);

  await launch("receiver", async ({ action, api, settled, connect, workspace }) => {
    step = "fresh receiver selects an existing private folder and restores without uploading";
    await connect();
    assert((await api("drive/folders")).folders.some(f => f.id === "folder_A"));
    assert.deepEqual(await api("notes"), []);
    await action("folder", { id: "folder_A" });
    const restored = await settled(s => s.phase === "current" && s.lastSync && !s.error);
    assert(restored.transfers.downloads > 0 && restored.transfers.uploads === 0);
    assert((await api("classroom/drafts")).some(d => d.revision_id === revision));
    assert.deepEqual(await readFile(join(workspace, "attachments", assetName)), asset);
    assert.equal((await api("notes/" + noteId)).title, "Synthetic cross-device");
    await checkPartial(api);
    step = "offline errors preserve the active workspace and do not upload";
    await setMode("offline");
    await api("notes/" + noteId, { method: "PATCH", body: { title: "Receiver edited offline" } });
    await action("sync");
    await settled(s => !!s.error);
    assert.equal((await api("notes/" + noteId)).title, "Receiver edited offline");
    assert.equal(manifestCount(await counters()), 1);
  });

  await setMode("healthy");
  await launch("sender", async ({ action, api, settled }) => {
    step = "sender commits an independent change";
    await settled(s => s.phase === "current" && s.lastSync && s.transfers.lists > 0 && !s.error);
    const before = (await api("drive")).lastSync;
    await api("notes/" + noteId, { method: "PATCH", body: { title: "Sender edited separately" } });
    await action("sync");
    await settled(s => s.phase === "current" && s.lastSync !== before && s.transfers.uploads > 0 && !s.error);
  });
  assert.equal(manifestCount(await counters()), 2);

  await launch("receiver", async ({ action, api, settled, connect }) => {
    step = "receiver detects conflict and both copies remain";
    const conflict = await settled(s => s.phase === "conflict");
    assert.equal((await api("notes/" + noteId)).title, "Receiver edited offline");
    assert.equal(conflict.incoming.length, 1);
    assert.equal(manifestCount(await counters()), 2);
    await action("recover", { id: conflict.incoming[0].id });
    const copy = await settled(s => s.recovery);
    assert(resolve(copy.recovery).startsWith(root + (process.platform === "win32" ? "\\" : "/")));
    assert((await readFile(join(copy.recovery, "notes", noteId + ".md"), "utf8")).includes("Sender edited separately"));
    assert.equal((await api("notes/" + noteId)).title, "Receiver edited offline");
    step = "disconnect and reconnect retain local data and cloud revisions";
    await action("disconnect");
    await settled(s => !s.account && !s.error);
    await connect();
    await action("folder", { id: "folder_A" });
    await settled(s => s.phase === "conflict");
    assert.equal((await api("notes/" + noteId)).title, "Receiver edited offline");
    assert.equal(manifestCount(await counters()), 2);
  });
  await setMode("grant-revoked");
  await launch("receiver", async ({ action, api, settled, connect }) => {
    step = "expired synthetic grant cannot lose or upload divergent local data";
    await settled(s => s.error?.code === "auth");
    assert.equal((await api("notes/" + noteId)).title, "Receiver edited offline");
    assert.equal(manifestCount(await counters()), 2);
    await setMode("healthy");
    await connect();
    await action("sync");
    await settled(s => s.phase === "conflict");
    assert.equal(manifestCount(await counters()), 2);
  });
  await nativePublicationMatrix();
  console.log(JSON.stringify({ exercised: sourceSmoke ? "compiled-source" : "installed-payload", transport: "synthetic",
    profiles: 2, create: true, reselect: true, syncNow: true, startup: true, unchangedPayload: 0,
    verifiedClassroomDraft: true, verifiedThaiAttachment: true, partialQuizAndLesson: true, offlineLocalWork: true, conflictRecoveryCopy: true,
    reconnect: true, expiredGrant: true, liveProvider: false, nativePicker: false }));
  }
} catch (error) {
  const line = String(error.stack).match(/installed-drive-smoke\.mjs:(\d+)/)?.[1];
  const callback = lastCallback ? " callback=" + (lastCallback.status ?? "no-response") + " elapsedMs=" + lastCallback.elapsedMs + " drained=" + lastCallback.drained : "";
  throw Error("Synthetic installed Drive test failed: " + step + (line ? " (line " + line + ")" : "") +
    (lastIssue ? " [" + lastIssue + "]" : "") + callback);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
}
