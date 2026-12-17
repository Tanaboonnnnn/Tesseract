// Exercise the exact installed Node/backend/assets on isolated profiles.
// Transport-only preload replaces Google fetch; this does not prove live Google or native Picker.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [payload, build, mode] = process.argv.slice(2);
const sourceSmoke = mode === "--source-test";
assert(isAbsolute(payload) && /^[a-f0-9]{64}$/.test(build));
assert(sourceSmoke || mode === undefined && process.env.TESSERACT_INSTALLER_SMOKE === "1" &&
       process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted",
       "Native smoke requires the explicitly enabled disposable CI runner");
const runtime = sourceSmoke ? process.execPath : join(payload, "node", process.platform === "win32" ? "node.exe" : "node");
const backend = join(payload, "backend", "server.mjs");
for (const file of [runtime, backend, join(payload, "web", "index.html")]) assert((await lstat(file)).isFile());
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
let step = "fixture", lastIssue = "";
const setMode = value => writeFile(modeFile, value);

async function until(read) {
  const end = performance.now() + 30000;
  while (performance.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(80);
  }
  throw Error("condition-not-met");
}

async function launch(name, test) {
  step = name + " boot";
  lastIssue = "";
  const home = join(root, name), workspace = join(home, "workspace"), config = join(home, ".tesseract");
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
  const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: "",
    TMPDIR: root, TEMP: root, TMP: root, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home,
    TESSERACT_SUPERVISED: "1", TESSERACT_LAUNCH_ID: launchId, TESSERACT_WEB_DIR: join(payload, "web") };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) if (process.env[key]) env[key] = process.env[key];
  const child = spawn(runtime, ["--import", transport, backend, "--desktop", "--port", String(port),
    "--data", workspace], { cwd: root, env, windowsHide: true });
  const closed = once(child, "close");
  child.stdin.on("error", () => {});
  let leaked = false, lastTail = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => {
    lastTail = lastTail.slice(-256) + String(bytes);
    leaked ||= sensitive.test(lastTail);
  });
  const api = async (route, { method = "GET", body, status = method === "POST" ? 201 : 200, headerOrigin = origin } = {}) => {
    const result = await fetch(origin + "/api/" + route, { method, redirect: "error", signal: AbortSignal.timeout(6000),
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
    const code = state.error?.code;
    if (typeof code === "string" && /^[a-z-]{1,40}$/.test(code)) lastIssue = code;
    return !state.busy && fn(state) ? state : null;
  });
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
    const consent = await fetch(callback, { redirect: "error", signal: AbortSignal.timeout(25000) });
    assert.equal(consent.status, 200);
    await consent.text();
    await settled(s => s.account?.email === account && !s.error);
  };
  try {
    const session = await until(async () => {
      assert(child.exitCode === null && child.signalCode === null);
      return api("session").catch(() => null);
    });
    assert(session.local && session.desktop?.launchId === launchId && session.desktop.release === "1.0.2");
    assert.equal(session.desktop.build, build);
    await test({ api, action, settled, connect, home, workspace });
  } finally {
    if (child.stdin.writable) child.stdin.end("QUIT\n");
    const guard = setTimeout(() => child.kill("SIGKILL"), 12_000);
    try { assert.deepEqual(await closed, [0, null]); } finally { clearTimeout(guard); }
    assert(!leaked, "OAuth material in child output");
    assert.equal((await counters()).rejected, 0, "synthetic Google rejected a call");
  }
}

try {
  await writeFile(remote, JSON.stringify({ files: [], listings: 0, downloads: 0, refreshes: 0, rejected: 0 }), { mode: 0o600 });
  await setMode("healthy");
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
  console.log(JSON.stringify({ exercised: sourceSmoke ? "compiled-source" : "installed-payload", transport: "synthetic",
    profiles: 2, create: true, reselect: true, syncNow: true, startup: true, unchangedPayload: 0,
    verifiedClassroomDraft: true, verifiedThaiAttachment: true, partialQuizAndLesson: true, offlineLocalWork: true, conflictRecoveryCopy: true,
    reconnect: true, expiredGrant: true, liveProvider: false, nativePicker: false }));
} catch (error) {
  const line = String(error.stack).match(/installed-drive-smoke\.mjs:(\d+)/)?.[1];
  throw Error("Synthetic installed Drive test failed: " + step + (line ? " (line " + line + ")" : "") + (lastIssue ? " [" + lastIssue + "]" : ""));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
}
