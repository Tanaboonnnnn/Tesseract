/** Isolated classroom draft/revision store. Existing workspace files and legacy tools never write here. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { BrainError } from "./errors.ts";
import { VisualSchema } from "./visuals.ts";
import { validateIso } from "./iso.ts";
import { hasExplainerMotion } from "./scene-model.ts";
import { assertDraftSubmission, type DraftSubmission } from "./study-draft-io.ts";
import { WorkspaceWriter } from "./workspace-write.ts";

const id = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const text = (max = 500) => z.string().trim().min(1).max(max);
const noEmbeddedContent = (s: string) => !/<\/?[a-z][^>]*>/i.test(s) && !/!\s*\[|\]\(\s*(javascript|data|file):/i.test(s);
const markdown = text(12_000).refine(noEmbeddedContent, "Use Markdown without HTML or embedded image links");
const source = z.strictObject({
  id, title: text(), url: z.url({ protocol: /^https$/ }), accessed_on: z.iso.date(),
  rights: z.enum(["reference-only", "owned", "licensed", "unverified"]), summary: text(1200),
});
const visual = z.unknown().transform((input, ctx) => {
  const repair={rule:"classroom-visual-format",fix:"Get a complete typed example from classroom_format.lab_authoring.step_visual_example, or request include_scene_schema for scenes. For other visual types, see visual_formats if your profile exposes it. Do not use HTML or image URL embeds."};
  try {
    const required = (input ?? {}) as Record<string, unknown>;
    if(required.type==="iso"){
      const {author:_a,created:_c,updated:_u,...isoInput}=required;
      const result=validateIso(isoInput);
      if(!result.ok){
        for(const i of result.issues)ctx.addIssue({code:"custom",path:i.path?i.path.split("."):[],message:i.message,params:{rule:i.rule,fix:i.fix}});
        return z.NEVER;
      }
    }
    const parsed = VisualSchema.safeParse({ ...required, author: "classroom", created: "2026-01-01", updated: "2026-01-01" });
    if(!parsed.success && required.type==="scene"){
      const reasons=parsed.error.issues.filter(i=>i.path.includes("studio")).slice(0,6);
      if(reasons.length){for(const i of reasons)ctx.addIssue({code:"custom",path:i.path,message:i.message,params:{rule:"classroom-studio-model",fix:"Use classroom_format(include_scene_schema:true); fix the indicated model part/ID. No invalid model is staged."}});return z.NEVER;}
    }
    if (!parsed.success || parsed.data.type === "html" ||
      (parsed.data.type === "lesson" && parsed.data.data.blocks.some((b) => b.kind === "html" || b.kind === "visual" || (b.kind === "text" && !noEmbeddedContent(b.md))))) {
      ctx.addIssue({ code: "custom", message: "Use a valid typed visual without HTML, embedded images, or cross-workspace components", params:repair });
      return z.NEVER;
    }
    return parsed.data;
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid visual data", params:repair });
    return z.NEVER;
  }
});
const block = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), markdown }),
  z.strictObject({ type: z.literal("visual"), visual, fallback: text(2000) }),
]);
const question = z.discriminatedUnion("type", [
  z.strictObject({ id, type: z.literal("explain"), prompt: text(1200), rubric: z.array(text()).min(1).max(8), model_answer: text(3000) }),
  z.strictObject({ id, type: z.literal("single"), prompt: text(1200), choices: z.array(text()).min(2).max(8), correct: z.array(z.number().int().nonnegative()).length(1), explanation: text(3000) }),
  z.strictObject({ id, type: z.literal("multi"), prompt: text(1200), choices: z.array(text()).min(3).max(8), correct: z.array(z.number().int().nonnegative()).min(2).max(8), explanation: text(3000) }),
]);
const lab = z.strictObject({
  title: text(120).optional(),
  visuals: z.array(z.strictObject({after_step:z.number().int().min(1).max(16), visual, fallback:text(2000)})).max(8).optional(),
  platform: z.enum(["windows", "linux", "both"]), environment: z.enum(["offline", "online"]), prerequisites: z.array(text()).max(10),
  steps: z.array(text(1500)).min(1).max(16), expected: text(1500), cleanup: text(1500).optional(),
});
const guidance = z.strictObject({
  question: text(500).refine(noEmbeddedContent,"Use plain text without embeds"),
  takeaways: z.array(text(240).refine(noEmbeddedContent,"Use plain text without embeds")).min(1).max(4),
});
export const ClassroomBundleSchema = z.strictObject({
  schema_version: z.literal([1,2]), course_id: id, title: text(120), language: z.enum(["th", "en"]),
  sources: z.array(source).min(1).max(48),
  lessons: z.array(z.strictObject({
    id, title: text(120), objective: text(1000), layout: z.literal("inline").optional(), source_ids: z.array(id).min(1).max(16),
    blocks: z.array(block).min(1).max(24), questions: z.array(question).max(30).default([]), labs: z.array(lab).max(8).default([]),
    guidance: guidance.optional(),
  })).min(1).max(24),
}).superRefine((bundle, ctx) => {
  const issue = (path: (string | number)[], message: string, params?: {rule:string; fix:string}) => ctx.addIssue({ code: "custom", path, message, params });
  const sourceIds = new Set(bundle.sources.map((s) => s.id));
  if (sourceIds.size !== bundle.sources.length) issue(["sources"], "Source IDs must be unique");
  if (new Set(bundle.lessons.map((l) => l.id)).size !== bundle.lessons.length) issue(["lessons"], "Lesson IDs must be unique");
  bundle.lessons.forEach((l, i) => {
    if(l.guidance&&bundle.schema_version===1)
      issue(["lessons",i,"guidance"],"Guided lessons use schema_version 2; omit guidance for v1 compatibility.");
    if(l.guidance&&l.blocks[0]?.type!=="text")
      issue(["lessons",i,"blocks",0],
        "Lesson " + l.id + " must begin with an explanatory text block.",
        {rule:"lesson-text-first",fix:"Move or add a {type: text, markdown: ...} block before the first visual. Place visuals after the explanation they support."});
    if(bundle.schema_version===1)l.blocks.forEach((b,j)=>{
      if(b.type==="visual"&&b.visual.type==="iso")
        ctx.addIssue({code:"custom",path:["lessons",i,"blocks",j,"visual","type"],message:"ISO is not part of Classroom bundle v1.",params:{rule:"classroom-version",fix:"Use schema_version 2 on a compatible host, or use a v1 visual type."}});
    });
    const visualIds=new Set(l.blocks.flatMap(b=>b.type==="visual"?[b.visual.id]:[]));
    l.labs.forEach((lab,li)=>{
      const path=["lessons",i,"labs",li];
      if(bundle.schema_version===1 && (lab.title!==undefined||lab.visuals!==undefined)) issue(path,
        "Explicit lab titles and step visuals use Classroom v2.",{rule:"lab-version",fix:"Use schema_version 2 for titled labs or labs with visuals."});
      const placed=new Set<number>();
      lab.visuals?.forEach(({after_step,visual},vi)=>{
        if(visualIds.has(visual.id)) issue([...path,"visuals",vi,"visual","id"],"This visual ID is already used in the lesson.",
          {rule:"lab-visual-id",fix:"Choose a distinct visual.id across Learn blocks and Lab steps of this lesson."});
        visualIds.add(visual.id);
        const at=[...path,"visuals",vi,"after_step"];
        if(after_step>lab.steps.length) issue(at,"This lab does not have step "+after_step+".",
          {rule:"lab-visual-step",fix:"Use the number of an existing step (1 to "+lab.steps.length+")."});
        else if(placed.has(after_step)) issue(at,"This lab step already has a visual.",
          {rule:"lab-visual-per-step",fix:"Use at most one visual per step; combine related details or move the visual to the relevant step."});
        placed.add(after_step);
      });
    });
    if (l.source_ids.some((s) => !sourceIds.has(s))) issue(["lessons", i, "source_ids"], "Unknown source ID");
    if (new Set(l.questions.map((q) => q.id)).size !== l.questions.length) issue(["lessons", i, "questions"], "Question IDs must be unique within a lesson");
    l.questions.forEach((q, qi) => {
      if (q.type !== "explain" && (new Set(q.correct).size !== q.correct.length || q.correct.some((v) => v >= q.choices.length))) {
        issue(["lessons", i, "questions", qi, "correct"], "Use distinct zero-based choice indexes");
      }
    });
  });
});
export type ClassroomBundle = z.output<typeof ClassroomBundleSchema>;
export const ClassroomSubmitSchema = z.strictObject({
  request_id: z.string().min(6).max(96).regex(/^[a-zA-Z0-9_-]+$/),
  base_revision: z.uuid().optional(),
  bundle: z.unknown(),
});
export type ClassroomIssue = { code:string; path:string; message:string; rule?:string; fix?:string };
const bundleIssue=(i:z.core.$ZodIssue):ClassroomIssue=>{
  let detail=i.code==="custom"?i.params:undefined;
  if (!detail && i.path[0]==="lessons") {
    if (i.path[2]==="guidance") detail={rule:"lesson-guidance-format",fix:"Set guidance.question to a short prediction prompt and guidance.takeaways to 1-4 nonempty plain-text strings (240 characters each). See classroom_format."};
    if (i.path[2]==="labs" && i.path.at(-1)==="after_step") detail={rule:"lab-visual-step",fix:"Set after_step to the 1-based number of an existing lab step."};
    if (i.path[2]==="labs" && i.path.at(-1)==="title") detail={rule:"lab-title-format",fix:"Use one short lab title (up to 120 characters); put setup requirements in prerequisites."};
    if (i.path[2]==="objective") detail={rule:"lesson-objective",fix:"Write a nonempty learning objective (up to 1000 characters) for this lesson."};
  }
  return {code:"VALIDATION",path:["bundle",...i.path].join("."),message:i.message,
    ...(typeof detail?.rule==="string"&&typeof detail.fix==="string"?{rule:detail.rule,fix:detail.fix}:{})};
};
export function storedBundle(body:string):ClassroomBundle{
  let value:unknown;
  try { value=JSON.parse(body); } catch { throw new BrainError("VALIDATION","This stored course revision is unreadable."); }
  if(!value||typeof value!=="object"||!("schema_version" in value)||
    (value.schema_version!==1&&value.schema_version!==2)) throw new BrainError("VALIDATION","This Classroom bundle version is unsupported. Open it with a compatible Tesseract version.");
  const result=ClassroomBundleSchema.safeParse(value);
  if(!result.success)throw new BrainError("VALIDATION","This stored course revision did not pass validation.");
  return result.data;
}
type Receipt = { ok: true; status: "staged"; course_id: string; revision_id: string } | { ok: false; issues: ClassroomIssue[] };
export const CLASSROOM_VISUAL_AUTHORING = {
  default_type: "scene",
  panel: { kind: "mesh", stage: "explainer" },
  spatial_properties: ["x","y","z"],
  minimum_motion_ms: 300,
  chart_exceptions: ["chart","plot"] as const,
  applies_to: ["Learn","Lab"],
  guide: "Use a timed 3D explainer for every illustration in a new or revised MCP draft. Flat chart or plot is allowed only when the idea is quantitative data or a mathematical function. Use labeled axes and real values or a clearly identified worked example, not a flowchart disguised as data.",
} as const;
export const CLASSROOM_VISUAL_REPAIR = "Use classroom_format(include_scene_schema: true). Add a scene visual with one mesh panel (stage: explainer), positive solid dimensions, and a visible solid moving in x, y or z over at least 300 ms with linear or ease-in-out keyframes. Use chart or plot only for quantitative data or a mathematical function.";
type AuthoringVisual = Exclude<z.output<typeof VisualSchema>, { type: "scene" }> | { type: "scene"; data: import("./scene.ts").Scene };
export function checkClassroomAuthoringVisual(visual: AuthoringVisual, path:string): ClassroomIssue[] {
  if (visual.type === "chart" || visual.type === "plot") {
    const labeled = visual.data.x.label.trim() && visual.data.y.label.trim();
    const hasData = visual.type === "chart" || visual.data.traces.some(trace =>
      !["arrow","text","region","hline","vline"].includes(trace.kind) &&
      (trace.kind !== "heatmap" || !!(trace.expr || trace.z?.some(row => row.length))));
    return labeled && hasData ? [] : [{
      code:"VALIDATION",path:path+".data",rule:"classroom-chart-data",
      message:"A flat Classroom chart needs two labeled axes and a quantitative series or function, not annotations alone.",
      fix:"Name both axes (include units when applicable) and plot data or a function. For a process illustration, use a timed 3D scene instead.",
    }];
  }
  if (visual.type !== "scene" || visual.data.panels.length !== 1 ||
      visual.data.panels[0]?.kind !== "mesh" || visual.data.panels[0].stage !== "explainer") return [{
    code:"VALIDATION",path,rule:"classroom-visual-3d",
    message:"This illustration must use a 3D explainer stage. Flat visuals are limited to chart and plot.",
    fix:CLASSROOM_VISUAL_REPAIR,
  }];
  return hasExplainerMotion(visual.data, CLASSROOM_VISUAL_AUTHORING.minimum_motion_ms) ? [] : [{
    code:"VALIDATION",path,rule:"classroom-visual-motion",
    message:"This 3D stage has no sustained, visible change in an object's position. Highlights, fades and discrete jumps do not count.",
    fix:CLASSROOM_VISUAL_REPAIR,
  }];
}
function authoringIssues(bundle: ClassroomBundle): ClassroomIssue[] {
  if (bundle.schema_version !== 2) return [{
    code:"VALIDATION", path:"bundle.schema_version", rule:"authoring-version",
    message:"New MCP Classroom drafts must use schema version 2.",
    fix:"Set schema_version to 2 and follow the per-lesson rules in classroom_format. Older revisions remain readable.",
  }];
  return bundle.lessons.flatMap((lesson,index) => [
    ...(lesson.guidance ? [] : [{
    code:"VALIDATION", path:"bundle.lessons."+index+".guidance", rule:"lesson-guidance-required",
    message:"Lesson "+lesson.id+" is missing a prediction and recap.",
    fix:"Add guidance: {question: a short prediction prompt, takeaways: an array of 1-4 short recap points}. See classroom_format for an example.",
    }]),
    ...(lesson.blocks.some(block => block.type === "visual") ? [] : [{
      code:"VALIDATION", path:"bundle.lessons."+index+".blocks", rule:"lesson-learn-visual-required",
      message:"Lesson "+lesson.id+" needs an instructional visual in Learn.",
      fix:"After the opening explanation, add a typed visual block with accessible fallback text. Lab visuals do not count. "+CLASSROOM_VISUAL_REPAIR,
    }]),
    ...lesson.blocks.flatMap((block,j) => block.type === "visual"
      ? checkClassroomAuthoringVisual(block.visual, "bundle.lessons."+index+".blocks."+j+".visual") : []),
    ...(lesson.questions.length ? [] : [{
      code:"VALIDATION", path:"bundle.lessons."+index+".questions", rule:"lesson-check-question-required",
      message:"Lesson "+lesson.id+" needs at least one question in Check.",
      fix:"Add a single, multi, or explain entry to this lesson's questions array. The opening prediction and inline self-checks do not count. See classroom_format.questions.",
    }]),
    ...lesson.labs.flatMap((lab,number) => (lab.visuals ?? []).flatMap(({visual},j) =>
      checkClassroomAuthoringVisual(visual, "bundle.lessons."+index+".labs."+number+".visuals."+j+".visual"))),
    ...lesson.labs.flatMap((lab,number)=>lab.title?[]:[{
      code:"VALIDATION",path:"bundle.lessons."+index+".labs."+number+".title",rule:"lab-title-required",
      message:"Lab "+(number+1)+" in lesson "+lesson.id+" needs its own title.",
      fix:"Set lab.title to a short task name and keep prerequisites for actual setup requirements. See classroom_format.lab_authoring.",
    }]),
  ]).slice(0,20);
}

type RevisionSummary = { revision_id: string; course_id: string; title: string; created_at: string; published: boolean; previously_published: boolean; latest: boolean };
type RevisionRow = RevisionSummary & { body: string; sequence: number };
type AttemptRow = { attempt_id: string; revision_id: string; lesson_id: string; question_id: string; answer: string; score: number | null; created_at: string };

/** Canonical DDL; also used to recognize and rebuild known closed legacy stores. */
export const CLASSROOM_SQL_SCHEMA = `
          CREATE TABLE IF NOT EXISTS revisions (
            sequence INTEGER PRIMARY KEY, revision_id TEXT NOT NULL UNIQUE, course_id TEXT NOT NULL,
            title TEXT NOT NULL, created_at TEXT NOT NULL, body TEXT NOT NULL,
            request_id TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS revisions_course ON revisions(course_id, sequence);
          CREATE TABLE IF NOT EXISTS published (course_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL REFERENCES revisions(revision_id));
          CREATE TABLE IF NOT EXISTS history (revision_id TEXT PRIMARY KEY REFERENCES revisions(revision_id));
          CREATE TABLE IF NOT EXISTS attempts (
            attempt_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL REFERENCES revisions(revision_id),
            lesson_id TEXT NOT NULL, question_id TEXT NOT NULL, question_hash TEXT NOT NULL,
            answer TEXT NOT NULL, score INTEGER, created_at TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS attempts_revision ON attempts(revision_id, created_at);
          CREATE TABLE IF NOT EXISTS journal (at TEXT NOT NULL, action TEXT NOT NULL, revision_id TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS journal_revision_action ON journal(revision_id, action);
        `;
