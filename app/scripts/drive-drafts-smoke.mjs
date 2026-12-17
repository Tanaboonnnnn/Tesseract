// Compiled desktop backend + Playwright + synthetic Google. Never uses a real workspace or account.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Store } from "../packages/core/src/index.ts";

const driver = process.env.TESSERACT_PLAYWRIGHT_ENTRY;
assert(driver, "Provide an isolated Playwright Core installation");
const { chromium } = await import(pathToFileURL(resolve(driver)).href);
const fixture = new URL("./drive-google-fixture.mjs", import.meta.url).href;
const executable = fileURLToPath(new URL("../apps/server/dist/server.mjs", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "tesseract-drive-smoke-drafts-"));
const remote = join(root, "fake-drive.json");
const fake = async () => JSON.parse(await readFile(remote, "utf8"));
const secret = /synthetic-(?:access|refresh|secret|code)|[?&](?:state|code_challenge)=/;
const quizId = "draft-portable-quiz";
const quizTitle = "Portable quiz work";
const courseId = "draft-portable-classroom";
const courseTitle = "Portable classroom work";
const lessonId = "chapter-one";
const generalText = "คำตอบร่าง ซิงค์ข้ามเครื่อง";
const classroomText = "ร่างคำอธิบายที่ยังไม่ส่ง";
const finalText = "Synthetic complete answer";
const sentGeneral = "/quizzes/" + quizId;
const sentCourse = "/learning/classroom/" + courseId + "?tab=check#" + lessonId;
const classBase = "classroom/published/" + courseId;
const quizPrompts = ["General single", "General multi", "General short", "General unanswered"];
const classroomPrompts = ["Classroom single", "Classroom multi", "Classroom explain"];
const quizOptions = { single: ["Single A", "Single B"], multi: ["Multi A", "Multi B", "Multi C"], last: ["Last A", "Last B"] };
const classOptions = { single: ["Class single A", "Class single B"], multi: ["Class multi A", "Class multi B", "Class multi C"] };
const course = {
  schema_version: 1, course_id: courseId, title: courseTitle, language: "en",
  sources: [{ id: "ref", title: "Synthetic remote reference", url: "https://example.invalid/reference", accessed_on: "2026-12-17",
    rights: "reference-only", summary: "Synthetic reference; must not be fetched in this test." }],
  lessons: [{
    id: lessonId, title: "Synthetic chapter", objective: "Verify draft portability", source_ids: ["ref"],
    blocks: [{ type: "text", markdown: "This is synthetic QA data." }],
    questions: [
      { id: "single", type: "single", prompt: classroomPrompts[0], choices: classOptions.single, correct: [0], explanation: "Single grade proof." },
      { id: "multi", type: "multi", prompt: classroomPrompts[1], choices: classOptions.multi, correct: [0, 2], explanation: "Multi grade proof." },
      { id: "explain", type: "explain", prompt: classroomPrompts[2], rubric: ["Names a cause"], model_answer: "Explicit grade proof." }
    ],
  }],
};
let browser, step = "initial setup";

async function until(label, read) {
  for (let i = 0; i < 160; i++) {
    const result = await read();
    if (result) return result;
    await delay(75);
  }
  throw Error("Timed out: " + label);
}

