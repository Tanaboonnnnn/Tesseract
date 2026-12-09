import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ClassroomBundleSchema, ClassroomStore } from "../src/classroom.ts";
import { isoFormat } from "../src/iso.ts";

const bundle = (title = "Synthetic fixture") => ({
  schema_version: 1, course_id: "synthetic-only", title, language: "th",
  sources: [{ id: "source-one", title: "Test reference", url: "https://example.com/reference", accessed_on: "2026-11-25", rights: "reference-only", summary: "Schema exercise; no materials are imported." }],
  lessons: [{ id: "lesson-one", title, objective: "Exercise test boundaries.", source_ids: ["source-one"], blocks: [{ type: "text", markdown: "Synthetic content for tests." }],
    questions: [{ id: "question-one", type: "explain", prompt: "Explain the result.", rubric: ["Names the cause"], model_answer: "Synthetic model answer." }] }],
});

let dir: string;
let store: ClassroomStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tesseract-classroom-"));
  store = new ClassroomStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("keeps old bundles readable while validating structured v2 lessons and their opening order", () => {
  const old=bundle();
  expect(ClassroomBundleSchema.safeParse(old).success).toBe(true);
  const lesson={...old.lessons[0]!, guidance:{question:"Predict the result.", takeaways:["Explain the cause."]}};
  expect(ClassroomBundleSchema.safeParse({...old,schema_version:2,lessons:[lesson]}).success).toBe(true);
  expect(ClassroomBundleSchema.safeParse({...old,lessons:[lesson]}).success).toBe(false);
  expect(ClassroomBundleSchema.safeParse({...old,schema_version:2,lessons:[{...lesson,guidance:{question:"Predict the result.",takeaways:[]}}]}).success).toBe(false);
  const figure={type:"visual",visual:{id:"starter-figure",...isoFormat("network").example!},fallback:"A first."};
  expect(ClassroomBundleSchema.safeParse({...old,schema_version:2,lessons:[{...lesson,blocks:[...lesson.blocks,figure]}]}).success).toBe(true);
  const starter={...lesson,blocks:[figure,...lesson.blocks]};
  const order=ClassroomBundleSchema.safeParse({...old,schema_version:2,lessons:[starter]});
  expect(order.success).toBe(false);
  if(!order.success) expect(order.error.issues).toEqual(expect.arrayContaining([expect.objectContaining({path:["lessons",0,"blocks",0]})]));
});

it("starts empty and reads do not create a persistent database", () => {
  expect(store.listPublished()).toEqual([]);
  expect(store.listDrafts()).toEqual([]);
  expect(existsSync(join(dir, ".classroom"))).toBe(false);
});

it("returns an existing receipt for exact retries, without inserting a second draft", () => {
  const first = store.submit({ request_id: "trial-01", bundle: bundle() });
  expect(first).toMatchObject({ ok: true, status: "staged" });
  expect(store.submit({ request_id: "trial-01", bundle: bundle() })).toEqual(first);
  expect(store.submit({ request_id: "trial-01", bundle: bundle("changed") })).toMatchObject({ ok: false, issues: [{ code: "REQUEST_CONFLICT" }] });
  expect(store.listDrafts()).toHaveLength(1);
  expect(store.listPublished()).toEqual([]);
});

it("rejects unsafe content and broken references without writing anything", () => {
  const unsafe = structuredClone(bundle());
  unsafe.lessons[0]!.blocks[0]!.markdown = "<script>alert(1)</script>";
  unsafe.lessons[0]!.source_ids = ["missing"];
  expect(store.submit({ request_id: "trial-bad", bundle: unsafe })).toMatchObject({ ok: false });
  expect(store.listDrafts()).toEqual([]);
  expect(existsSync(join(dir, ".classroom"))).toBe(false);
});

it("publishes and rolls back a revision, preserving attempts on the original", () => {
  const first = store.submit({ request_id: "trial-01", bundle: bundle() });
  if (!first.ok) throw new Error("first fixture failed");
  store.publish(first.revision_id);
  store.recordAttempt({ attempt_id: "attempt-01", revision_id: first.revision_id, lesson_id: "lesson-one", question_id: "question-one", answer: "My evidence" });
  const second = store.submit({ request_id: "trial-02", base_revision: first.revision_id, bundle: bundle("Updated synthetic fixture") });
  if (!second.ok) throw new Error("second fixture failed");
  expect(store.submit({ request_id: "trial-03", base_revision: first.revision_id, bundle: bundle("Stale write") })).toMatchObject({ ok: false, issues: [{ code: "STALE_REVISION" }] });
  store.publish(second.revision_id);
  expect(store.listPublished()[0]).toMatchObject({ revision_id: second.revision_id });
  expect(store.listAttempts(second.revision_id)).toEqual([]);
  expect(store.listAttempts(first.revision_id)[0]).toMatchObject({ answer: "My evidence", score: null });
  store.restore(first.revision_id);
  expect(store.getPublished("synthetic-only")?.bundle).toMatchObject(bundle());
});

