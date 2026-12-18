import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const [baseArg, candidateArg, fixtureArg, scratchArg, ...flags] = process.argv.slice(2);
assert([baseArg, candidateArg, fixtureArg, scratchArg].every(x => x && isAbsolute(x)));
assert(flags.every(f=>["--installed","--mock-calendar"].includes(f)));
const mode=false, mock=flags.includes("--mock-calendar");
assert(flags.includes("--installed")&&mock);
const win=process.platform==="win32";
const lifecycle=await import("./install-lifecycle.mjs");
const [base, candidate, fixture, scratch] = await Promise.all([baseArg, candidateArg, fixtureArg, scratchArg].map(x => realpath(x)));

assert(fixtureArg.replaceAll("\\","/").endsWith("/app/fixtures/sample-data"), "Only the tracked synthetic repository fixture is permitted");
const home = await mkdtemp(join(scratch, "binary-sequence-"));
const data = join(home, "workspace fixture");
const conf = join(home, "xdg-config");
await mkdir(conf);
await cp(fixture, data, { recursive: true, errorOnExist: true, force: false });
await writeFile(join(data, ".tesseract-prototype-workspace"), "", { flag: "wx" });
const env = { PATH: "", HOME: home, TMPDIR: home, XDG_DATA_HOME: home, XDG_CONFIG_HOME: conf, ...(win?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,USERPROFILE:home,LOCALAPPDATA:conf,APPDATA:conf,TEMP:home,TMP:home}:{}) };
const sha = value => createHash("sha256").update(value).digest("hex");
const realData=await realpath(data); const expectedWorkspace = sha(win?realData.toLowerCase():realData);
const version = mode ? "1.0.4" : "1.0.5";
const note1 = { id: "old-release-fixture", title: "synthetic baseline only", body: "old note survives all four boots" };
const note2 = { id: "new-release-fixture", title: "candidate wrote this", body: "new note present after restart and rollback" };
const receipts = [];
const state = join(home,"mock-provider.json");
const token = join(home,".tesseract","google-token.json");
const max = async (p, ms = 10000) => { let timer;
  try { return await Promise.race([p,new Promise((_, reject) => { timer=setTimeout(()=>reject(new Error("fixture timeout")), ms); })]); }
  finally { clearTimeout(timer); }
};
async function portFree(port = 0) {
  const s = createServer().listen(port,"127.0.0.1");
  await max(once(s,"listening"));
  const result = s.address().port;
  await max(new Promise((ok, fail)=>s.close(e=>e?fail(e):ok())));
  return result;
}
const port = await portFree();
async function fingerprint(root) {
  const h = createHash("sha256");
  for (const name of ["backend/server.mjs","web/index.html"]) {
    const b = await readFile(join(root, name)); h.update(b.length+":").update(b);
  }
  return h.digest("hex");
}
async function withServer(packagePath, release, phase, check, allowMock = false) {
  assert(packagePath===base||packagePath===candidate);
  const root=await lifecycle.install(release);
  assert(!(await lstat(root)).isSymbolicLink());
  const entry = win?join(dirname(root),"tesseract-sidecar.exe"):join(root,"tesseract-candidate-sidecar");
  const obj = await lstat(entry); assert(obj.isFile() && !obj.isSymbolicLink());
  const child = spawn(entry,["server","--resources",root,"--data",data,"--port",String(port)],{
    cwd:home, env:allowMock?{...env,NODE_OPTIONS:"--import="+new URL("./calendar-fake.mjs",import.meta.url).href,TESSERACT_FIXTURE_PROVIDER_STATE:state}:env, stdio:["pipe","ignore","ignore"],
  });
  const finished = once(child, "close");
  finished.catch(()=>{});
  child.stdin.on("error",()=>{});
  const api = async (route, body, expected=body?201:200) => {
    const res=await fetch("http://127.0.0.1:"+port+"/api/"+route,{
      redirect:"error", signal:AbortSignal.timeout(3000),
      ...(body && {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})
    });
    assert.equal(res.status, expected,route);
    return res.json();
  };
  try {
    await max(once(child,"spawn"));
    let session;
    for(let i=0;i<140;i++){
      assert(child.exitCode===null&&!child.signalCode, "Packaged sidecar exited before verified startup");
      session=await api("session").catch(()=>null);
      if(session) break;
      await sleep(35);
    }
    const build=await fingerprint(root);
    assert(session?.ok&&session.local);
    assert.deepEqual(session.desktop,{version:"0.6.8-rc.3", release, build, workspace:expectedWorkspace});
    const before = await api("health");
    await check(api);
    const after = await api("health");
    assert.deepEqual(before.problems,[]); assert.deepEqual(after.problems,[]);
    // No provider credentials are configured or ever read from an outside profile.
    const google=await api("google"); assert.equal(google.connected, allowMock);
    const drive=await api("drive"); assert.equal(drive.account, null);
    receipts.push({phase,release,build,health:true,calendarMocked:allowMock,driveDisconnected:true});
  } finally {
    if(child.stdin.writable) child.stdin.end("QUIT\n");
    try { assert.deepEqual(await max(finished,7000),[0,null]); } catch(e){
      if(child.exitCode===null&&!child.signalCode) child.kill("SIGKILL"); throw e;
    }
    await portFree(port); // do not claim cleanup merely from the direct parent's exit
  }
}
async function exactNote(api, note) {
  const saved = await api("notes/"+note.id);
  assert.deepEqual([saved.title,saved.body],[note.title,note.body]);
}
await withServer(base,"1.0.4","baseline",async api=>{await api("notes",note1);await exactNote(api,note1);});
if(mock){
  await mkdir(join(home,".tesseract"));
  await mkdir(join(data,"schedule"));
  await writeFile(state,JSON.stringify({events:[]}),{flag:"wx",mode:0o600});
  await writeFile(token,JSON.stringify({access_token:"fixture-access-not-a-credential",refresh_token:"fixture-refresh",expires_at:Date.now()+3600000}),{flag:"wx",mode:0o600});
  await writeFile(join(data,"schedule","google.yaml"),"calendar_id: fixture-calendar\npull_calendars: []\npush: {events: true, task_dues: false, course_slots: false, exams: false}\n",{flag:"wx",mode:0o600});
}
const sync = api => api("google/sync",{},200);
const providerEvents = async () => JSON.parse(await readFile(state,"utf8")).events;
const noOp = async api => {
  const outcome=await sync(api);
  assert.deepEqual([outcome.pulled,outcome.pushed,outcome.removed],[0,0,0]);
  assert.equal((await providerEvents()).length,1);
};
await withServer(candidate,version,"candidate-upgrade",async api=>{
  await exactNote(api,note1);await api("notes",note2);
  if(mock){
    await sync(api); // Join/drain the startup sync before creating the fixture event.
    await api("events",{title:"Synthetic extra calendar event",date:"2026-12-20"});
    assert.equal((await sync(api)).pushed,1);
    await noOp(api);
  }
},mock);
await withServer(candidate,version,"candidate-restart",async api=>{
  await exactNote(api,note1);await exactNote(api,note2);
  const before = await api("activity");
  await api("health");await api("notes");await api("drive");await api("google");
  assert.deepEqual(await api("activity"),before);
  if(mock) await noOp(api);
},mock);
if(mock){
  const journal = JSON.parse(await readFile(join(home,".tesseract","google-sync.json"),"utf8"));
  assert.deepEqual(Object.keys(journal.pending_inserts??{}),[]);assert.deepEqual(Object.keys(journal.pending_patches??{}),[]);
  await rename(token,token+".offline-fixture"); // Never authenticate old code or use real Google on rollback.
}
await withServer(base,"1.0.4","baseline-rollback",async api=>{await exactNote(api,note1);await exactNote(api,note2);});
assert.equal(receipts[0].build,receipts[3].build);
assert.equal(receipts[1].build,receipts[2].build);
if(!mode) assert.notEqual(receipts[0].build,receipts[1].build);
await lifecycle.verifyAll();
console.log(JSON.stringify({scope:"Fresh native Windows/Ubuntu OS package install with installed sidecar (not GUI)", nativeInstallerExercised:true, windowsProgramOnlyReplacement:true, externalCandidateDataSentinelPreserved:true, nativeGuiTested:false, liveGoogle:false, mockedNoOpCalendarSync:mock, baselineSelfCheck:!!mode, observed:receipts}, null, 2));