async function launch(name, test, viewport) {
  step = name + ": starting desktop profile";
  const home = join(root, name), workspace = join(home, "workspace"), settings = join(home, ".tesseract");
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await mkdir(settings, { recursive: true, mode: 0o700 });
  const clientPath = join(settings, "google-drive-client.json");
  try {
    await writeFile(clientPath, JSON.stringify({ installed: {
      client_id: "000000000000-demo.apps.googleusercontent.com", client_secret: "synthetic-secret",
    } }), { mode: 0o600, flag: "wx" });
  } catch (error) { if (error.code !== "EEXIST") throw error; }

  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = String(socket.address().port);
  await new Promise(resolve => socket.close(resolve));
  const base = "http://127.0.0.1:" + port;
  const launchId = randomUUID();
  const child = spawn(process.execPath, ["--import", fixture, executable, "--desktop", "--port", port, "--data", workspace],
    { cwd: root, env: { HOME: home, USERPROFILE: home, PATH: "", TMPDIR: root, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home,
      TESSERACT_SUPERVISED: "1", TESSERACT_LAUNCH_ID: launchId } });
  const exited = once(child, "close");
  child.stdin.on("error", () => {});
  let logs = "", context;
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => { logs += bytes; });
  async function api(path, { method = "GET", body, status = 200 } = {}) {
    const response = await fetch(base + "/api/" + path, { method, redirect: "error", signal: AbortSignal.timeout(5000),
      ...(body !== undefined && { headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body) }) });
    assert.equal(response.status, status);
    const raw = await response.text();
    assert(!secret.test(raw), "Local API leaked OAuth material");
    return raw ? JSON.parse(raw) : null;
  }
  try {
    const info = await until("desktop startup", async () => {
      assert(child.exitCode === null && child.signalCode === null);
      return api("session").catch(() => null);
    });
    assert(info.local && info.desktop?.launchId === launchId, "Not our disposable installed-profile simulation");
    context = await browser.newContext({ serviceWorkers: "block", reducedMotion: "reduce", ...(viewport ? { viewport } : {}) });
    let external = 0, pageFailures = 0;
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin === base) return route.continue();
      external++;
      return route.abort();
    });
    await context.addInitScript(() => { window.open = url => { window.testLogin = url; return null; }; });
    const page = await context.newPage();
    page.on("pageerror", () => { pageFailures++; });
    page.on("dialog", dialog => { void dialog.accept(); });
    page.setDefaultTimeout(12_000);
    const card = page.locator(".panel").filter({ has: page.getByRole("heading", { name: /^Google Drive$/i }) });
    const button = name => card.getByRole("button", { name, exact: true });
    const go = path => page.goto(base + path);
    const setting = () => go("/settings");
    async function connect() {
      await page.evaluate(() => { window.testLogin = null; });
      await button("Connect Google Drive").click();
      await page.waitForFunction(() => !!window.testLogin);
      const grant = new URL(await page.evaluate(() => window.testLogin));
      assert.equal(grant.origin + grant.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
      assert.equal(grant.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.file");
      assert.equal(grant.searchParams.get("code_challenge_method"), "S256");
      const callback = new URL(grant.searchParams.get("redirect_uri"));
      assert(callback.protocol === "http:" && callback.hostname === "127.0.0.1" && Number(callback.port) > 0 &&
        callback.pathname === "/callback" && !callback.username && !callback.password && !callback.hash && !callback.search);
      callback.search = new URLSearchParams({ state: grant.searchParams.get("state"), code: "synthetic-code" }).toString();
      const response = await fetch(callback, { signal: AbortSignal.timeout(5000), redirect: "error" });
      assert.equal(response.status, 200);
      await response.text();
      await until("scoped fake account linked", async () => (await api("drive")).account);
    }
    async function manualSync() {
      const before = await api("drive");
      assert(!before.busy && before.folder?.id === "folder_A");
      await button("Sync now").click();
      return until("manual sync finished", async () => {
        const state = await api("drive");
        assert(!state.error && state.phase !== "conflict", "Manual sync failed");
        return !state.busy && state.lastSync && state.lastSync !== before.lastSync && state;
      });
    }
    await test({ page, card, button, api, connect, manualSync, workspace, go, setting });
    assert.equal(external, 0, "Browser attempted an external request");
    assert.equal(pageFailures, 0, "Unexpected browser exception");
    assert.equal((await fake()).rejected, 0, "Unexpected external lookup in the server fixture");
  } finally {
    await context?.close().catch(() => {});
    if (child.stdin.writable) child.stdin.end("QUIT\n");
    const guard = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { assert.deepEqual(await exited, [0, null]); } finally { clearTimeout(guard); }
    assert(!secret.test(logs), "OAuth material was printed by the sandboxed desktop server");
  }
}