it("accepts explicit inline layout without changing courses that omit it", () => {
  const original=bundle();
  const edited={...original,course_id:"inline-example",lessons:original.lessons.map(l=>({...l,layout:"inline"}))};
  const added=store.submit({request_id:"inline-layout",bundle:edited});
  if(!added.ok) throw new Error(JSON.stringify(added));
  store.publish(added.revision_id);
  expect(store.getPublished("inline-example")?.bundle.lessons[0]?.layout).toBe("inline");
  expect(store.submit({request_id:"classic-layout",bundle:original})).toMatchObject({ok:true});
});

it("keeps v1 unchanged across an ISO v2 publish/restore and rejects unsupported stored revisions without switching",async()=>{
  const {isoFormat}=await import("../src/iso.ts");
  const a=store.submit({request_id:"iso-v1-original",bundle:bundle()});
  if(!a.ok)throw new Error(JSON.stringify(a.issues));
  store.publish(a.revision_id);
  const original=store.getRevision(a.revision_id);
  store.recordAttempt({attempt_id:"iso-v1-attempt",revision_id:a.revision_id,lesson_id:"lesson-one",question_id:"question-one",answer:"Original answer"});
  const raw=bundle("New ISO lesson");
  const v2={...raw,schema_version:2,lessons:raw.lessons.map(l=>({...l,blocks:[...l.blocks,{
    type:"visual",visual:{...isoFormat("network").example,id:"route"},fallback:"The request goes to the server.",
  }]}))};
  const b=store.submit({request_id:"iso-v2-revision",base_revision:a.revision_id,bundle:v2});
  if(!b.ok)throw new Error(JSON.stringify(b.issues));
  store.publish(b.revision_id);
  expect(store.getPublished(v2.course_id)?.bundle.schema_version).toBe(2);
  expect(store.getRevision(a.revision_id)).toEqual(original);
  store.restore(a.revision_id);
  expect(store.getPublished(v2.course_id)).toEqual(original);
  expect(store.listAttempts(a.revision_id)).toHaveLength(1);
  expect(store.listAttempts(b.revision_id)).toHaveLength(0);

  const db=new DatabaseSync(join(dir,".classroom","classroom.sqlite"));
  try {db.prepare("UPDATE revisions SET body = ? WHERE revision_id = ?").run(JSON.stringify({...v2,schema_version:99}),b.revision_id);}
  finally {db.close();}
  expect(()=>store.getRevision(b.revision_id)).toThrow(/unsupported/i);
  expect(()=>store.restore(b.revision_id)).toThrow(/unsupported/i);
  expect(store.getPublished(v2.course_id)).toEqual(original);
});

// Keep all 102 independent, durable attempt writes before checking the history cap.
// This case took 28.4s on a hosted Windows runner; leave the other test deadlines unchanged.
it("resumes only identical questions across published revisions, independently of the recent history limit", () => {
  const original = bundle();
  const initial = { ...original, lessons: original.lessons.map(lesson => ({
    ...lesson, questions: [...lesson.questions, {
      id: "choice-one", type: "single", prompt: "Which route?", choices: ["First route", "Second route"],
      correct: [0], explanation: "The first route is correct.",
    }],
  })) };
  const a = store.submit({ request_id: "resume-v1", bundle: initial });
  if (!a.ok) throw new Error(JSON.stringify(a.issues));
  store.publish(a.revision_id);
  const record = (revision_id: string, attempt_id: string, question_id: string, answer: string | number[]) =>
    store.recordAttempt({ attempt_id, revision_id, lesson_id: "lesson-one", question_id, answer });
  record(a.revision_id, "resume-first", "question-one", "Saved explanation");
  for (let i = 0; i < 101; i++) record(a.revision_id, "resume-choice-" + i, "choice-one", [0]);
  expect(store.listAttempts(a.revision_id).some(x => x.attempt_id === "resume-first")).toBe(false);
  expect(store.listProgress(a.revision_id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ attempt_id: "resume-first", answer: "Saved explanation", score: null }),
    expect.objectContaining({ attempt_id: "resume-choice-100", answer: "[0]", score: 1 }),
  ]));
  const revised = structuredClone(initial);
  Object.assign(revised.lessons[0]!.questions[1]!, { choices: ["Second route", "First route"], correct: [1] });
  const b = store.submit({ request_id: "resume-v2", base_revision: a.revision_id, bundle: revised });
  if (!b.ok) throw new Error(JSON.stringify(b.issues));
  const prose = structuredClone(revised);
  prose.lessons[0]!.blocks[0]!.markdown = "A prose-only update.";
  const c = store.submit({ request_id: "resume-v3", base_revision: b.revision_id, bundle: prose });
  if (!c.ok) throw new Error(JSON.stringify(c.issues));
  expect(() => store.publish(b.revision_id)).toThrow(/latest draft/i);
  expect(store.getPublished(initial.course_id)?.revision_id).toBe(a.revision_id);
  store.publish(c.revision_id);
  expect(store.listPublished()).toHaveLength(1);
  expect(store.listProgress(c.revision_id)).toMatchObject([{ attempt_id: "resume-first", revision_id: a.revision_id }]);
  record(c.revision_id, "resume-new", "choice-one", [1]);
  const d = store.submit({ request_id: "resume-v4", base_revision: c.revision_id, bundle: revised });
  if (!d.ok) throw new Error(JSON.stringify(d.issues));
  store.publish(d.revision_id);
  expect(new ClassroomStore(dir).listProgress(d.revision_id)).toMatchObject([
    { attempt_id: "resume-first", revision_id: a.revision_id, answer: "Saved explanation" },
    { attempt_id: "resume-new", revision_id: c.revision_id, answer: "[1]", score: 1 },
  ]);
  expect(store.listAttempts(d.revision_id)).toEqual([]);
  store.restore(a.revision_id);
  expect(store.listProgress(a.revision_id).some(x => x.attempt_id === "resume-new")).toBe(false);
  const other = store.submit({ request_id: "resume-other", bundle: { ...initial, course_id: "independent-course" } });
  if (!other.ok) throw new Error(JSON.stringify(other.issues));
  store.publish(other.revision_id);
  expect(store.listProgress(other.revision_id)).toEqual([]);
}, process.platform === "win32" ? 60_000 : 20_000);

