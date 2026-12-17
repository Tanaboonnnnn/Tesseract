/**
 * HTTP API for the web UI. Thin layer over Store — all rules live in core.
 *
 * Security:
 * - Host header must be allowed                  → blocks DNS rebinding.
 * - Writes must be JSON and same-origin          → blocks other websites (CSRF).
 * - Only this machine is trusted without login: loopback address AND loopback Host.
 *   Everything else (phone over LAN/Tailscale, or a local proxy like `tailscale serve`)
 *   must pair once with the access token (httpOnly cookie) or send `Authorization: Bearer`.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { getCookie, setCookie } from "hono/cookie";
import {
  BrainError,
  ClassroomStore,
  StudyDraftStore,
  STUDY_DRAFT_BYTES,
  COURSE_BYTES_LIMIT,
  readCoursePackage,
  goalSummary,
  learningSummary,
  noteDetail,
  overview,
  projectSummary,
  quizPublic,
  scheduleItems,
  type BrainErrorCode,
  type EventInput,
  type EventPatch,
  type GoogleSettingsPatch,
  learningMap,
  type LearningPatch,
  type MapNodePatch,
  type NoteInput,
  type ProjectMapInput,
  type NotePatch,
  type ProjectInput,
  type ProjectPatch,
  type Store,
  type TaskInput,
  type TaskPatch,
  type TopicInput,
  type TopicPatch,
} from "@tesseract/core";
import type { GoogleService } from "@tesseract/gcal";
import { MIN_WINDOW_OPACITY, type WindowControl } from "./window.ts";
import type { RemoteControl } from "./remote.ts";
import type { GeminiControl } from "./gemini/control.ts";
import { detectFunnel, GeminiSetupError } from "./gemini/funnel.ts";
import { geminiOrigin } from "./gemini/gateway.ts";
import type { LocalMcpControl } from "./local-mcp.ts";
import { driveIssue, type DriveSync } from "./drive-sync.ts";
import type { PhoneControl } from "./phone.ts";

export interface AppOptions {
  /** Host header values the server answers to, e.g. ["localhost:4320", "192.168.1.5:4320"]. */
  allowedHosts: string[];
  /** Built web app (Vite dist). Served with SPA fallback when present. */
  webDir?: string;
  /** A loopback recovery preview must never accept mutation requests. */
  recoveryPreview?: boolean;
  desktop?: {version:string;release?:string;build:string;workspace:string;launchId?:string};
  /** Access token for devices other than this machine. Undefined = remote access off. */
  token?: string;
  /** Client address of a request. Injectable for tests. */
  remoteAddress?: (c: Context) => string | undefined;
  /** Google Calendar sync. Omit to run without it. */
  google?: Pick<GoogleService, "status" | "connect" | "sync" | "external" | "disconnect">;
  /** Desktop window opacity (Windows desktop app). Omit when not available. */
  window?: WindowControl;
  /** Remote access through OpenAI's tunnel (Phase 8a). Omit when not available. */
  remote?: RemoteControl;
  localMcp?: LocalMcpControl;
  gemini?: GeminiControl;
  /** Phone & tablet (LAN) switch for the desktop app. Omit when not started by the launcher. */
  phone?: PhoneControl;
  drive?: DriveSync;
}

export const SESSION_COOKIE = "sbh_session";
const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function hostName(host: string): string {
  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
}

function sameSecret(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function defaultRemoteAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

const STATUS: Record<BrainErrorCode, 400 | 404 | 409 | 422> = {
  VALIDATION: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RULE: 422,
};

async function json(c: Context): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new BrainError("VALIDATION", "Request body must be a JSON object");
}

/** Legacy clients do not send draft guards. Never silently downgrade half a guard. */
function draftGuard(body: Record<string, unknown>) {
  if (!Object.hasOwn(body, "draftToken") && !Object.hasOwn(body, "draftRevision")) return undefined;
  const { draftRevision, draftToken } = body;
  if (typeof draftRevision !== "string" || !draftRevision.length || draftRevision.length > 128 ||
      !(draftToken === null || (typeof draftToken === "string" && /^[a-f0-9]{64}$/.test(draftToken))))
    throw new BrainError("VALIDATION", "Refresh the current draft before submitting.");
  return { draftRevision, draftToken };
}