async function seed({ workspace, api }) {
  await mkdir(join(workspace, "skills"), { recursive: true });
  await copyFile(new URL("../fixtures/sample-data/skills/taxonomy.yaml", import.meta.url), join(workspace, "skills", "taxonomy.yaml"));
  const local = new Store({ dataDir: workspace, agent: "synthetic-draft-qa" });
  local.createQuiz({ id: quizId, title: quizTitle, skills: { testing: 1 }, difficulty: "medium",
    questions: [
      { type: "single", q: quizPrompts[0], choices: quizOptions.single, answer: 0 },
      { type: "multi", q: quizPrompts[1], choices: quizOptions.multi, answers: [0, 2] },
      { type: "short", q: quizPrompts[2], accept: [finalText] },
      { type: "single", q: quizPrompts[3], choices: quizOptions.last, answer: 0 },
    ] });
  const receipt = await api("classroom/import", { method: "POST", status: 201, body: {
    format: "json", contents: Buffer.from(JSON.stringify(course)).toString("base64"), confirm: true, request_id: "draft-fixture",
  } });
  assert(receipt.ok);
  await api("classroom/drafts/" + receipt.revision_id + "/publish", { method: "POST", body: {} });
}

function classroomPanel(page, index) {
  return page.locator(".classroom-reading__panel").filter({ has: page.getByText(classroomPrompts[index], { exact: true }) });
}

async function checkGeneral(page, { text = generalText, filled = true, last = false } = {}) {
  await page.getByRole("heading", { name: quizTitle }).waitFor();
  assert.equal(await page.getByRole("radio", { name: quizOptions.single[0], exact: true }).isChecked(), filled);
  assert.equal(await page.getByRole("checkbox", { name: quizOptions.multi[0], exact: true }).isChecked(), filled);
  assert.equal(await page.getByRole("checkbox", { name: quizOptions.multi[1], exact: true }).isChecked(), false);
  assert.equal(await page.getByRole("checkbox", { name: quizOptions.multi[2], exact: true }).isChecked(), filled);
  assert.equal(await page.getByPlaceholder("Type your answer").inputValue(), filled ? text : "");
  assert.equal(await page.getByRole("radio", { name: quizOptions.last[0], exact: true }).isChecked(), last);
  assert.equal(await page.getByRole("button", { name: "Submit", exact: true }).isEnabled(), filled && last);
}

async function checkClassroom(page, { text = classroomText, multi = true, single = true, submitted = false } = {}) {
  await page.getByText(classroomPrompts[2], { exact: true }).waitFor();
  const singular = classroomPanel(page, 0), multiple = classroomPanel(page, 1), explain = classroomPanel(page, 2);
  const first = singular.getByRole("radio", { name: classOptions.single[0], exact: true });
  assert.equal(await first.isChecked(), single);
  assert.equal(await first.isDisabled(), submitted);
  assert.equal(await multiple.getByRole("checkbox", { name: classOptions.multi[0], exact: true }).isChecked(), multi);
  assert.equal(await multiple.getByRole("checkbox", { name: classOptions.multi[1], exact: true }).isChecked(), false);
  assert.equal(await multiple.getByRole("checkbox", { name: classOptions.multi[2], exact: true }).isChecked(), multi);
  assert.equal(await explain.getByRole("textbox").inputValue(), text);
  assert.equal(await explain.getByRole("textbox").isDisabled(), false);
}