it("trashes only unpublished drafts and keeps staging, review and exact retries consistent", () => {
  const original = store.submit({request_id:"trash-first",bundle:bundle()});
  if (!original.ok) throw Error("fixture");
  store.publish(original.revision_id);
  const request = {request_id:"trash-draft",base_revision:original.revision_id,bundle:bundle("Wrong draft")};
  const bad = store.submit(request);
  if (!bad.ok) throw Error("fixture");
  expect(() => store.setDraftTrashed(original.revision_id,true)).toThrow(/published/i);
  store.setDraftTrashed(bad.revision_id,true);
  expect(store.listDrafts().map(x=>x.revision_id)).toEqual([original.revision_id]);
  expect(store.getRevision(bad.revision_id)).toBeNull();
  expect(store.revisionAnchor("synthetic-only")).toMatchObject({base_revision:original.revision_id,pending_draft:false});
  expect(store.submit(request)).toEqual(bad);
  expect(() => store.publish(bad.revision_id)).toThrow(/trash/i);
  expect(store.submit({request_id:"trash-stale",base_revision:bad.revision_id,bundle:bundle()})).toMatchObject({ok:false,issues:[{code:"STALE_REVISION"}]});
  expect(new ClassroomStore(dir).listTrash()).toMatchObject([{kind:"draft",id:bad.revision_id,title:"Wrong draft"}]);
  store.setDraftTrashed(bad.revision_id,false);
  expect(store.getRevision(bad.revision_id)?.title).toBe("Wrong draft");
  expect(store.getPublished("synthetic-only")?.revision_id).toBe(original.revision_id);
  expect(store.listTrash()).toEqual([]);
});

it("trashes a whole course without writing over attempts, drafts or receipt history", () => {
  const original = store.submit({request_id:"course-trash-first",bundle:bundle()});
  if (!original.ok) throw Error("fixture");
  store.publish(original.revision_id);
  store.recordAttempt({attempt_id:"saved-trash-answer",revision_id:original.revision_id,lesson_id:"lesson-one",question_id:"question-one",answer:"Keep this answer"});
  const pending = store.submit({request_id:"course-trash-draft",base_revision:original.revision_id,bundle:bundle("Pending")});
  const other = store.submit({request_id:"course-trash-other",bundle:{...bundle(),course_id:"different"}});
  if (!pending.ok || !other.ok) throw Error("fixture");
  store.publish(other.revision_id);
  store.setCourseTrashed("synthetic-only",true);
  const reopened = new ClassroomStore(dir);
  expect(reopened.hasCourse("synthetic-only")).toBe(true);
  expect(reopened.listPublished().map(x=>x.course_id)).toEqual(["different"]);
  expect(reopened.getPublished("synthetic-only")).toBeNull();
  expect(reopened.getRevision(pending.revision_id)).toBeNull();
  expect(reopened.listProgress(original.revision_id)).toEqual([]);
  expect(reopened.revisionAnchor("synthetic-only")).toBeNull();
  expect(reopened.listTrash()).toMatchObject([{kind:"course",id:"synthetic-only",title:"Synthetic fixture"}]);
  expect(reopened.getReceipt("course-trash-draft")).toEqual(pending);
  expect(reopened.submit({request_id:"course-trash-new",base_revision:pending.revision_id,bundle:bundle()})).toMatchObject({ok:false,issues:[{code:"COURSE_TRASHED"}]});
  expect(() => reopened.publish(pending.revision_id)).toThrow(/trash/i);
  reopened.setCourseTrashed("synthetic-only",false);
  expect(reopened.getPublished("synthetic-only")?.revision_id).toBe(original.revision_id);
  expect(reopened.getRevision(pending.revision_id)?.title).toBe("Pending");
  expect(reopened.listProgress(original.revision_id)).toMatchObject([{answer:"Keep this answer",attempt_id:"saved-trash-answer"}]);
  expect(reopened.listTrash()).toEqual([]);
});
