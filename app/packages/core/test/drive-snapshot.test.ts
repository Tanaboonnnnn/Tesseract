/** Disposable synthetic records only; no network, no user workspace. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ClassroomStore, CLASSROOM_SQL_SCHEMA, Store, captureDriveSnapshot, stageDriveSnapshot, type DriveSnapshot } from "../src/index.ts";

const golden = fs.readFileSync(new URL("../../../../prototype/tauri-sidecar/test/migration/rc3-classroom.sql", import.meta.url), "utf8");
const demo = new URL("../../../fixtures/sample-data/", import.meta.url);
const dbRel = ".classroom/classroom.sqlite", receipt = ".fieldbook-resume.json";
const note = "notes/why-typescript-monorepo.md", assessment = "assessments/2026-11-20-ai-quiz-pods.md";
const raw = "inbox/สรุป.txt", image = "attachments/ภาพ คอร์ส.png";
let tmp: string, root: string;
const read = (rel: string, dir = root) => fs.readFileSync(path.join(dir, rel));
function put(rel: string, value: string | Buffer) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, value);
}
function sql(dir: string, query: string) {
  const db = new DatabaseSync(path.join(dir, dbRel));
  try { return db.exec(query); } finally { db.close(); }
}
function withClassroom() {
  fs.mkdirSync(path.join(root, ".classroom"));
  sql(root, golden);
  put(receipt, JSON.stringify({course: "net-demo", lesson: "routing"}));
}
function part(snapshot: DriveSnapshot, key: string) {
  return snapshot.parts.find(p => p.key === key)!;
}
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "tesseract-synthetic-drive-"));
  root = path.join(tmp, "original ข้อมูล");
  fs.cpSync(demo, root, {recursive: true});
});
afterEach(() => fs.rmSync(tmp, {recursive: true, force: true}));

describe("portable Drive workspace", () => {
  it("reopens exact draft, published, trashed, attempt, progress, file and note data; excludes deleted pages, credentials and irrelevant files", async () => {
    withClassroom();
    put(assessment, read(assessment).toString().replace("raw: null", "raw: " + raw));
    put(raw, "ภาษาไทย\n");
    put(image, Buffer.from("89504e470d0a1a0a0001020304050607", "hex"));
    put(note, read(note).toString() + "\n![figure](<../" + image + ">)\n");
    for (const key of ["inbox/private.txt", "attachments/orphan.txt", ".activity/log.jsonl", ".profile/token",
      "oauth.json", "schedule/google.yaml", "tunnel.json", "pairing.json"]) put(key, "SYNTHETIC_PRIVATE");
    put("schedule/events.yaml", "- id: plans\n  title: Local event\n  date: 2026-01-01\n  google_id: SYNTHETIC_PRIVATE\n  updated: 2026-01-01T00:00:00.000Z\n");
    sql(root, "PRAGMA secure_delete=OFF; CREATE TABLE scratch(s); INSERT INTO scratch VALUES ('SYNTHETIC_PRIVATE' || hex(zeroblob(4096))); DROP TABLE scratch;");
    expect(read(dbRel).includes("SYNTHETIC_PRIVATE")).toBe(true);
    const snapshot = await captureDriveSnapshot(root);
    expect(snapshot.summary).toEqual({courses: 3, attempts: 1, notes: 1, attachments: 2, records: 13});
    expect(snapshot.parts.every(p => !p.bytes.includes("SYNTHETIC_PRIVATE") && !p.bytes.includes("SQLite format 3") && !p.key.includes("sqlite"))).toBe(true);
    expect(part(snapshot, "schedule/events.yaml").bytes.toString()).toContain("Local event");
    const result = await stageDriveSnapshot(root, {...snapshot, summary:{...snapshot.summary, courses: 999}});
    expect(result.summary).toEqual(snapshot.summary);
    expect(path.dirname(result.path)).toEqual(tmp);
    expect(result.path).not.toEqual(root);
    expect(await captureDriveSnapshot(result.path)).toEqual(snapshot);
    expect(fs.readdirSync(path.join(result.path, ".activity"))).toEqual([]);
    expect(read("schedule/events.yaml").toString()).toContain("SYNTHETIC_PRIVATE");
    for (const key of [receipt, note, raw, image]) expect(read(key, result.path)).toEqual(read(key));
    for (const key of ["inbox/private.txt", "attachments/orphan.txt", "schedule/google.yaml", ".profile/token", "oauth.json", "tunnel.json", "pairing.json"])
      expect(fs.existsSync(path.join(result.path, key))).toBe(false);
    const source = new DatabaseSync(path.join(root, dbRel), {readOnly:true});
    const copy = new DatabaseSync(path.join(result.path, dbRel), {readOnly:true});
    try {
      for (const table of ["revisions","history","published","journal","attempts"]) {
        const query = "SELECT rowid,* FROM " + table + " ORDER BY rowid";
        expect(copy.prepare(query).all()).toEqual(source.prepare(query).all());
      }
    } finally { copy.close(); source.close(); }
    const other = await stageDriveSnapshot(root, snapshot);
    expect(other.path).not.toBe(result.path);
    expect(read(note, result.path)).toEqual(read(note));
  });
  it("new workspace and notes-only workspace work without Classroom or an installed taxonomy", async () => {
    const empty = path.join(tmp, "empty");
    fs.mkdirSync(empty);
    const blank = await captureDriveSnapshot(empty);
    expect(blank.parts.length).toBeGreaterThan(0);
    expect(blank.summary).toEqual({courses: 0, notes: 0, attempts: 0, attachments: 0, records: 0});
    expect(await captureDriveSnapshot((await stageDriveSnapshot(empty, blank)).path)).toEqual(blank);
    fs.mkdirSync(path.join(empty, "notes"));
    fs.writeFileSync(path.join(empty, note), read(note).toString().replace("[projects/weather-app]", "[]"));
    const one = await captureDriveSnapshot(empty);
    expect(one.summary.notes).toBe(1);
    expect(await captureDriveSnapshot((await stageDriveSnapshot(empty, one)).path)).toEqual(one);
  });
  const quizId = "2026-11-23-kubernetes-deployments";
  const quizPath = "quizzes/" + quizId + ".yaml";
  const quizAssessment = "assessments/" + quizId + ".md";

  it("round-trips a locally graded quiz without interpreting its managed raw pointer as an attachment", async () => {
    const store = new Store({dataDir:root,agent:"test"});
    const result = store.submitQuiz(quizId, [1, 1, 0, 0]);
    expect(result.assessment.raw).toBe(quizPath);
    const snapshot = await captureDriveSnapshot(root);
    expect(snapshot.summary.attachments).toBe(0);
    const copy = await stageDriveSnapshot(root,snapshot);
    expect(read(quizPath,copy.path)).toEqual(read(quizPath));
    expect(read(quizAssessment,copy.path)).toEqual(read(quizAssessment));
    expect(new Store({dataDir:copy.path,agent:"test"}).getAssessment(quizId).score).toBe(result.score);
  });

  it("preserves assessment evidence when the user deletes the quiz itself", async () => {
    const store = new Store({dataDir:root,agent:"test"});
    const result = store.submitQuiz(quizId, [1, 1, 0, 0]);
    store.deleteQuiz(quizId);
    const snapshot = await captureDriveSnapshot(root);
    expect(part(snapshot,quizPath)).toBeUndefined();
    const copy = await stageDriveSnapshot(root,snapshot);
    expect(read(quizAssessment,copy.path)).toEqual(read(quizAssessment));
    expect(new Store({dataDir:copy.path,agent:"test"}).getAssessment(quizId)).toEqual(result.assessment);
  });

  it("preserves finished quizzes and their assessment after deleting a legacy course", async () => {
    const store = new Store({dataDir:root,agent:"test"});
    store.submitQuiz(quizId, [1, 1, 0, 0]);
    store.deleteEntity("learning","kubernetes");
    const snapshot = await captureDriveSnapshot(root);
    const copy = await stageDriveSnapshot(root,snapshot);
    expect(read(quizPath,copy.path)).toEqual(read(quizPath));
    expect(read(quizAssessment,copy.path)).toEqual(read(quizAssessment));
    expect(read(assessment,copy.path)).toEqual(read(assessment));
    expect(fs.existsSync(path.join(copy.path,"learning/kubernetes"))).toBe(false);
  });

  it("preserves historical skill evidence without requiring the deleted note to exist", async () => {
    const store = new Store({dataDir:root,agent:"test"});
    store.adjustSkill({skill:"kubernetes-ops",delta:1,evidence:["notes/why-typescript-monorepo"],reason:"Synthetic supported note"});
    store.deleteNote("why-typescript-monorepo");
    const snapshot = await captureDriveSnapshot(root);
    const copy = await stageDriveSnapshot(root,snapshot);
    expect(read("skills/adjustments.yaml",copy.path)).toEqual(read("skills/adjustments.yaml"));
    expect(fs.existsSync(path.join(copy.path,note))).toBe(false);
  });

  it.each([false,true])("keeps a project task linked to a Classroom lesson (trashed=%s)", async (trashed) => {
    withClassroom();
    const store = new Store({dataDir:root,agent:"test"});
    const topic_refs = ["learning/net-demo#routing"];
    store.addTask("weather-app",{title:"Study routing",topic_refs});
    if(trashed) new ClassroomStore(root).setCourseTrashed("net-demo",true);
    const snapshot = await captureDriveSnapshot(root);
    const copy = await stageDriveSnapshot(root,snapshot);
    const copied = new Store({dataDir:copy.path,agent:"test"});
    expect(copied.getProject("weather-app").tasks.some(t=>t.topic_refs.includes(topic_refs[0]!))).toBe(true);
  });

  it("does not treat a different quiz path or unrelated raw path as the canonical quiz reference", async () => {
    const store = new Store({dataDir:root,agent:"test"});
    store.submitQuiz(quizId, [1, 1, 0, 0]);
    const valid = read(quizAssessment).toString();
    for(const unsafe of ["quizzes/some-other-quiz.yaml","quizzes/../private.txt","C:/Users/synthetic/credentials.json"]) {
      put(quizAssessment,valid.replace(quizPath,unsafe));
      await expect(captureDriveSnapshot(root)).rejects.toThrow(/^UNSUPPORTED_ASSET$/);
    }
  });

  it("treats only a validated empty Classroom database as absent", async () => {
    const blank = await captureDriveSnapshot(root);
    fs.mkdirSync(path.join(root, ".classroom"));
    put(dbRel, "");
    await expect(captureDriveSnapshot(root)).rejects.toThrow("INVALID_CLASSROOM");
    sql(root, CLASSROOM_SQL_SCHEMA);
    expect(await captureDriveSnapshot(root)).toEqual(blank);
    sql(root, "CREATE TABLE unrelated (value TEXT)");
    await expect(captureDriveSnapshot(root)).rejects.toThrow("UNSUPPORTED_CLASSROOM_SCHEMA");
  });
  it("omits an obsolete resume cursor without modifying it; incoming snapshots must still resolve their cursors", async () => {
    withClassroom();
    const cursor = part(await captureDriveSnapshot(root), receipt);
    sql(root, "INSERT INTO journal VALUES ('2026-12-16T12:30:00.000Z','course-trash','38ebfdff-e74a-40d5-a7e4-828467c6e51d')");
    const snapshot = await captureDriveSnapshot(root);
    expect(part(snapshot, receipt)).toBeUndefined();
    expect(read(receipt)).toEqual(cursor.bytes);
    expect(await captureDriveSnapshot((await stageDriveSnapshot(root, snapshot)).path)).toEqual(snapshot);
    await expect(stageDriveSnapshot(root, {...snapshot,parts:[...snapshot.parts,cursor]})).rejects.toThrow("OUTPUT_MISMATCH");
    sql(root, "UPDATE attempts SET score=2");
    await expect(captureDriveSnapshot(root)).rejects.toThrow("INVALID_CLASSROOM");
  });
  it("ignores filesystem metadata and private state; one changed note changes one part", async () => {
    withClassroom();
    const initial = await captureDriveSnapshot(root);
    put(".activity/log.jsonl", "local change");
    fs.utimesSync(path.join(root, note), 1, 1);
    sql(root, "VACUUM");
    expect(await captureDriveSnapshot(root)).toEqual(initial);
    put(note, read(note).toString() + "\nupdated");
    const next = await captureDriveSnapshot(root);
    expect(next.parts.filter(p=>!part(initial,p.key).bytes.equals(p.bytes)).map(p=>p.key)).toEqual([note]);
  });
  it("checks incoming file limits, marker and aliases before constructing a recovery", async () => {
    const snapshot = await captureDriveSnapshot(root);
    const bad = (key: string, bytes: Buffer) => ({key, bytes});
    const extra = bad("attachments/item.txt", Buffer.from("x"));
    for (const parts of [
      snapshot.parts.filter(p => p.key !== ".tesseract-drive-v1"),
      Array(20_001).fill(extra),
      [...snapshot.parts, bad("notes/oversize.md", Buffer.alloc(2 * 1024 * 1024 + 1))],
      [...snapshot.parts, extra, bad("attachments/ITEM.txt", Buffer.from("x"))],
      [...snapshot.parts, bad("notes/malformed.md", Buffer.from([255,255]))],
    ]) {
      await expect(stageDriveSnapshot(root, {...snapshot,parts})).rejects.toThrow();
      expect(fs.readdirSync(tmp)).toEqual([path.basename(root)]);
    }
  });
  it("rejects covert duplicate resume properties and invalid row order without leaking contents", async () => {
    withClassroom();
    const snapshot = await captureDriveSnapshot(root);
    const pointer = part(snapshot, receipt);
    pointer.bytes = Buffer.from('{"course":"SYNTHETIC_PRIVATE","course":"net-demo","lesson":"routing"}');
    await expect(stageDriveSnapshot(root,snapshot)).rejects.toThrow("OUTPUT_MISMATCH");
    pointer.bytes = read(receipt);
    const journal = part(snapshot, ".classroom/journal.jsonl");
    const [head, ...rows] = journal.bytes.toString().trimEnd().split("\n");
    journal.bytes = Buffer.from([head,...rows.reverse()].join("\n") + "\n");
    await expect(stageDriveSnapshot(root,snapshot)).rejects.toThrow("INVALID_DRIVE_SNAPSHOT");
    put(receipt, '{"secret":"SYNTHETIC_PRIVATE"}');
    await expect(captureDriveSnapshot(root)).rejects.toThrow(/^INVALID_RESUME$/);
    expect(fs.readdirSync(tmp)).toEqual([path.basename(root)]);
  });
  it.each(["../outside", "/data", "notes/../bad.md", "attachments/../secret", "attachments/AUX.txt",
    "C:\\file", "a\0b", "attachments/bad:stream.txt", "attachments/no-link.txt", ".activity/log.jsonl",
    "schedule/google.yaml", ".classroom/classroom.sqlite", ".profile/token", note])("rejects forbidden, unreferenced or duplicate key %s with no leftovers", async key => {
    const snapshot = await captureDriveSnapshot(root);
    snapshot.parts.push({key, bytes: Buffer.from("SYNTHETIC_PRIVATE")});
    await expect(stageDriveSnapshot(root, snapshot)).rejects.toThrow();
    expect(fs.readdirSync(tmp)).toEqual([path.basename(root)]);
  });
  const attempts = ".classroom/attempts.jsonl";
  function replacePart(snapshot: DriveSnapshot, key: string, value: string): DriveSnapshot {
    return {...snapshot, parts: snapshot.parts.filter(p=>p.key!==key).concat({key,bytes:Buffer.from(value)})};
  }
  const invalidSnapshots: [string, (snapshot: DriveSnapshot) => DriveSnapshot][] = [
    ["missing project reference", snapshot => replacePart(snapshot, note,
      read(note).toString().replace("projects/weather-app", "projects/missing"))],
    ["extra field in the note schema", snapshot => replacePart(snapshot, note,
      read(note).toString().replace("tags:", "credential: forbidden\ntags:"))],
    ["legacy HTML visual", snapshot => replacePart(snapshot, "learning/kubernetes/visuals/old-html.yaml", JSON.stringify({
      id:"old-html", type:"html", data:{html:"<p>synthetic only</p>"}, title:"Synthetic", topic:null, steps:[],
      step_mode:"highlight", author:"fixture", created:"2026-01-01", updated:"2026-01-01",
    }))],
    ["missing linked attachment", snapshot => replacePart(snapshot, note,
      read(note).toString() + "\n![asset](<../attachments/absent.png>)")],
    ["unresolved Classroom resume cursor", snapshot => replacePart(snapshot, receipt,
      JSON.stringify({course:"net-demo", lesson:"missing"}))],
    ["raw Google Calendar ID", snapshot => replacePart(snapshot, "schedule/events.yaml",
      "- id: plans\n  title: Local event\n  date: 2026-01-01\n  google_id: impossible\n  updated: 2026-01-01T00:00:00.000Z\n")],
    ["tampered Classroom attempt flag", snapshot => {
      const lines = part(snapshot, attempts).bytes.toString().trimEnd().split("\n");
      const row = JSON.parse(lines.pop()!);
      row[7] = row[7] === 1 ? 0 : 1;
      return replacePart(snapshot, attempts, [...lines,JSON.stringify(row)].join("\n") + "\n");
    }],
    ["malformed Classroom attempt JSON", snapshot => replacePart(snapshot, attempts, "not json\n")],
    ["invalid Classroom revision row", snapshot => replacePart(snapshot, ".classroom/revisions.jsonl", "[\"DROP TABLE revisions\"]\n")],
    ["missing Classroom attempts part", snapshot => ({...snapshot, parts: snapshot.parts.filter(p=>p.key!==attempts)})],
  ];
  it.each(invalidSnapshots)("fails closed without a recovery directory: %s", async (_label, mutate) => {
    withClassroom();
    const valid = await captureDriveSnapshot(root);
    await expect(stageDriveSnapshot(root, mutate(valid))).rejects.toThrow();
    expect(fs.readdirSync(tmp)).toEqual([path.basename(root)]);
  });
  it.each([".activity/log.jsonl.pending", dbRel + "-journal", dbRel + "-wal"])("rejects in-progress writes: %s", async key => {
    withClassroom(); put(key,"pending");
    await expect(captureDriveSnapshot(root)).rejects.toThrow("SOURCE_BUSY");
    expect(read(key).toString()).toBe("pending");
  });
  it("rejects links rather than copying unowned contents", async () => {
    const file = path.join(root,note);
    fs.linkSync(file, path.join(tmp, "secret"));
    await expect(captureDriveSnapshot(root)).rejects.toThrow("UNSAFE_PATH");
  });
});