const quizDraft = "quizzes/" + quizId + "/draft";
const nothing = [null, null, null, null];
const draftAnswers = [0, [0, 2], generalText, null];
const classAnswers = { single: [0], multi: [0, 2], explain: classroomText };
const equality = (a, b) => {
  try { assert.deepEqual(a, b); return true; }
  catch { return false; }
};
async function classDraftPath(api) {
  const rev = (await api(classBase)).revision_id;
  return classBase + "/draft?" + new URLSearchParams({ revision: rev, lesson: lessonId }).toString();
}
async function saved(api, path, expected, index) {
  return until("durable partial answer", async () => {
    const result = await api(path);
    return result.token && equality(result.answers, expected) && result.index === index && result;
  });
}
async function restored(read) {
  await until("reopened form shows the durable draft", async () => {
    try { await read(); return true; } catch { return false; }
  });
}
async function openGeneral(ctx) {
  await ctx.go(sentGeneral);
  await ctx.page.getByRole("heading", { name: quizTitle }).waitFor();
}
async function openClassroom(ctx) {
  await ctx.go(sentCourse);
  await ctx.page.getByText(classroomPrompts[2], { exact: true }).waitFor();
}
async function generalEdits(page, complete = false) {
  await page.getByRole("radio", { name: quizOptions.single[0], exact: true }).check();
  for (const i of [0, 2]) await page.getByRole("checkbox", { name: quizOptions.multi[i], exact: true }).check();
  await page.getByPlaceholder("Type your answer").fill(complete ? finalText : generalText);
  if (complete) await page.getByRole("radio", { name: quizOptions.last[0], exact: true }).check();
}
async function classroomEdits(page, text = classroomText) {
  await classroomPanel(page, 0).getByRole("radio", { name: classOptions.single[0], exact: true }).check();
  for (const i of [0, 2]) await classroomPanel(page, 1).getByRole("checkbox", { name: classOptions.multi[i], exact: true }).check();
  await classroomPanel(page, 2).getByRole("textbox").fill(text);
}
async function waitSync(api) {
  return until("automatic receive/check finished", async () => {
    const state = await api("drive");
    assert(!state.error && state.phase !== "conflict");
    return !state.busy && state.phase === "current" && !!state.lastSync && state;
  });
}
async function checkUngraded(api) {
  const q = await api("quizzes/" + quizId);
  assert.equal(q.status, "open");
  assert.equal(q.assessment, null);
  assert(q.questions.every(q => !Object.hasOwn(q, "answer") && !Object.hasOwn(q, "answers") && !Object.hasOwn(q, "accept")));
  assert.equal((await api("assessments")).length, 0);
  assert.equal((await api(classBase + "/attempts")).length, 0);
}
async function checkConsumed(ctx, text) {
  const { api, page } = ctx;
  const draft = await api(quizDraft);
  assert.deepEqual(draft.answers, nothing);
  assert.equal(draft.index, null);
  const quiz = await api("quizzes/" + quizId);
  assert.equal(quiz.status, "done");
  assert.equal((await api("assessments")).length, 1);
  assert.equal((await api(classBase + "/attempts")).length, 1);
  const path = await classDraftPath(api);
  assert.deepEqual((await api(path)).answers, { explain: text });
  await openClassroom(ctx);
  await restored(() => checkClassroom(page, { text, multi: false, submitted: true }));
  await openGeneral(ctx);
  await page.getByText("Score", { exact: true }).waitFor();
  assert.equal(await page.getByPlaceholder("Type your answer").count(), 0);
}