export const CLASSROOM_MAX_REQUEST_BYTES = 256 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const canonical = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b, "en"))) : v);
export const classroomQuestionHash = (question: unknown): string => hash(canonical(question));
const fail = (code: string, path: string, message: string): Receipt => ({ ok: false, issues: [{ code, path, message }] });
const now = () => new Date().toISOString();

// Aliases below are private SQL constants, never user input. Journal row ID is
// the ordering key even when two actions share the same clock timestamp.
const courseTrashEvent = (course: string) => `(
  SELECT j.rowid FROM revisions m JOIN journal j ON j.revision_id = m.revision_id
  WHERE m.course_id = ${course} AND j.action IN ('course-trash', 'course-recover')
  ORDER BY j.rowid DESC LIMIT 1)`;
const draftTrashEvent = (revision: string) => `(
  SELECT j.rowid FROM journal j WHERE j.revision_id = ${revision} AND j.action IN ('draft-trash', 'draft-recover')
  ORDER BY j.rowid DESC LIMIT 1)`;
const liveCourse = (course: string) => `NOT EXISTS(
  SELECT 1 FROM journal c WHERE c.rowid = ${courseTrashEvent(course)} AND c.action = 'course-trash')`;
const liveDraft = (revision: string) => `NOT EXISTS(
  SELECT 1 FROM journal d WHERE d.rowid = ${draftTrashEvent(revision)} AND d.action = 'draft-trash')`;
