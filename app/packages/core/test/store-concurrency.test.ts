import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { exportWorkspace } from "../src/backup.ts";
import { Store } from "../src/store.ts";
import { makeStore } from "./helpers.ts";

const worker = join(import.meta.dirname, "fixtures/store-writer.ts");
const quiz = "2026-11-23-kubernetes-deployments";
let store: Store;
beforeEach(() => { store = makeStore({ agent: "web-ui" }); });
afterEach(() => { rmSync(store.dataDir, { recursive: true, force: true }); });

function interrupt(scenario: string, status = 71) {
  const child = spawnSync(process.execPath, [worker, store.dataDir, scenario], { encoding: "utf8", timeout: 10_000 });
  expect(child.status, child.stderr).toBe(status);
}

it("keeps both acknowledged task additions and their undo history across processes", async () => {
  const dir = store.dataDir;
  const alias = dir + "-alias";
  symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  const child = fork(worker, [alias, "add-task"], { execArgv: [] });
  const exited = once(child, "exit");
  try {
    const signal = await Promise.race([once(child, "message"), exited]);
    expect(signal[0]).toBe("snapshot");
    const added = store.addTask("weather-app", { title: "From web" });
    expect((await exited)[0]).toBe(0);
    const reopened = new Store({ dataDir: dir, agent: "check" });
    const tasks = () => reopened.getProject("weather-app").tasks;
    expect(tasks().slice(-2)).toMatchObject([
      { id: "t-005", title: "From stdio" },
      { id: "t-006", title: "From web" },
    ]);
    expect(added.id).toBe("t-006");
    const history = reopened.listActivity();
    expect(history.map(e => e.agent)).toEqual(["web-ui", "stdio"]);
    expect(() => reopened.undo(history[1]!.id)).toThrow(/changed after/);
    reopened.undo(history[0]!.id);
    expect(tasks().at(-1)?.title).toBe("From stdio");
    reopened.undo(history[1]!.id);
    expect(tasks()).toHaveLength(4);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    unlinkSync(alias);
  }
}, 15_000);