try {
  await writeFile(remote, JSON.stringify({ files: [], listings: 0, downloads: 0, refreshes: 0, rejected: 0 }), { mode: 0o600 });
  browser = await chromium.launch({ headless: true, executablePath: process.env.TESSERACT_CHROMIUM });
  await launch("sender", async ctx => {
    const { page, api } = ctx;
    step = "seed synthetic authored study data and verify empty draft state";
    await seed(ctx);
    const classPath = await classDraftPath(api);
    assert.deepEqual((await api(quizDraft)).answers, nothing);
    assert.deepEqual((await api(classPath)).answers, {});
    assert.equal((await api("drive")).account, null);
    step = "save unfinished quiz forms while offline and Google Drive disconnected";
    await openGeneral(ctx);
    await generalEdits(page);
    await saved(api, quizDraft, draftAnswers, 2);
    await page.getByText("Draft saved on this computer", { exact: true }).waitFor();
    assert(await page.getByRole("button", { name: "Submit", exact: true }).isDisabled());
    await openClassroom(ctx);
    await classroomEdits(page);
    await saved(api, classPath, classAnswers, 2);
    await checkUngraded(api);
    assert.equal((await fake()).listings, 0);
    assert.equal((await fake()).files.length, 0);
  });
  let lastSync;
  await launch("sender", async ctx => {
    const { page, api, card, button } = ctx;
    step = "cold reopen offline: values, question index and ungraded status restored";
    await openGeneral(ctx);
    await restored(() => checkGeneral(page));
    assert.equal((await api(quizDraft)).index, 2);
    assert.equal(await page.locator('fieldset[data-quiz-question="2"]').count(), 1);
    await page.getByRole("button", { name: "Go to question 3", exact: true }).waitFor();
    await openClassroom(ctx);
    await restored(() => checkClassroom(page));
    assert.equal((await api(await classDraftPath(api))).index, 2);
    await page.getByRole("button", { name: "Resume question 3", exact: true }).waitFor();
    await checkUngraded(api);
    assert.equal((await api("drive")).account, null);
    step = "create a private folder without automatic upload";
    await ctx.setting();
    await ctx.connect();
    await button("Create a new folder").click();
    await card.getByLabel("New folder name in My Drive").fill("Study on both");
    await button("Create folder").click();
    await until("new folder linked", async () => {
      const selected = await api("drive");
      return !selected.busy && selected.folder?.id === "folder_A";
    });
    assert.equal((await fake()).files.length, 0);
    step = "explicit Sync now sends drafts to fake Google";
    lastSync = (await ctx.manualSync()).lastSync;
    await checkUngraded(api);
  });
  const sent = await fake();
  assert(sent.files.some(file => file.meta.name.startsWith("tesseract-blob-")));
  assert.equal(sent.files.filter(file => file.meta.name.startsWith("tesseract-v1-root-")).length, 1);
  await launch("sender", async ({ api }) => {
    step = "unchanged startup checks metadata without payload changes";
    const state = await waitSync(api);
    assert.notEqual(state.lastSync, lastSync);
    assert.equal(state.transfers.uploads, 0);
    assert.equal(state.transfers.downloads, 0);
  });
  const unchanged = await fake();
  assert(unchanged.refreshes > sent.refreshes && unchanged.listings > sent.listings);
  assert.deepEqual(unchanged.files, sent.files);
  assert.equal(unchanged.downloads, sent.downloads);

  const afterClear = "ยังทำต่อหลังล้างร่าง";
  await launch("receiver", async ctx => {
    const { page, api, card, button } = ctx;
    step = "fresh device: select exact existing folder and automatically import";
    assert.equal((await api("quizzes")).length, 0);
    assert.equal((await api("classroom/published")).length, 0);
    await ctx.setting();
    await ctx.connect();
    await card.getByRole("combobox").filter({ has: page.locator('option[value="id:folder_A"]') }).selectOption("id:folder_A");
    await button("Choose folder").click();
    const incoming = await waitSync(api);
    assert.equal(incoming.folder?.id, "folder_A");
    assert(incoming.transfers.downloads > 0 && incoming.transfers.uploads === 0);
    assert.deepEqual((await fake()).files, sent.files);
    assert.equal(await button("Use on this PC").count(), 0);
    step = "fresh device: verify both drafts and the current question without grading";
    await openGeneral(ctx);
    await restored(() => checkGeneral(page));
    assert.equal((await api(quizDraft)).index, 2);
    await page.getByRole("button", { name: "Go to question 3", exact: true }).waitFor();
    await openClassroom(ctx);
    await restored(() => checkClassroom(page));
    const lessonDraft = await classDraftPath(api);
    assert.equal((await api(lessonDraft)).index, 2);
    await checkUngraded(api);
    step = "explicitly check one Classroom answer without completing neighboring drafts";
    await classroomPanel(page, 0).getByRole("button", { name: "Check answer", exact: true }).click();
    await until("one actual classroom attempt", async () => (await api(classBase + "/attempts")).length === 1);
    await until("submitted question no longer draft", async () => {
      const draft = await api(lessonDraft);
      const { single, ...rest } = classAnswers;
      return equality(draft.answers, rest);
    });
    assert.equal((await api("assessments")).length, 0);
    step = "clear Classroom draft; explicitly save another unfinished explanation";
    const beforeClassClear = await api(lessonDraft);
    await page.getByRole("button", { name: "Clear unfinished answers", exact: true }).click();
    const classCleared = await saved(api, lessonDraft, {}, null);
    assert.notEqual(classCleared.token, beforeClassClear.token);
    await api(lessonDraft, { method: "PUT", status: 409, body: beforeClassClear });
    assert.deepEqual((await api(lessonDraft)).answers, {});
    await restored(() => checkClassroom(page, { text: "", multi: false, submitted: true }));
    await classroomPanel(page, 2).getByRole("textbox").fill(afterClear);
    await saved(api, lessonDraft, { explain: afterClear }, 2);
    step = "clear general quiz draft and submit a separately completed attempt";
    await openGeneral(ctx);
    await restored(() => checkGeneral(page));
    const beforeQuizClear = await api(quizDraft);
    await page.getByRole("button", { name: "Clear draft", exact: true }).click();
    const quizCleared = await saved(api, quizDraft, nothing, null);
    assert.notEqual(quizCleared.token, beforeQuizClear.token);
    await api(quizDraft, { method: "PUT", status: 409, body: beforeQuizClear });
    assert.deepEqual((await api(quizDraft)).answers, nothing);
    await restored(() => checkGeneral(page, { filled: false }));
    assert.equal((await api("assessments")).length, 0);
    await generalEdits(page, true);
    await saved(api, quizDraft, [0, [0, 2], finalText, 0], 3);
    await page.getByRole("button", { name: "Submit", exact: true }).click();
    await page.getByText(/4 of 4 correct/).waitFor();
    await checkConsumed(ctx, afterClear);
    step = "Sync now propagates only the completed attempt and remaining drafts";
    await ctx.setting();
    await ctx.manualSync();
  });

  await launch("sender", async ctx => {
    step = "original device starts and consumes submitted/cleared drafts without resurrection";
    await waitSync(ctx.api);
    await checkConsumed(ctx, afterClear);
  });

  const localConflict = "unsynced receiver version";
  const remoteConflict = "shared Drive version";
  await launch("receiver", async ctx => {
    step = "make a separate unsent local draft on the receiver";
    await waitSync(ctx.api);
    await openClassroom(ctx);
    await classroomPanel(ctx.page, 2).getByRole("textbox").fill(localConflict);
    await saved(ctx.api, await classDraftPath(ctx.api), { explain: localConflict }, 2);
  });
  await launch("sender", async ctx => {
    step = "update the same unsent prompt on the sender, and Sync now";
    await waitSync(ctx.api);
    await openClassroom(ctx);
    await classroomPanel(ctx.page, 2).getByRole("textbox").fill(remoteConflict);
    await saved(ctx.api, await classDraftPath(ctx.api), { explain: remoteConflict }, 2);
    await ctx.setting();
    await ctx.manualSync();
  });
  const shared = await fake();
  await launch("receiver", async ctx => {
    step = "conflicting startup preserves unsynced draft locally and leaves remote data unchanged";
    const conflict = await until("conflict instead of overwrite", async () => {
      const state = await ctx.api("drive");
      assert(!state.error);
      return !state.busy && state.phase === "conflict" && state;
    });
    assert.equal(conflict.transfers.uploads, 0);
    assert(conflict.incoming.length > 0);
    await checkConsumed(ctx, localConflict);
    assert.deepEqual((await fake()).files, shared.files);
  });
  await launch("narrow-local", async ctx => {
    const { page, api } = ctx;
    step = "390px view: the first physical click saves the radio and checkbox answers";
    await seed(ctx);
    await openGeneral(ctx);
    await generalEdits(page);
    await saved(api, quizDraft, draftAnswers, 2);
    await openClassroom(ctx);
    await classroomEdits(page);
    await saved(api, await classDraftPath(api), classAnswers, 2);
    await checkUngraded(api);
    assert.equal((await api("drive")).account, null);
    assert.deepEqual((await fake()).files, shared.files);
  }, { width: 390, height: 844 });
  console.log(JSON.stringify({ transport: "synthetic-google", profiles: 2, draftKinds: 6, localColdRestart: true,
    position: true, ungraded: true, explicitSync: true, freshAutomaticRestore: true, unchangedStartupPayload: 0,
    crossDeviceClearAndSubmit: true, divergentDraftsPreserved: true, narrowFirstClicks: true }));
} catch (error) {
  // Do not emit site URLs, answer data, access credentials, filesystem paths, or test traces into build logs.
  const line = String(error.stack).match(/drive-drafts-smoke\.mjs:(\d+)/)?.[1];
  console.error("Compiled draft smoke failed at " + step + (line ? " (line " + line + ")" : ""));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
}