export type ClassroomTrashItem = { kind: "course" | "draft"; id: string; title: string; trashed_at: string };

export class ClassroomStore {
  private readonly path: string;
  private readonly dataDir: string;
  constructor(dataDir: string) { this.dataDir=dataDir;this.path = join(dataDir, ".classroom", "classroom.sqlite"); }

  private use<T>(write: boolean, empty: T, fn: (db: DatabaseSync) => T): T {
    if (!write && !existsSync(this.path)) return empty;
    if (write) mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(this.path, { readOnly: !write });
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      if (write) {
        db.exec("BEGIN IMMEDIATE");
        db.exec(CLASSROOM_SQL_SCHEMA);
      }
      const result = fn(db);
      if (write) db.exec("COMMIT");
      return result;
    } finally { db.close(); } // closing rolls back any unfinished transaction
  }

  submit(input: unknown, options: { requireAuthoringRules?: boolean } = {}): Receipt {
    let bytes: string;
    try { bytes = canonical(input); } catch { return fail("VALIDATION", "", "Send JSON data only"); }
    if (!bytes || Buffer.byteLength(bytes) > CLASSROOM_MAX_REQUEST_BYTES) return fail("VALIDATION", "", "Draft exceeds the 256 KiB limit");
    const header = ClassroomSubmitSchema.safeParse(input);
    if (!header.success) return { ok: false, issues: header.error.issues.map((i) => ({ code: "VALIDATION", path: i.path.join("."), message: i.message })) };
    const parsed = ClassroomBundleSchema.safeParse(header.data.bundle);
    if (!parsed.success) return { ok: false, issues: parsed.error.issues.slice(0, 20).map(bundleIssue) };
    const { request_id, base_revision } = header.data;
    const { course_id, title } = parsed.data;
    const digest = hash(bytes);
    if (options.requireAuthoringRules) {
      const issues = authoringIssues(parsed.data);
      if (issues.length) {
        // A retry of a historical, accepted payload still recovers its original receipt.
        const prior = this.use<{revision_id:string;course_id:string;payload_hash:string}|null>(false,null,db =>
          (db.prepare("SELECT revision_id, course_id, payload_hash FROM revisions WHERE request_id = ?").get(request_id) as
            {revision_id:string;course_id:string;payload_hash:string}|undefined) ?? null);
        if (prior) return prior.payload_hash === digest
          ? {ok:true,status:"staged",course_id:prior.course_id,revision_id:prior.revision_id}
          : fail("REQUEST_CONFLICT","request_id","This ID already belongs to a different submission");
        return {ok:false,issues};
      }
    }
    const body = JSON.stringify(parsed.data);
    return this.use<Receipt>(true, fail("UNAVAILABLE", "", "Draft store unavailable"), (db) => {
      const prior = db.prepare("SELECT revision_id, course_id, payload_hash FROM revisions WHERE request_id = ?").get(request_id);
      if (prior) return prior.payload_hash === digest
        ? { ok: true, status: "staged", course_id: String(prior.course_id), revision_id: String(prior.revision_id) }
        : fail("REQUEST_CONFLICT", "request_id", "This ID already belongs to a different submission");
      if (!db.prepare(`SELECT 1 WHERE ${liveCourse("?")}`).get(course_id))
        return fail("COURSE_TRASHED", "bundle.course_id", "Restore this course from Trash or choose a new course ID");
      const newest = db.prepare(`SELECT revision_id FROM revisions r WHERE r.course_id = ? AND ${liveDraft("r.revision_id")} ORDER BY sequence DESC LIMIT 1`).get(course_id);
      if ((newest?.revision_id ?? undefined) !== base_revision) return fail("STALE_REVISION", "base_revision", "Supply the latest draft revision for this course");
      const revision_id = randomUUID(), created = now();
      db.prepare("INSERT INTO revisions (revision_id, course_id, title, created_at, body, request_id, payload_hash) VALUES (?,?,?,?,?,?,?)")
        .run(revision_id, course_id, title, created, body, request_id, digest);
      db.prepare("INSERT INTO journal VALUES (?, 'stage', ?)").run(created, revision_id);
      return { ok: true, status: "staged", course_id, revision_id };
    });
  }

  getReceipt(requestId: string) {
    return this.use<{ ok: true; status: "staged"; revision_id: string; course_id: string } | null>(false, null, (db) => {
      const row = db.prepare("SELECT revision_id, course_id FROM revisions WHERE request_id = ?").get(requestId);
      return row ? { ok: true, status: "staged", revision_id: String(row.revision_id), course_id: String(row.course_id) } : null;
    });
  }

  latestDraftReceipt(): string | null {
    return this.use(false, null as string|null, db => {
      const row=db.prepare(`
        SELECT r.revision_id FROM revisions r
        WHERE ${liveCourse("r.course_id")} AND ${liveDraft("r.revision_id")}
          AND NOT EXISTS(SELECT 1 FROM history h WHERE h.revision_id=r.revision_id)
          AND NOT EXISTS(
            SELECT 1 FROM revisions n WHERE n.course_id=r.course_id AND n.sequence>r.sequence AND ${liveDraft("n.revision_id")}
          )
        ORDER BY r.sequence DESC LIMIT 1
      `).get();
      return row ? String(row.revision_id) : null;
    });
  }

  private summaries(onlyPublished: boolean): RevisionSummary[] {
    return this.use<RevisionSummary[]>(false, [], (db) => db.prepare(`
      SELECT r.revision_id, r.course_id, r.title, r.created_at,
             (p.revision_id IS NOT NULL) AS published,
             EXISTS(SELECT 1 FROM history h WHERE h.revision_id = r.revision_id) AS previously_published,
             (r.sequence = (SELECT MAX(newer.sequence) FROM revisions newer WHERE newer.course_id = r.course_id AND ${liveDraft("newer.revision_id")})) AS latest
      FROM revisions r LEFT JOIN published p ON p.revision_id = r.revision_id
      WHERE ${liveCourse("r.course_id")} AND ${liveDraft("r.revision_id")} ${onlyPublished ? "AND p.revision_id IS NOT NULL" : ""} ORDER BY r.sequence DESC
    `).all().map((r) => ({ ...r, published: Boolean(r.published), previously_published: Boolean(r.previously_published), latest: Boolean(r.latest) }) as RevisionSummary));
  }
  listDrafts() { return this.summaries(false); }
  listPublished() { return this.summaries(true); }
  hasCourse(courseId: string) {
    return this.use(false, false, db => !!db.prepare("SELECT 1 FROM revisions WHERE course_id = ? LIMIT 1").get(courseId));
  }

  listTrash(): ClassroomTrashItem[] {
    return this.use<ClassroomTrashItem[]>(false, [], db => db.prepare(`
      SELECT 'course' AS kind, r.course_id AS id, r.title, j.at AS trashed_at, j.rowid AS event_order
      FROM journal j JOIN revisions r ON r.revision_id = j.revision_id
      WHERE j.action = 'course-trash' AND j.rowid = ${courseTrashEvent("r.course_id")}
      UNION ALL
      SELECT 'draft' AS kind, r.revision_id AS id, r.title, j.at AS trashed_at, j.rowid AS event_order
      FROM journal j JOIN revisions r ON r.revision_id = j.revision_id
      WHERE j.action = 'draft-trash' AND j.rowid = ${draftTrashEvent("r.revision_id")} AND ${liveCourse("r.course_id")}
      ORDER BY event_order DESC
    `).all().map(({kind,id,title,trashed_at}) => ({
      kind: kind === "course" ? "course" : "draft", id:String(id), title:String(title), trashed_at:String(trashed_at),
    })));
  }

  setCourseTrashed(courseId: string, trashed: boolean) {
    if (!existsSync(this.path)) throw new BrainError("NOT_FOUND", "Course not found");
    return this.use(true, { trashed }, db => {
      const row = db.prepare(`
        SELECT r.revision_id FROM revisions r LEFT JOIN published p ON p.revision_id = r.revision_id
        WHERE r.course_id = ? ORDER BY (p.revision_id IS NOT NULL) DESC, r.sequence DESC LIMIT 1
      `).get(courseId);
      if (!row) throw new BrainError("NOT_FOUND", "Course not found");
      const isLive = !!db.prepare(`SELECT 1 WHERE ${liveCourse("?")}`).get(courseId);
      if (isLive === trashed)
        db.prepare("INSERT INTO journal VALUES (?,?,?)").run(now(), trashed ? "course-trash" : "course-recover", String(row.revision_id));
      return { trashed };
    });
  }

  setDraftTrashed(revisionId: string, trashed: boolean) {
    if (!existsSync(this.path)) throw new BrainError("NOT_FOUND", "Draft not found");
    return this.use(true, { trashed }, db => {
      const row = db.prepare(`
        SELECT ${liveCourse("r.course_id")} AS course_live, ${liveDraft("r.revision_id")} AS draft_live,
               EXISTS(SELECT 1 FROM history h WHERE h.revision_id = r.revision_id) AS was_published
        FROM revisions r WHERE r.revision_id = ?
      `).get(revisionId);
      if (!row) throw new BrainError("NOT_FOUND", "Draft not found");
      if (!row.course_live) throw new BrainError("CONFLICT", "Restore the course from Trash first");
      if (row.was_published) throw new BrainError("CONFLICT", "A published revision is part of course history");
      if (Boolean(row.draft_live) === trashed)
        db.prepare("INSERT INTO journal VALUES (?,?,?)").run(now(), trashed ? "draft-trash" : "draft-recover", revisionId);
      return { trashed };
    });
  }
  /** Narrow concurrency metadata; requires an existing publication and never loads draft content. */
  revisionAnchor(courseId: string) {
    return this.use<{ course_id: string; published_revision_id: string; base_revision: string; pending_draft: boolean } | null>(false, null, db => {
      const owner = db.prepare(`SELECT p.revision_id FROM published p WHERE p.course_id = ? AND ${liveCourse("p.course_id")}`).get(courseId);
      if (!owner) return null;
      const latest = db.prepare(`SELECT r.revision_id, EXISTS(SELECT 1 FROM history h WHERE h.revision_id = r.revision_id) AS was_published FROM revisions r WHERE r.course_id = ? AND ${liveDraft("r.revision_id")} ORDER BY r.sequence DESC LIMIT 1`).get(courseId);
      const published = String(owner.revision_id);
      const base = String(latest?.revision_id ?? published);
      return { course_id: courseId, published_revision_id: published, base_revision: base, pending_draft: base !== published && !latest?.was_published };
    });
  }

  /** Only events about published content; omit private drafts, attempts and raw stored contents. */
  publishedActivity(courseId: string, limit: number) {
    return this.use<{at:string; action:string; revision_id:string}[]>(false, [], db => db.prepare(
      `SELECT j.at, j.action, j.revision_id FROM journal j JOIN revisions r ON r.revision_id=j.revision_id WHERE r.course_id=? AND ${liveCourse("r.course_id")} AND j.action IN ('publish','restore') ORDER BY j.rowid DESC LIMIT ?`
    ).all(courseId,limit).map(r => ({at:String(r.at),action:String(r.action),revision_id:String(r.revision_id)})));
  }

  private unpack(row: RevisionRow | undefined) {
    if (!row) return null;
    return { revision_id: row.revision_id, course_id: row.course_id, title: row.title, created_at: row.created_at, bundle: storedBundle(row.body) };
  }
  getRevision(revisionId: string) {
    return this.use<ReturnType<ClassroomStore["unpack"]>>(false, null, (db) =>
      this.unpack(db.prepare(`SELECT r.* FROM revisions r WHERE r.revision_id = ? AND ${liveCourse("r.course_id")} AND ${liveDraft("r.revision_id")}`).get(revisionId) as unknown as RevisionRow | undefined));
  }
  getPublished(courseId: string) {
    return this.use<ReturnType<ClassroomStore["unpack"]>>(false, null, (db) =>
      this.unpack(db.prepare(`SELECT r.* FROM published p JOIN revisions r ON r.revision_id = p.revision_id WHERE p.course_id = ? AND ${liveCourse("p.course_id")}`).get(courseId) as unknown as RevisionRow | undefined));
  }

  private makeCurrent(revisionId: string, restore: boolean) {
    if (!existsSync(this.path)) throw new BrainError("NOT_FOUND", "Unknown revision");
    return this.use(true, { revision_id: revisionId }, (db) => {
      const row = db.prepare(`SELECT r.course_id, r.sequence, r.body,
        (${liveCourse("r.course_id")} AND ${liveDraft("r.revision_id")}) AS is_live
        FROM revisions r WHERE r.revision_id = ?`).get(revisionId);
      if (!row) throw new BrainError("NOT_FOUND", "Unknown revision");
      if (!row.is_live) throw new BrainError("CONFLICT", "Restore this course or draft from Trash before publishing");
      storedBundle(String(row.body));
      if (restore) {
        if (!db.prepare("SELECT 1 FROM history WHERE revision_id = ?").get(revisionId)) throw new BrainError("RULE", "Only a previously published revision can be restored");
      } else {
        const latest = db.prepare(`SELECT r.sequence FROM revisions r WHERE r.course_id = ? AND ${liveDraft("r.revision_id")} ORDER BY sequence DESC LIMIT 1`).get(String(row.course_id));
        if (latest?.sequence !== row.sequence) throw new BrainError("CONFLICT", "Review the latest draft before publishing");
      }
      db.prepare("INSERT OR IGNORE INTO history VALUES (?)").run(revisionId);
      db.prepare("INSERT INTO published VALUES (?,?) ON CONFLICT(course_id) DO UPDATE SET revision_id=excluded.revision_id").run(String(row.course_id), revisionId);
      db.prepare("INSERT INTO journal VALUES (?,?,?)").run(now(), restore ? "restore" : "publish", revisionId);
      return { revision_id: revisionId };
    });
  }
  publish(revisionId: string) { return this.makeCurrent(revisionId, false); }
  restore(revisionId: string) { return this.makeCurrent(revisionId, true); }

  recordAttempt(input: { attempt_id: string; revision_id: string; lesson_id: string; question_id: string; answer: string | number[] }, draft?:DraftSubmission):{score:number|null} {
    const commit=()=>this.#recordAttempt(input,draft);
    return draft?new WorkspaceWriter(this.dataDir).run(commit):commit();
  }
  #recordAttempt(input: { attempt_id: string; revision_id: string; lesson_id: string; question_id: string; answer: string | number[] }, draft?:DraftSubmission) {
    const rev = this.getRevision(input.revision_id);
    const q = rev?.bundle.lessons.find((l) => l.id === input.lesson_id)?.questions.find((x) => x.id === input.question_id);
    if (!q) throw new BrainError("NOT_FOUND", "Unknown question");
    if (!/^[a-zA-Z0-9_-]{6,96}$/.test(input.attempt_id)) throw new BrainError("VALIDATION", "Invalid attempt ID");
    let score: number | null = null;
    let answer: string;
    if (q.type === "explain") {
      if (typeof input.answer !== "string" || !input.answer.trim() || input.answer.length > 4000) throw new BrainError("VALIDATION", "Enter a short explanation");
      answer = input.answer.trim();
    } else {
      if (!Array.isArray(input.answer) || !input.answer.length || input.answer.length > q.choices.length ||
        input.answer.some((x) => !Number.isInteger(x) || x < 0 || x >= q.choices.length)) throw new BrainError("VALIDATION", "Pick valid choice indexes");
      const picked = [...new Set(input.answer)].sort((a, b) => a - b);
      answer = JSON.stringify(picked);
      score = Number(picked.length === q.correct.length && q.correct.every((x) => picked.includes(x)));
    }
    return this.use(true, { score }, (db) => {
      if(draft){
        const live=db.prepare(`SELECT r.course_id,r.sequence FROM published p JOIN revisions r USING(revision_id)
          WHERE r.revision_id=? AND ${liveCourse("r.course_id")}`).get(input.revision_id);
        if(!live||draft.draftRevision!==input.revision_id)throw new BrainError("CONFLICT","This lesson version is no longer current. Reopen it first.");
        // If a network retry uses the same receipt for exactly the same answer,
        // return the original grade; do not require a still-current draft token.
        const receipt=db.prepare("SELECT revision_id,lesson_id,question_id,answer,score FROM attempts WHERE attempt_id=?").get(input.attempt_id);
        if(receipt){
          if(receipt.revision_id!==input.revision_id||receipt.lesson_id!==input.lesson_id||
              receipt.question_id!==input.question_id||receipt.answer!==answer)
            throw new BrainError("CONFLICT","Attempt ID belongs to another answer");
          return {score:receipt.score===null?null:Number(receipt.score)};
        }
        assertDraftSubmission(this.dataDir,{kind:"classroom",id:String(live.course_id),revision:input.revision_id,lesson:input.lesson_id},draft);
        const answered=db.prepare(`SELECT 1 FROM attempts a JOIN revisions r USING(revision_id)
          JOIN history h USING(revision_id) WHERE r.course_id=? AND r.sequence<=?
          AND a.lesson_id=? AND a.question_id=? AND a.question_hash=? LIMIT 1`)
          .get(String(live.course_id),live.sequence!,input.lesson_id,input.question_id,classroomQuestionHash(q));
        if(answered)throw new BrainError("CONFLICT","This question has already been submitted. Refresh to see your result.");
      }
      if (!db.prepare(`SELECT 1 FROM history h JOIN revisions r ON r.revision_id = h.revision_id WHERE h.revision_id = ? AND ${liveCourse("r.course_id")}`).get(input.revision_id))
        throw new BrainError("RULE", "Only published revisions accept attempts");
      const existing = db.prepare("SELECT revision_id, lesson_id, question_id, answer FROM attempts WHERE attempt_id = ?").get(input.attempt_id);
      if (existing && (existing.revision_id !== input.revision_id || existing.lesson_id !== input.lesson_id ||
        existing.question_id !== input.question_id || existing.answer !== answer)) throw new BrainError("CONFLICT", "Attempt ID belongs to another answer");
      if (!existing) db.prepare("INSERT INTO attempts VALUES (?,?,?,?,?,?,?,?)").run(input.attempt_id, input.revision_id, input.lesson_id, input.question_id, classroomQuestionHash(q), answer, score, now());
      return { score };
    });
  }
  listAttempts(revisionId: string) {
    return this.use<AttemptRow[]>(false, [], (db) => db.prepare(`SELECT a.attempt_id, a.revision_id, a.lesson_id, a.question_id, a.answer, a.score, a.created_at FROM attempts a JOIN revisions r ON r.revision_id = a.revision_id WHERE a.revision_id = ? AND ${liveCourse("r.course_id")} ORDER BY a.created_at DESC, a.rowid DESC LIMIT 100`).all(revisionId) as unknown as AttemptRow[]);
  }

  /** Read compatible answers without copying or regrading historical attempts. */
  listProgress(revisionId: string) {
    return this.use<AttemptRow[]>(false, [], (db) => {
      const revision = db.prepare(`
        SELECT r.course_id, r.sequence, r.body FROM revisions r
        JOIN history h ON h.revision_id = r.revision_id WHERE r.revision_id = ? AND ${liveCourse("r.course_id")}
      `).get(revisionId) as Pick<RevisionRow, "course_id" | "sequence" | "body"> | undefined;
      if (!revision) return [];
      const questions = storedBundle(revision.body).lessons.flatMap(lesson =>
        lesson.questions.map(question => [lesson.id, question.id, classroomQuestionHash(question)]));
      if (!questions.length) return [];
      return db.prepare(`
        SELECT a.attempt_id, a.revision_id, a.lesson_id, a.question_id, a.answer, a.score, a.created_at
        FROM json_each(?) AS question
        JOIN attempts a ON a.rowid = (
          SELECT candidate.rowid FROM revisions r
          JOIN history h ON h.revision_id = r.revision_id
          JOIN attempts candidate ON candidate.revision_id = r.revision_id
          WHERE r.course_id = ? AND r.sequence <= ?
            AND candidate.lesson_id = json_extract(question.value, '$[0]')
            AND candidate.question_id = json_extract(question.value, '$[1]')
            AND candidate.question_hash = json_extract(question.value, '$[2]')
          ORDER BY r.sequence DESC, candidate.created_at DESC, candidate.rowid DESC
          LIMIT 1
        )
        ORDER BY CAST(question.key AS INTEGER)
      `).all(JSON.stringify(questions), revision.course_id, revision.sequence) as unknown as AttemptRow[];
    });
  }
}