it.each(["{", "null"])("rejects invalid activity %s before modifying any data", (bad) => {
  const log = join(store.dataDir, ".activity/log.jsonl");
  const before = store.getProject("weather-app");
  writeFileSync(log, bad);
  expect(() => store.addTask("weather-app", { title: "Retry" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  expect(store.getProject("weather-app")).toEqual(before);
  expect(readFileSync(log, "utf8")).toBe(bad);
  writeFileSync(log, "");
  store.addTask("weather-app", { title: "Retry" });
  expect(store.getProject("weather-app").tasks).toHaveLength(before.tasks.length + 1);
});

it.each([
  ["fail-assessment", 72],
  ["fail-log", 72],
  ["exit-after-assessment", 71],
] as const)("recovers all quiz records after %s and allows exactly one retry", (scenario, status) => {
  const dir = store.dataDir;
  const topics = join(dir, "learning/kubernetes/topics.yaml");
  const before = readFileSync(topics, "utf8");
  interrupt(scenario, status);
  expect(readdirSync(join(dir, "assessments")).some(name => name.endsWith(".tmp"))).toBe(false);
  const reopened = new Store({ dataDir: dir, agent: "retry" });
  expect(reopened.getQuiz(quiz).status).toBe("open");
  expect(existsSync(join(dir, "assessments", quiz + ".md"))).toBe(false);
  expect(readFileSync(topics, "utf8")).toBe(before);
  expect(reopened.listActivity()).toEqual([]);
  expect(reopened.submitQuiz(quiz, [1, 1, 0, 1]).score).toBe(100);
  expect(() => reopened.submitQuiz(quiz, [1, 1, 0, 1])).toThrow(/already taken/);
  expect(reopened.listActivity()).toHaveLength(1);
}, 15_000);

it("recovers on an existing reader, while preview and backup leave interrupted changes alone", () => {
  const dataDir = store.dataDir;
  const pending = join(dataDir, ".activity/log.jsonl.pending");
  const archive = join(dataDir, "backup.json");
  interrupt("exit-after-assessment");
  const contents = readFileSync(pending);
  expect(() => new Store({ dataDir, agent: "preview", readOnly: true })).toThrow();
  expect(() => exportWorkspace(dataDir, archive)).toThrow(/pending/i);
  expect(existsSync(archive)).toBe(false);
  expect(readFileSync(pending)).toEqual(contents);
  expect(store.listAssessments().some(a => a.id === quiz)).toBe(false);
  expect(store.getQuiz(quiz).status).toBe("open");
  expect(existsSync(pending)).toBe(false);
  expect(store.submitQuiz(quiz, [1, 1, 0, 1]).score).toBe(100);
});

it("rechecks the journal if a different process crashes during the read itself", () => {
  interrupt("read-during-crash", 0);
  expect(existsSync(join(store.dataDir, "assessments", quiz + ".md"))).toBe(false);
  expect(store.listActivity()).toEqual([]);
}, 15_000);

it("does not remove unlogged files or links when pruning a deleted project", () => {
  const link = join(store.dataDir, "projects/weather-app/linked-folder");
  symlinkSync(join(store.dataDir, "notes"), link, process.platform === "win32" ? "junction" : "dir");
  store.deleteEntity("projects", "weather-app");
  expect(existsSync(link)).toBe(true);
  store.undo(store.listActivity()[0]!.id);
  expect(existsSync(link)).toBe(true);
  expect(store.getProject("weather-app").tasks).toHaveLength(4);
});

it("restores the whole project, including extra text files, before the next write", () => {
  const extra = join(store.dataDir, "projects/weather-app/Meeting notes.md");
  writeFileSync(extra, "ทดสอบ");
  const original = store.getProject("weather-app");
  interrupt("exit-during-delete");
  expect(existsSync(extra)).toBe(false);
  store.createNote({ id: "after-crash", title: "After crash" });
  expect(readFileSync(extra, "utf8")).toBe("ทดสอบ");
  expect(store.getProject("weather-app")).toEqual(original);
  expect(store.getNote("why-typescript-monorepo").links).toContain("projects/weather-app");
  expect(store.listActivity()).toHaveLength(1);
});

it("does not roll back a committed change when the pending file is a copy of the log", () => {
  const dataDir = store.dataDir;
  const log = join(dataDir, ".activity/log.jsonl");
  const task = store.addTask("weather-app", { title: "Keep" });
  copyFileSync(log, log + ".pending");
  const reopened = new Store({ dataDir, agent: "retry" });
  expect(reopened.getProject("weather-app").tasks.at(-1)).toEqual(task);
  expect(reopened.listActivity()).toHaveLength(1);
});

it("leaves the journal and all records alone on divergence during recovery", () => {
  const dataDir = store.dataDir;
  interrupt("exit-after-assessment");
  const file = join(dataDir, "quizzes", quiz + ".yaml");
  writeFileSync(file, "edited outside Tesseract");
  expect(() => new Store({ dataDir, agent: "check" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  expect(readFileSync(file, "utf8")).toBe("edited outside Tesseract");
  expect(existsSync(join(dataDir, "assessments", quiz + ".md"))).toBe(true);
  expect(existsSync(join(dataDir, ".activity/log.jsonl.pending"))).toBe(true);
});

it("bounds the wait for a burst of writers, leaves other workspaces writable and permits retry", () => {
  const other = makeStore();
  const db = new DatabaseSync(join(store.dataDir, ".activity/writer.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    expect(other.addTask("weather-app", { title: "Independent" }).id).toBe("t-005");
    const started = performance.now();
    for (let i = 0; i < 4; i++) {
      expect(() => store.addTask("weather-app", { title: "Retry" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    }
    // The desktop server has 2.5 s to drain connections before its own shutdown deadline.
    expect(performance.now() - started).toBeLessThan(2500);
    expect(store.listActivity()).toEqual([]);
  } finally {
    db.close();
    rmSync(other.dataDir, { recursive: true, force: true });
  }
  expect(store.addTask("weather-app", { title: "Retry" }).id).toBe("t-005");
}, 10_000);

it("returns an unchanged workspace on a busy HTTP service lock and allows retry", () => {
  const service = new Store({ dataDir: store.dataDir, agent: "web-ui", failFastWhenBusy: true });
  const db = new DatabaseSync(join(store.dataDir, ".activity/writer.sqlite"));
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  try {
    db.exec("PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE");
    const request = { title: "Service retry" };
    expect(() => service.addTask("weather-app", request)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    expect(exec).toHaveBeenLastCalledWith("PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE");
    expect(service.listActivity()).toEqual([]);
    expect(service.getProject("weather-app").tasks.some(t => t.title === request.title)).toBe(false);
  } finally {
    exec.mockRestore();
    db.close();
  }
  const task = service.addTask("weather-app", { title: "Service retry" });
  expect(task.id).toBe("t-005");
  expect(service.listActivity()).toHaveLength(1);
});

it("rejects a deletion if its before-image cannot be represented losslessly in the log", () => {
  const file = join(store.dataDir, "projects/weather-app/extra.bin");
  const bytes = Buffer.from([0xff, 0x00]);
  writeFileSync(file, bytes);
  expect(() => store.deleteEntity("projects", "weather-app")).toThrow(/UTF-8/);
  expect(readFileSync(file)).toEqual(bytes);
  expect(store.getProject("weather-app").tasks).toHaveLength(4);
  expect(store.listActivity()).toEqual([]);
});

it("refuses to restore through a redirected record directory", () => {
  const dataDir = store.dataDir;
  const dir = join(dataDir, "assessments");
  const target = join(dataDir, "redirected");
  interrupt("exit-after-assessment");
  renameSync(dir, target);
  symlinkSync(target, dir, process.platform === "win32" ? "junction" : "dir");
  try {
    expect(() => new Store({ dataDir, agent: "recovery" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    expect(existsSync(join(target, quiz + ".md"))).toBe(true);
  } finally { unlinkSync(dir); }
});

it("does not expose malformed journal contents or accept ambiguous pending changes", () => {
  const dataDir = store.dataDir;
  const pending = join(dataDir, ".activity/log.jsonl.pending");
  const open = () => new Store({ dataDir, agent: "recovery" });
  interrupt("exit-after-assessment");
  const entry = JSON.parse(readFileSync(pending, "utf8"));
  for (const text of ["\n", "private-workspace-text\n", JSON.stringify({ ...entry, files: [...entry.files, entry.files[0]] }) + "\n"]) {
    writeFileSync(pending, text);
    expect(open).toThrow(expect.objectContaining({ code: "CONFLICT", message: expect.not.stringContaining("private-workspace-text") }));
    expect(readFileSync(pending, "utf8")).toBe(text);
    expect(existsSync(join(dataDir, "assessments", quiz + ".md"))).toBe(true);
  }
});