export function createApp(store: Store, options: AppOptions): Hono {
  const app = new Hono();
  const hosts = new Set(options.allowedHosts.map((h) => h.toLowerCase()));
  const origins = new Set(options.allowedHosts.flatMap((h) => [`http://${h.toLowerCase()}`, `https://${h.toLowerCase()}`]));
  const remoteAddress = options.remoteAddress ?? defaultRemoteAddress;
  const token = options.token;

  /** This machine, directly (not via a proxy that forwards a different Host). */
  const isLocal = (c: Context) => {
    const host = (c.req.header("host") ?? "").toLowerCase();
    return LOOPBACK_HOSTS.has(hostName(host)) && LOOPBACK_ADDRS.has(remoteAddress(c) ?? "");
  };
  const isPaired = (c: Context) =>
    !!token &&
    (sameSecret(getCookie(c, SESSION_COOKIE), token) ||
      sameSecret(c.req.header("authorization")?.replace(/^Bearer\s+/i, ""), token));

  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/api/")) c.header("Cache-Control", "no-store");
    const host = (c.req.header("host") ?? "").toLowerCase();
    if (!hosts.has(host)) return c.json({ error: "FORBIDDEN", message: "Host not allowed" }, 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      if (options.recoveryPreview) return c.json({ error: "FORBIDDEN", message: "Restore preview is read-only" }, 403);
      const origin = c.req.header("origin");
      if (origin && !origins.has(origin.toLowerCase())) {
        return c.json({ error: "FORBIDDEN", message: "Cross-origin write blocked" }, 403);
      }
      const type = c.req.header("content-type") ?? "";
      if (c.req.method !== "DELETE" && !type.startsWith("application/json")) {
        return c.json({ error: "UNSUPPORTED", message: "Use Content-Type: application/json" }, 415);
      }
    }
    // Other devices: the app shell and /api/pair are open; data needs pairing.
    const path = c.req.path;
    if (path.startsWith("/api/") && path !== "/api/pair" && !isLocal(c) && !isPaired(c)) {
      return token
        ? c.json({ error: "UNAUTHORIZED", message: "Pair this device first" }, 401)
        : c.json({ error: "FORBIDDEN", message: "Remote access is off" }, 403);
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException && err.status === 413) return c.json({ error: "TOO_LARGE", message: "Request body is too large." }, 413);
    if (err instanceof BrainError) return c.json({ error: err.code, message: err.message }, STATUS[err.code]);
    console.error(err);
    return c.json({ error: "INTERNAL", message: "Unexpected error" }, 500);
  });

  const api = new Hono();
  const scoreOf = (assessmentId: string): number | null => {
    try {
      return store.getAssessment(assessmentId).score;
    } catch {
      return null;
    }
  };

  api.get("/health", (c) => c.json({ ok: true, agent: store.agent, problems: store.validateAll() }));
  api.get("/session", (c) => {
    const local=isLocal(c);
    return c.json({app:"tesseract",ok:true,local,...(local&&options.desktop?{desktop:options.desktop}:{})});
  });
  api.post("/pair", async (c) => {
    const body = await json(c);
    if (!token || typeof body.token !== "string" || !sameSecret(body.token.trim(), token)) {
      await new Promise((r) => setTimeout(r, 400)); // slow down guessing
      return c.json({ error: "UNAUTHORIZED", message: token ? "Wrong token" : "Remote access is off" }, 401);
    }
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
      secure: c.req.header("x-forwarded-proto") === "https" || c.req.url.startsWith("https:"),
    });
    return c.json({ ok: true });
  });
  api.get("/overview", (c) => c.json(overview(store)));

  api.get("/goals", (c) => c.json(store.listGoals().map(goalSummary)));

  api.get("/projects", (c) => c.json(store.listProjects().map(projectSummary)));
  api.get("/projects/:id", (c) => c.json(store.getProject(c.req.param("id"))));
  // Delete: dry run first (what goes), then the delete itself (one undoable change). Web UI only, not MCP.
  for (const kind of ["projects", "learning"] as const) {
    api.get(`/${kind}/:id/delete-impact`, (c) => c.json(store.deleteImpact(kind, c.req.param("id"))));
    api.delete(`/${kind}/:id`, (c) => c.json(store.deleteEntity(kind, c.req.param("id"))));
  }
  api.post("/projects", async (c) => c.json(store.createProject((await json(c)) as unknown as ProjectInput), 201));
  api.patch("/projects/:id", async (c) =>
    c.json(store.updateProject(c.req.param("id"), (await json(c)) as ProjectPatch)),
  );

  api.post("/projects/:id/tasks", async (c) =>
    c.json(store.addTask(c.req.param("id"), (await json(c)) as unknown as TaskInput), 201),
  );
  api.patch("/projects/:id/tasks/:task", async (c) =>
    c.json(store.updateTask(c.req.param("id"), c.req.param("task"), (await json(c)) as TaskPatch)),
  );
  api.delete("/projects/:id/tasks/:task", (c) => {
    store.deleteTask(c.req.param("id"), c.req.param("task"));
    return c.body(null, 204);
  });

  api.get("/projects/:id/map", (c) => c.json(store.getProjectMap(c.req.param("id"))));
  api.put("/projects/:id/map", async (c) =>
    c.json(store.setProjectMap(c.req.param("id"), (await json(c)) as unknown as ProjectMapInput)),
  );
  api.patch("/projects/:id/map/nodes/:node", async (c) =>
    c.json(store.updateMapNode(c.req.param("id"), c.req.param("node"), (await json(c)) as MapNodePatch)),
  );
  api.put("/projects/:id/map/focus", async (c) => {
    const { node } = await json(c);
    return c.json(store.setMapFocus(c.req.param("id"), typeof node === "string" ? node : null));
  });

  api.get("/learning", (c) => c.json(store.listLearning().map((l) => learningSummary(l, store.today()))));
  api.get("/learning/:id", (c) => c.json(store.getLearning(c.req.param("id"))));
  api.get("/learning/:id/map", (c) => c.json(learningMap(store.getLearning(c.req.param("id")))));
  api.get("/learning/:id/visuals", (c) => c.json(store.listVisuals(c.req.param("id"))));
  api.get("/learning/:id/visuals/:vid", (c) => c.json(store.getVisual(c.req.param("id"), c.req.param("vid"))));
  api.delete("/learning/:id/visuals/:vid", (c) => {
    store.deleteVisual(c.req.param("id"), c.req.param("vid"));
    return c.body(null, 204);
  });
  api.patch("/learning/:id", async (c) =>
    c.json(store.updateLearning(c.req.param("id"), (await json(c)) as LearningPatch)),
  );
  api.post("/learning/:id/topics", async (c) =>
    c.json(store.addTopic(c.req.param("id"), (await json(c)) as unknown as TopicInput), 201),
  );
  api.patch("/learning/:id/topics/:topic", async (c) =>
    c.json(store.updateTopic(c.req.param("id"), c.req.param("topic"), (await json(c)) as TopicPatch)),
  );
  api.get("/review", (c) => c.json(store.getReviewQueue()));

  api.get("/skills", (c) => c.json(store.getSkillProfile()));
  api.get("/skills/:id", (c) => c.json(store.getSkill(c.req.param("id"))));
  api.get("/assessments", (c) => {
    const skill = c.req.query("skill");
    const list = store.listAssessments(skill ? { skill } : {}).sort((a, b) => b.date.localeCompare(a.date));
    return c.json(list.map(({ body: _b, ...a }) => a));
  });

  // Study drafts contain learner input only. No solution keys or grades travel
  // to the client before an explicit submission. Same pairing as the quiz.
  const drafts = new StudyDraftStore(store.dataDir, !!options.recoveryPreview);
  api.get("/quizzes/:id/draft", (c) => c.json(drafts.quiz(c.req.param("id"))));
  api.put("/quizzes/:id/draft", bodyLimit({ maxSize: STUDY_DRAFT_BYTES }), async (c) =>
    c.json(drafts.quiz(c.req.param("id"), await json(c))),
  );
  api.get("/quizzes", (c) =>
    c.json(
      store.listQuizzes().map((q) => ({
        id: q.id,
        title: q.title,
        status: q.status,
        difficulty: q.difficulty,
        skills: q.skills,
        questions: q.questions.length,
        author: q.author,
        created: q.created,
        topic_refs: q.topic_refs,
        assessment: q.assessment,
        score: q.assessment ? scoreOf(q.assessment) : null,
      })),
    ),
  );
  api.get("/quizzes/:id", (c) => c.json(quizPublic(store.getQuiz(c.req.param("id")))));
  api.delete("/quizzes/:id", (c) => {
    store.deleteQuiz(c.req.param("id"));
    return c.body(null, 204);
  });
  api.post("/quizzes/:id/submit", async (c) => {
    const body = await json(c);
    return c.json(store.submitQuiz(c.req.param("id"), body.answers, draftGuard(body)));
  });

  api.get("/notes", (c) => {
    const type = c.req.query("type") as NoteInput["type"] | undefined;
    const notes = store.listNotes(type ? { type } : {}).sort((a, b) => b.updated.localeCompare(a.updated));
    return c.json(notes.map(({ body, ...n }) => ({ ...n, excerpt: body.replace(/\s+/g, " ").slice(0, 160) })));
  });
  api.get("/notes/:id", (c) => c.json(noteDetail(store, c.req.param("id"))));
  api.delete("/notes/:id", (c) => {
    store.deleteNote(c.req.param("id"));
    return c.body(null, 204);
  });
  api.post("/notes", async (c) => c.json(store.createNote((await json(c)) as unknown as NoteInput), 201));
  api.patch("/notes/:id", async (c) => c.json(store.updateNote(c.req.param("id"), (await json(c)) as NotePatch)));

  /* ----- schedule + Google Calendar (SPEC §4.13) ----- */

  const google = options.google;
  // After an edit, push it to Google a few seconds later (several quick edits → one sync).
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  const kickSync = () => {
    if (!google?.status().connected) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => google.sync().catch(() => {}), 3_000);
    syncTimer.unref?.();
  };

  api.get("/schedule", async (c) => {
    const from = c.req.query("from") ?? store.today();
    const to = c.req.query("to") ?? from;
    const own = scheduleItems(store, from, to);
    const external = google ? await google.external(from, to) : [];
    const items = [...own, ...external].sort(
      (a, b) => a.date.localeCompare(b.date) || (a.start ?? "").localeCompare(b.start ?? "") || a.key.localeCompare(b.key),
    );
    return c.json({ from, to, items });
  });
  api.get("/events/:id", (c) => c.json(store.getEvent(c.req.param("id"))));
  api.post("/events", async (c) => {
    const event = store.addEvent((await json(c)) as unknown as EventInput);
    kickSync();
    return c.json(event, 201);
  });
  api.patch("/events/:id", async (c) => {
    const event = store.updateEvent(c.req.param("id"), (await json(c)) as EventPatch);
    kickSync();
    return c.json(event);
  });
  api.delete("/events/:id", (c) => {
    store.deleteEvent(c.req.param("id"));
    kickSync();
    return c.body(null, 204);
  });

  api.get("/google", (c) =>
    c.json({ available: !!google, ...(google?.status() ?? {}), settings: store.getGoogleSettings() }),
  );
  api.patch("/google/settings", async (c) => {
    const settings = store.updateGoogleSettings((await json(c)) as GoogleSettingsPatch);
    kickSync();
    return c.json(settings);
  });
  // Connecting opens a browser on this PC and stores a token here: this machine only.
  const localOnly = (c: Context) =>
    isLocal(c) ? null : c.json({ error: "FORBIDDEN", message: "Do this on the computer running Tesseract" }, 403);
  // Drive controls never follow pairing or extra --allow-host names. Even GET
  // may expose an account or refresh a credential and belongs to this desktop only.
  api.use("/drive/*", async (c,next) => {
    const origin=c.req.header("origin")?.toLowerCase();
    if (!isLocal(c) || origin && origin!=="http://"+c.req.header("host")?.toLowerCase() ||
        c.req.header("sec-fetch-site")==="cross-site") {
      return c.json({error:"FORBIDDEN",message:"Use the local desktop window."},403);
    }
    await next();
  });
  const drive=options.recoveryPreview ? undefined : options.drive;
  api.get("/drive", c=>c.json(drive?.status()??{available:false}));
  api.get("/drive/folders",async c=>{
    if(!drive) return c.json({error:"UNAVAILABLE",message:"Use the desktop app."},404);
    try {return c.json({folders:await drive.folders()});}
    catch(e) {const issue=driveIssue(e);return c.json({error:issue.code,message:issue.message},400);}
  });
  // Native launch check: localhost, exact same Origin, no proxy/LAN and no
  // durable URL. The isolated Picker consumes its capability on exchange.
  api.post("/drive/picker/handoff",bodyLimit({maxSize:512}),async c=>{
    const denied=()=>c.body(null,403);
    if(!drive || c.req.header("origin")!=="http://"+c.req.header("host") ||
        !/^application\/json(?:\s*;|$)/i.test(c.req.header("content-type")??"")) return denied();
    const body=await json(c).catch(()=>null);
    if(!body || Object.keys(body).length!==1 || typeof body.url!=="string" || !drive.allowsPickerHandoff(body.url)) return denied();
    return c.body(null,204);
  });
  api.post("/drive/:action",bodyLimit({maxSize:4096}),async c=>{
    if(!drive) return c.json({error:"UNAVAILABLE",message:"Use the desktop app."},404);
    if(!/^application\/json(?:\s*;|$)/i.test(c.req.header("content-type")??"")) {
      return c.json({error:"UNSUPPORTED",message:"Use JSON."},415);
    }
    const action=c.req.param("action");
    const body=await json(c), keys=Object.keys(body);
    const invalid=()=>c.json({error:"VALIDATION",message:"Invalid Drive request."},400);
    try {
      if(action==="folder"){
        if(keys.length!==1) return invalid();
        if(typeof body.id==="string") {await drive.choose({id:body.id});drive.checkLinkedFolder();}
        else if(typeof body.name==="string") await drive.choose({name:body.name});
        else return invalid();
      } else if(action==="use"||action==="recover"){
        if(keys.length!==1 || typeof body.id!=="string" || !/^(?:local|[a-f0-9]{64})$/.test(body.id)) return invalid();
        if(action==="use") await drive.use(body.id); else await drive.recover(body.id);
      } else {
        if(keys.length!==0) return invalid();
        switch(action){
          case "connect": return c.json(await drive.connect());
          case "pick": return c.json(await drive.connect(true));
          case "cancel": await drive.cancel();break;
          case "disconnect": await drive.disconnect();break;
          case "sync": drive.sync();break;
          default: return c.json({error:"NOT_FOUND",message:"No such Drive operation."},404);
        }
      }
      return c.json(drive.status());
    } catch(e) {const issue=driveIssue(e);return c.json({error:issue.code,message:issue.message},400);}
  });
  const classroom = new ClassroomStore(store.dataDir);
  const courseId = (title: string) => title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "");
  api.post("/learning", bodyLimit({ maxSize: 8192 }), async (c) => {
    const denied = localOnly(c);
    if (denied) return denied;
    const body = await json(c);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title || title.length > 100) throw new BrainError("VALIDATION", "Enter a course title (up to 100 characters)");
    const id = courseId(title) || "course-" + Date.now().toString(36);
    if (classroom.hasCourse(id)) throw new BrainError("CONFLICT", "That course ID already has a draft or a published revision");
    return c.json(store.createLearning({ id, type: "course", title, phases: ["study"] }), 201);
  });

  // Tauri's ephemeral WebView is deliberately not the authority for resume state.
  // Store only identifiers beside the workspace; title is re-derived from the live course.
  const resumePath = join(store.dataDir, ".fieldbook-resume.json");
  const validResume = (body: Record<string, unknown>) => {
    const {course, lesson} = body;
    if (typeof course !== "string" || typeof lesson !== "string" ||
        course.length === 0 || course.length > 128 || lesson.length === 0 || lesson.length > 128) return null;
    const live = classroom.getPublished(course)?.bundle.lessons.find(l => l.id === lesson);
    return live ? {course, lesson, title: live.title} : null;
  };
  api.get("/classroom/resume", (c) => {
    if (!options.desktop?.launchId || !isLocal(c)) return c.json({enabled:false, resume:null});
    let resume: ReturnType<typeof validResume> = null;
    try {
      const stat = lstatSync(resumePath);
      if (stat.isFile() && stat.size <= 1024) {
        const record: unknown = JSON.parse(readFileSync(resumePath, "utf8"));
        if (record && typeof record === "object" && !Array.isArray(record))
          resume = validResume(record as Record<string, unknown>);
      }
    } catch (e) {
      // A missing/malformed pointer must not make the course library unavailable.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
    }
    return c.json({enabled:true, resume});
  });
  api.put("/classroom/resume", bodyLimit({ maxSize: 1024 }), async (c) => {
    const denied = localOnly(c);
    if (denied) return denied;
    if (!options.desktop?.launchId) return c.json({enabled:false, resume:null});
    const resume = validResume(await json(c));
    if (!resume) throw new BrainError("VALIDATION", "Choose a lesson from a published course");
    const temp = resumePath + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify({course:resume.course, lesson:resume.lesson}), {flag:"wx", mode:0o600});
      renameSync(temp, resumePath);
    } finally { rmSync(temp, {force:true}); }
    return c.json({enabled:true, resume});
  });

  api.get("/classroom/published", (c) => c.json(classroom.listPublished()));
  api.get("/classroom/published/:id", (c) => {
    const detail = classroom.getPublished(c.req.param("id"));
    if (!detail) throw new BrainError("NOT_FOUND", "Course not found");
    return c.json(detail);
  });
  api.get("/classroom/latest-receipt", (c) => {
    const denied=localOnly(c);
    if(denied)return denied;
    const revision_id=classroom.latestDraftReceipt();
    return c.json(revision_id?{status:"staged",revision_id}:{status:"unknown"});
  });
  api.get("/classroom/drafts", (c) => localOnly(c) ?? c.json(classroom.listDrafts()));
  api.get("/classroom/drafts/:revision", (c) => {
    const denied = localOnly(c);
    if (denied) return denied;
    const detail = classroom.getRevision(c.req.param("revision"));
    if (!detail) throw new BrainError("NOT_FOUND", "Draft not found");
    const state = classroom.listDrafts().find(r => r.revision_id === detail.revision_id);
    return c.json({ ...detail, ...state });
  });
  api.get("/classroom/trash", (c) => localOnly(c) ?? c.json(classroom.listTrash()));
  api.post("/classroom/trash/:kind/:id", bodyLimit({ maxSize: 2048 }), async (c) => {
    const denied = localOnly(c);
    if (denied) return denied;
    const kind = c.req.param("kind");
    const id = c.req.param("id");
    const body = await json(c);
    if ((kind !== "course" && kind !== "draft") || !id || typeof body.trashed !== "boolean")
      throw new BrainError("VALIDATION", "Specify a course or draft and whether to move it to Trash");
    return c.json(kind === "course" ? classroom.setCourseTrashed(id, body.trashed) : classroom.setDraftTrashed(id, body.trashed));
  });
  api.post("/classroom/import", bodyLimit({ maxSize: Math.ceil(COURSE_BYTES_LIMIT * 4 / 3) + 2048 }), async (c) => {
    const denied = localOnly(c);
    if (denied) return denied;
    const body = await json(c);
    if ((body.format !== "json" && body.format !== "zip") || typeof body.contents !== "string" ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(body.contents)) throw new BrainError("VALIDATION", "Choose a JSON course manifest or a course ZIP");
    const bundle = readCoursePackage(Buffer.from(body.contents, "base64"), body.format);
    assertCourseNamespace(bundle.course_id);
    // Preview is side-effect free; confirm stages exactly the validated manifest first.
    if (body.confirm !== true) return c.json({ bundle });
    const result = classroom.submit({ request_id: body.request_id, ...(body.base_revision ? { base_revision: body.base_revision } : {}), bundle });
    return c.json(result, result.ok ? 201 : 400);
  });
  function assertCourseNamespace(id: string) {
    if (store.listLearning().some(l => l.id === id)) throw new BrainError("CONFLICT", "A legacy Learning course already uses this ID; rename the incoming course ID before publishing");
  }
  for (const operation of ["publish", "restore"] as const) {
    api.post("/classroom/drafts/:revision/" + operation, bodyLimit({ maxSize: 2048 }), (c) => {
      const denied = localOnly(c);
      if (denied) return denied;
      const revision = c.req.param("revision");
      if (!revision) throw new BrainError("VALIDATION", "Revision required");
      const detail = classroom.getRevision(revision);
      if (!detail) throw new BrainError("NOT_FOUND", "Draft not found");
      assertCourseNamespace(detail.course_id);
      return c.json(classroom[operation](revision));
    });
  }
  api.get("/classroom/published/:id/draft", (c) => {
    const revision = c.req.query("revision"), lesson = c.req.query("lesson");
    if (!revision || !lesson) throw new BrainError("VALIDATION", "Choose a published lesson and revision.");
    return c.json(drafts.classroom(c.req.param("id"), revision, lesson));
  });
  api.put("/classroom/published/:id/draft", bodyLimit({ maxSize: STUDY_DRAFT_BYTES }), async (c) => {
    const body = await json(c);
    const { revision, lesson } = body;
    if (typeof revision !== "string" || typeof lesson !== "string" || !revision || !lesson)
      throw new BrainError("VALIDATION", "Choose a published lesson and revision.");
    if ((c.req.query("revision") ?? revision) !== revision || (c.req.query("lesson") ?? lesson) !== lesson)
      throw new BrainError("CONFLICT", "The current lesson differs from this draft. Reopen the lesson first.");
    return c.json(drafts.classroom(c.req.param("id"), revision, lesson, body));
  });
  api.get("/classroom/published/:id/attempts", (c) => {
    const detail = classroom.getPublished(c.req.param("id"));
    if (!detail) throw new BrainError("NOT_FOUND", "Course not found");
    return c.json(classroom.listAttempts(detail.revision_id));
  });
  api.get("/classroom/published/:id/progress", (c) => {
    const detail = classroom.getPublished(c.req.param("id"));
    if (!detail) throw new BrainError("NOT_FOUND", "Course not found");
    if (c.req.query("revision") !== detail.revision_id)
      throw new BrainError("CONFLICT", "This revision is no longer current; refresh the lesson");
    return c.json(classroom.listProgress(detail.revision_id));
  });
  api.post("/classroom/published/:id/attempts", bodyLimit({ maxSize: 16384 }), async (c) => {
    const body = await json(c);
    const published = classroom.getPublished(c.req.param("id"));
    if (!published || body.revision_id !== published.revision_id) throw new BrainError("CONFLICT", "This revision is no longer current; refresh the lesson");
    if (typeof body.attempt_id !== "string" || typeof body.lesson_id !== "string" || typeof body.question_id !== "string" ||
        !(typeof body.answer === "string" || (Array.isArray(body.answer) && body.answer.every(x => typeof x === "number"))))
      throw new BrainError("VALIDATION", "Enter a valid answer");
    return c.json(classroom.recordAttempt({ attempt_id: body.attempt_id, lesson_id: body.lesson_id, question_id: body.question_id, revision_id: published.revision_id, answer: body.answer }, draftGuard(body)), 201);
  });
  api.get("/learning-topic-options", (c) => c.json([
    ...store.listLearning().flatMap(l => {
      const visuals = store.listVisuals(l.id);
      return l.topics.map(t => {
        const visual = visuals.find(v => v.topic === t.id);
        return { ref: "learning/" + l.id + "#" + t.id, course: l.title, title: t.title, url: "/learning/" + l.id + (visual ? "/visuals/" + visual.id : "#" + t.id) };
      });
    }),
    ...classroom.listPublished().flatMap(c => classroom.getPublished(c.course_id)?.bundle.lessons.map(l => ({
      ref: "learning/" + c.course_id + "#" + l.id, course: c.title, title: l.title, url: "/learning/classroom/" + c.course_id + "#" + l.id,
    })) ?? []),
  ]));
  api.get("/learning-related-tasks/:id", (c) => {
    const prefix = "learning/" + c.req.param("id") + "#";
    return c.json(store.listProjects().flatMap(p => p.tasks.flatMap(t => t.topic_refs.filter(ref => ref.startsWith(prefix)).map(ref => ({
      ref, project: p.id, projectTitle: p.title, title: t.title, status: t.status,
    })))));
  });

  // Desktop window opacity: changes a window on this PC, so this machine only.
  api.get("/window", (c) => c.json(options.window ? { available: true, opacity: options.window.get() } : { available: false }));
  api.put("/window", async (c) => {
    if (!options.window) throw new BrainError("RULE", "Window opacity is only available in the Windows desktop app");
    const denied = localOnly(c);
    if (denied) return denied;
    const v = (await json(c)).opacity;
    if (typeof v !== "number" || !Number.isFinite(v) || v < MIN_WINDOW_OPACITY || v > 100) {
      throw new BrainError("VALIDATION", `opacity must be a number from ${MIN_WINDOW_OPACITY} to 100`);
    }
    return c.json({ available: true, opacity: await options.window.set(v) });
  });

  // Phone & tablet: status for everyone (paired devices included); pairing links and the switch for this PC only.
  api.get("/phone", (c) => {
    const p = options.phone;
    if (!p) return c.json({ available: false });
    const pair = isLocal(c) && p.on && p.token ? { pairUrls: p.urls.map((u) => `${u}/#pair=${encodeURIComponent(p.token!)}`) } : {};
    return c.json({ available: true, on: p.on, urls: p.urls, ...pair });
  });
  api.post("/phone", async (c) => {
    if (!options.phone) throw new BrainError("RULE", "Phone access is only available in the desktop app");
    const denied = localOnly(c);
    if (denied) return denied;
    const on = (await json(c)).on;
    if (typeof on !== "boolean") throw new BrainError("VALIDATION", "on must be true or false");
    const switching = on !== options.phone.on;
    options.phone.set(on);
    return c.json({ available: true, on, switching });
  });

  // There are no local listener credentials or switches on a paired device.
  api.get("/local-mcp", (c) => localOnly(c) ?? c.json(options.localMcp ? { available:true, ...options.localMcp.state() } : { available:false }));
  api.post("/local-mcp/:action", async (c) => {
    const denied=localOnly(c);
    if(denied)return denied;
    const local=options.localMcp;
    const action=c.req.param("action");
    if(!local || (action!=="start"&&action!=="start-link"&&action!=="remember-link"&&action!=="stop")) return c.json({available:false},404);
    try {
      const info=await (action==="stop"?local.stop():action==="remember-link"?local.remember():local.start(action==="start-link"?"link":"header"));
      if(!info)return c.json({error:"LOCAL_MCP",message:"Check Local MCP status before switching modes or saving a link."},409);
      return c.json({available:true,...info});
    } catch {
      return c.json({error:"LOCAL_MCP",message:"Could not "+(action==="stop"?"stop":action==="remember-link"?"save the private link for":"start")+" Local MCP. Try again."},503);
    }
  });

  api.get("/gemini", async (c) => {
    const denied = localOnly(c);
    if (denied) return denied;
    c.header("Cache-Control","no-store");
    return c.json(options.gemini ? {available:true,...await options.gemini.state()} : {available:false});
  });
  api.get("/gemini/funnel", async (c) => {
    const denied = localOnly(c);
    if (denied) return denied;
    if (!options.gemini) return c.json({available:false},404);
    return c.json(await detectFunnel());
  });
  api.post("/gemini/:action", bodyLimit({maxSize:2048}), async (c) => {
    const denied = localOnly(c);
    if (denied) return denied;
    c.header("Cache-Control","no-store");
    const action = c.req.param("action"), gemini = options.gemini;
    if (!gemini || (action!=="pair" && action!=="disconnect" && action!=="retry" && action!=="enable")) return c.json({available:false},404);
    const input = await json(c);
    let url: string | undefined;
    if (action==="pair") {
      try { url = geminiOrigin(input.url); }
      catch { return c.json({error:"GEMINI",message:"Copy the Tesseract Gemini HTTPS URL from Settings."},400); }
    }
    try {
      if (action==="enable") return c.json({available:true,...await gemini.enable()});
      if (action==="retry") { await gemini.restore(); return c.json({available:true,...await gemini.state()}); }
      return c.json({available:true,...await (action==="disconnect"?gemini.disconnect():gemini.pair(url))});
    } catch (error) {
      const message=error instanceof GeminiSetupError ? error.message : "Could not change Gemini access. Check the gateway port; disconnect before changing the URL.";
      return c.json({error:"GEMINI",message},409);
    }
  });

  // Remote access: starts/stops a process on this PC, so this machine only. State is safe to show anywhere.
  api.get("/remote", (c) => c.json(options.remote ? { available: true, ...options.remote.state() } : { available: false }));
  api.post("/remote/setup", async (c, next) => {
    if (!options.remote) throw new BrainError("RULE", "Remote access is only available on the main computer.");
    const denied = localOnly(c);
    if (denied) return denied;
    const origin = c.req.header("origin");
    const host = c.req.header("host");
    if (origin && origin !== `http://${host}` && origin !== `https://${host}`) {
      return c.json({ error: "FORBIDDEN", message: "Open Settings directly on this computer." }, 403);
    }
    return next();
  }, bodyLimit({ maxSize: 2048 }), async (c) => {
    const { tunnelId, key } = await json(c);
    return c.json({ available: true, ...options.remote!.configure({ tunnelId, key }) });
  });
  api.post("/remote/start", async (c) => {
    if (!options.remote) throw new BrainError("RULE", "Remote access is only available in the desktop app");
    const denied = localOnly(c);
    if (denied) return denied;
    const hours = (await json(c)).hours;
    if (hours !== 1 && hours !== 8 && hours !== 24) throw new BrainError("VALIDATION", "hours must be 1, 8 or 24");
    return c.json({ available: true, ...options.remote.start(hours) });
  });
  api.post("/remote/stop", (c) => {
    if (!options.remote) throw new BrainError("RULE", "Remote access is only available in the desktop app");
    return localOnly(c) ?? c.json({ available: true, ...options.remote.stop() });
  });

  api.post("/google/connect", async (c) => {
    if (!google) throw new BrainError("RULE", "Google Calendar is not available in this server");
    return localOnly(c) ?? c.json(await google.connect());
  });
  api.post("/google/sync", async (c) => {
    if (!google?.status().connected) throw new BrainError("RULE", "Google Calendar is not connected");
    try {
      return c.json(await google.sync());
    } catch (e) {
      return c.json({ error: "GOOGLE", message: (e as Error).message }, 502);
    }
  });
  api.post("/google/disconnect", async (c) => {
    if (!google) throw new BrainError("RULE", "Google Calendar is not available in this server");
    const denied = localOnly(c);
    if (denied) return denied;
    await google.disconnect();
    return c.json({ ok: true });
  });

  api.get("/activity", (c) => c.json(store.listActivity()));

  // Guide page: live token cost. Loaded on demand (the MCP server code is only needed here); cached 60 s.
  let tokenCache: { at: number; data: unknown } | null = null;
  api.get("/guide/tokens", async (c) => {
    if (!tokenCache || Date.now() - tokenCache.at > 60_000) {
      const { measureTokens } = await import("@tesseract/mcp/measure");
      tokenCache = { at: Date.now(), data: await measureTokens(store) };
    }
    return c.json(tokenCache.data);
  });
  api.post("/activity/:id/undo", (c) => c.json(store.undo(c.req.param("id"))));

  api.all("*", (c) => c.json({ error: "NOT_FOUND", message: "Unknown API route" }, 404));
  app.route("/api", api);

  // Web app (production build) with SPA fallback.
  const webDir = options.webDir;
  if (webDir && existsSync(join(webDir, "index.html"))) {
    app.use("*", serveStatic({ root: webDir }));
    // Read per request so a rebuild never serves stale asset hashes.
    // Missing files (paths with an extension) are real 404s, not the app shell.
    app.get("*", (c) =>
      /\.[a-z0-9]+$/i.test(c.req.path) ? c.notFound() : c.html(readFileSync(join(webDir, "index.html"), "utf8")),
    );
  }

  return app;
}
