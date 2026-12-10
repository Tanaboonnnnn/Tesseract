import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ClassroomBundleSchema, ClassroomStore, resolveDataDir, Store } from "@tesseract/core";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, REMOTE_TOOLS, type ServerOptions } from "../src/server.ts";

const NOW = () => new Date(2026, 10, 23, 12, 0, 0);

function tempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tesseract-mcp-"));
  cpSync(resolveDataDir(), dir, { recursive: true });
  return dir;
}

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

async function connect(agent = "claude-code", options: ServerOptions = {}) {
  const store = new Store({ dataDir: tempDataDir(), agent, now: NOW });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(store, options).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  clients.push(client);

  /** Call a tool; parse JSON on success, return the error text on failure. */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = res.content[0]!.text;
    return res.isError ? { error: text } : JSON.parse(text);
  };
  return { client, store, call };
}

describe("tool list", () => {
  it("exposes every SPEC §5 tool with server instructions", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "add_task", "add_topic", "adjust_skill_level", "create_course", "create_note", "create_project", "create_quiz", "list_quizzes",
        "create_roadmap", "delete_task", "generate_quiz_context", "get_activity", "get_learning", "get_note",
        "get_overview", "get_project", "get_review_queue", "get_skill_profile", "list_assessments", "list_goals",
        "list_inbox", "list_learning", "list_notes", "list_projects", "read_inbox", "record_assessment", "search",
        "update_learning", "update_note", "update_project", "update_task", "update_topic", "undo_change", "upsert_goal",
        "get_schedule", "add_event", "update_event", "delete_event", "sync_calendar",
        "get_project_map", "set_project_map", "update_map_node", "set_map_focus",
        "visual_formats", "save_visual", "get_visuals", "delete_visual",
        "list_published_courses", "get_published_course", "get_course_lesson", "get_course_visuals", "get_course_revision_anchor", "get_course_activity",
      ].sort(),
    );
    expect(client.getInstructions()).toMatch(/get_overview/);
  });

  it("sends a slim tool list (no per-tool boilerplate)", async () => {
    const { client } = await connect();
    const json = JSON.stringify((await client.listTools()).tools);
    expect(json).not.toContain("$schema");
    expect(json).not.toContain("taskSupport");
    expect(json).not.toContain("kebab-case id");
    expect(client.getInstructions()).toMatch(/kebab-case/);
  });
});

describe("remote profile", () => {
  it("lists only the allow-list: no deletes, undo, skill or inbox tools", async () => {
    const store = new Store({ dataDir: tempDataDir(), agent: "remote-chatgpt", now: NOW });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    clients.push(client);
    await createServer(store, { profile: "remote" }).connect(a);
    await client.connect(b);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...REMOTE_TOOLS].sort());
    for (const bad of ["delete_task", "delete_event", "delete_visual", "undo_change", "adjust_skill_level", "record_assessment", "read_inbox", "set_project_map"]) {
      expect(names).not.toContain(bad);
    }
    expect(client.getInstructions()).toMatch(/connected remotely/);
    for (const bad of ["create_course", "create_roadmap", "publish_course", "restore_course"]) expect(names).not.toContain(bad);
    expect(client.getInstructions()).toMatch(/Do not substitute a Learning Map/);
    for (const name of ["create_course", "create_roadmap"]) {
      const denied = await client.callTool({name,arguments:{id:"wrong-route",title:"Wrong route",phases:["unit"]}});
      expect(denied.isError).toBe(true);
    }
    expect(store.listLearning().some(l=>l.id==="wrong-route")).toBe(false);
    const payload = (await client.callTool({name:"classroom_format", arguments:{}})).content as {text:string}[];
    const {example} = JSON.parse(payload[0]!.text);
    const receipt = await client.callTool({name:"submit_course_draft", arguments:{request_id:"remote-draft-path",bundle:example}});
    expect(receipt.isError).not.toBe(true);
    expect(JSON.stringify(receipt.content)).toContain("staged");
    const published = await client.callTool({name:"list_published_courses",arguments:{}});
    expect(published.content).toEqual([{type:"text",text:"[]"}]);

    // a blocked tool can't be called either
    const res = await client.callTool({ name: "delete_task", arguments: { project: "weather-app", task: "t-001" } });
    expect(res.isError).toBe(true);
    expect(store.getProject("weather-app").tasks.some((t) => t.id === "t-001")).toBe(true);

    // an allowed write is logged under the remote agent
    await client.callTool({ name: "add_task", arguments: { project: "weather-app", title: "From the phone" } });
    expect(store.listActivity()[0]!.agent).toBe("remote-chatgpt");
  });
});

describe("visuals", () => {
  it("guides the AI to the format, saves, lists and reports precise errors", async () => {
    const { call } = await connect();
    const guide = await call("visual_formats", {});
    expect(Object.keys(guide.types)).toEqual(["state", "gantt", "chart", "grid", "tree", "plot", "lesson", "html", "scene", "iso"]);
    const { example } = await call("visual_formats", { type: "chart" });

    const saved = await call("save_visual", { learning: "kubernetes", topic: "pods", ...example });
    expect(saved).toMatchObject({ saved: "learning/kubernetes/visuals/elbow-method", type: "chart", topic: "pods", steps: 2 });
    expect((await call("get_visuals", { learning: "kubernetes" })).map((v: { id: string }) => v.id)).toEqual(["elbow-method"]);
    expect((await call("get_visuals", { learning: "kubernetes", id: "elbow-method" })).author).toBe("claude-code");

    const bad = await call("save_visual", { learning: "kubernetes", title: "x", type: "chart", data: { kind: "line", series: [] } });
    expect(bad.error).toMatch(/VALIDATION/);

    expect(await call("delete_visual", { learning: "kubernetes", id: "elbow-method" })).toEqual({ deleted: "elbow-method" });

    const lesson = await call("visual_formats", { type: "lesson" });
    expect(lesson.sims).toBeDefined();
    const savedLesson = await call("save_visual", { learning: "kubernetes", topic: "pods", ...lesson.example });
    expect(savedLesson).toMatchObject({ type: "lesson", topic: "pods" });
  });
});

describe("overview", () => {
  it("gives a compact picture of everything", async () => {
    const { call } = await connect();
    const o = await call("get_overview");
    expect(o.today).toBe("2026-11-23");
    expect(o.projects[0]).toMatchObject({ id: "weather-app", progress: 25, tasks: { todo: 1, doing: 1, review: 1, done: 1 } });
    expect(o.review_queue.top[0]).toMatchObject({ ref: "learning/kubernetes#deployments", reasons: ["stale", "weak"] });
    expect(o.skills).toHaveLength(9);
    expect(o.data_problems).toBe(0);
    expect(o.quizzes_open).toEqual([
      { id: "2026-11-23-kubernetes-deployments", title: "Kubernetes Deployments", questions: 4, author: "claude-code" },
    ]);
    // sample tasks are due in early 2026 → all overdue
    expect(o.tasks_due.every((t: { overdue: boolean }) => t.overdue)).toBe(true);
  });

  it("searches across entities", async () => {
    const { call } = await connect();
    const r = await call("search", { query: "dashboard" });
    expect(r.hits.map((h: { ref: string }) => h.ref)).toContain("projects/weather-app");
  });
});

describe("SPEC example: Kubernetes roadmap for Full-Stack Developer", () => {
  it("works end to end", async () => {
    const { call } = await connect("chatgpt");

    // 1. read related context
    expect((await call("list_goals"))[0].id).toBe("full-stack-developer");

    // 2–3. create the plan
    const roadmap = await call("create_roadmap", {
      id: "k8s-security",
      title: "Kubernetes Security",
      goal: "full-stack-developer",
      phases: ["architecture", "workloads", "access-control", "network", "runtime"],
      topics: [
        { id: "control-plane", title: "Control plane", skills: ["kubernetes-ops"] },
        { id: "pod-security", title: "Pod Security Standards", phase: "workloads", depends_on: ["control-plane"], skills: ["kubernetes-ops", "containers"] },
        { id: "rbac", title: "RBAC", phase: "access-control", depends_on: ["control-plane"], skills: ["kubernetes-ops", "identity-access-management"] },
        { id: "netpol", title: "Network Policies", phase: "network", skills: ["kubernetes-ops", "network-security"] },
        { id: "falco", title: "Runtime detection with Falco", phase: "runtime", skills: ["kubernetes-ops", "web-apis"] },
      ],
    });
    expect(roadmap).toMatchObject({ id: "k8s-security", topics: 5, progress: 0 });

    // 5. learn a topic → record evidence → progress + level update
    await call("update_topic", { learning: "k8s-security", topic: "control-plane", status: "understood" });
    const a = await call("record_assessment", {
      title: "Quiz: RBAC",
      source: "ai-quiz",
      skills: { "kubernetes-ops": 0.5, "identity-access-management": 0.5 },
      score: 85,
      difficulty: "medium",
      topic_refs: ["learning/k8s-security#rbac"],
      body: "Q1 ... A1 ... Analysis: solid on Roles vs ClusterRoles.",
    });
    expect(a.id).toBe("2026-11-23-quiz-rbac");

    const l = await call("get_learning", { id: "k8s-security" });
    expect(l.progress).toBe(20);
    expect(l.topics.find((t: { id: string }) => t.id === "rbac")).toMatchObject({ status: "learning", last_score: 85 });

    const domain = await call("get_skill_profile", { domain: "security" });
    expect(domain.skills.find((s: { id: string }) => s.id === "identity-access-management").level).toBe(60); // 85 × 0.7

    // goal progress now includes the new roadmap
    expect((await call("list_goals"))[0].progress).toBeGreaterThan(0);

    // every change is attributed
    const activity = await call("get_activity");
    expect(activity.map((e: { agent: string }) => e.agent)).toEqual(["chatgpt", "chatgpt", "chatgpt"]);
  });
});

describe("projects & tasks", () => {
  it("creates, updates and deletes tasks", async () => {
    const { call } = await connect();
    const p = await call("create_project", { id: "ctf-team", title: "CTF Team", tasks: [{ title: "Register" }] });
    expect(p).toMatchObject({ id: "ctf-team", progress: 0 });
    const t = await call("add_task", { project: "ctf-team", title: "Practice web", priority: "high", due: "2026-11-25" });
    expect(t.id).toBe("t-002");
    expect((await call("update_task", { project: "ctf-team", task: "t-001", status: "done" })).done_at).toBe("2026-11-23");
    expect((await call("get_project", { id: "ctf-team" })).progress).toBe(50);
    await call("delete_task", { project: "ctf-team", task: "t-002" });
    expect((await call("get_project", { id: "ctf-team" })).tasks).toHaveLength(1);
    expect((await call("update_project", { id: "ctf-team", phase: "build" })).phase).toBe("build");
  });

  it("returns readable errors the AI can fix", async () => {
    const { call } = await connect();
    expect(await call("get_project", { id: "nope" })).toEqual({ error: expect.stringMatching(/^\[NOT_FOUND\]/) });
    expect(await call("add_task", { project: "weather-app", title: "x", phase: "deploy" })).toEqual({
      error: expect.stringMatching(/^\[VALIDATION\].*phases are/),
    });
  });
});

describe("courses", () => {
  it("creates a course with exams and shows the next exam", async () => {
    const { call } = await connect();
    await call("create_course", {
      id: "computer-networks",
      title: "Computer Networks",
      phases: ["layers"],
      term: "2/2026",
      exams: [{ id: "final", title: "Final", date: "2027-01-10", weight: 40 }],
      topics: [{ id: "osi", title: "OSI model", skills: ["networking-fundamentals"] }],
    });
    const list = await call("list_learning");
    expect(list.find((l: { id: string }) => l.id === "computer-networks")).toMatchObject({
      type: "course",
      next_exam: { title: "Final", date: "2027-01-10" },
    });
  });
});

describe("honest skill levels", () => {
  it("rejects an increase without evidence, accepts a decrease", async () => {
    const { call } = await connect();
    expect(await call("adjust_skill_level", { skill: "kubernetes-ops", delta: 10, reason: "User seems confident overall" })).toEqual({
      error: expect.stringMatching(/^\[RULE\].*evidence/),
    });
    const s = await call("adjust_skill_level", { skill: "kubernetes-ops", delta: -5, reason: "Mixed up Deployments and ReplicaSets" });
    expect(s).toMatchObject({ level: 52, adjustment: -5 });
  });

  it("builds quiz context with known weaknesses", async () => {
    const { call } = await connect();
    await call("adjust_skill_level", { skill: "kubernetes-ops", delta: -5, reason: "Mixed up Deployments and ReplicaSets" });
    const ctx = await call("generate_quiz_context", { topic_ref: "learning/kubernetes#deployments" });
    expect(ctx.topic).toMatchObject({ id: "deployments", review: ["stale", "weak"] });
    expect(ctx.skills[0].known_weaknesses).toEqual(["Mixed up Deployments and ReplicaSets"]);
    expect(ctx.recent_assessments).toHaveLength(1);
  });
});

describe("web quizzes", () => {
  it("creates a quiz and lists it", async () => {
    const { call } = await connect();
    const q = await call("create_quiz", {
      title: "RBAC basics",
      skills: { "kubernetes-ops": 0.5, "identity-access-management": 0.5 },
      difficulty: "medium",
      topic_refs: ["learning/kubernetes#rbac"],
      questions: [{ q: "Namespace-scoped permission object?", choices: ["Role", "ClusterRole"], answer: 0, explain: "Role is namespaced." }],
    });
    expect(q).toEqual({ id: "2026-11-23-rbac-basics", title: "RBAC basics", questions: 1, status: "open" });
    const list = await call("list_quizzes");
    expect(list.map((x: { id: string }) => x.id)).toContain("2026-11-23-rbac-basics");
  });

  it("accepts select-all and typed questions through the tool schema", async () => {
    const { call } = await connect();
    const q = await call("create_quiz", {
      title: "Mixed",
      skills: { python: 1 },
      difficulty: "easy",
      questions: [
        { type: "multi", q: "Falsy values?", choices: ["0", "[]", "'a'"], answers: [0, 1] },
        { type: "short", q: "len('abc')?", accept: ["3"] },
        { q: "Old style", choices: ["a", "b"], answer: 1 },
      ],
    });
    expect(q).toMatchObject({ title: "Mixed", questions: 3, status: "open" });
  });

  it("rejects an answer index outside the choices", async () => {
    const { call } = await connect();
    const r = await call("create_quiz", {
      title: "Bad",
      skills: { python: 1 },
      difficulty: "easy",
      questions: [{ q: "?", choices: ["a", "b"], answer: 5 }],
    });
    expect(r.error).toMatch(/^\[VALIDATION\][\s\S]*answer/);
  });
});

describe("inbox, notes, review, undo", () => {
  it("reads inbox files", async () => {
    const { call, store } = await connect();
    writeFileSync(join(store.dataDir, "inbox", "lab-01.md"), "# Lab 1\nFind the beacon.");
    expect((await call("list_inbox")).map((f: { name: string }) => f.name)).toEqual(["lab-01.md"]);
    expect((await call("read_inbox", { name: "lab-01.md" })).content).toMatch(/beacon/);
  });

  it("creates notes and lists the review queue", async () => {
    const { call } = await connect();
    await call("create_note", { id: "k8s-decision", title: "Use kind locally", type: "decision", body: "Because [[kubernetes]]" });
    expect((await call("list_notes", { type: "decision" })).map((n: { id: string }) => n.id)).toContain("k8s-decision");
    expect((await call("get_review_queue"))[0]).toMatchObject({ ref: "learning/kubernetes#deployments", days_since_review: 22 });
  });

  it("undoes a change", async () => {
    const { call } = await connect();
    await call("add_task", { project: "weather-app", title: "Oops" });
    const [last] = await call("get_activity", { limit: 1 });
    await call("undo_change", { id: last.id });
    expect((await call("get_project", { id: "weather-app" })).tasks).toHaveLength(4);
  });
});

describe("system map", () => {
  it("lets an AI draw the system, move 'you are here' and stay honest", async () => {
    const { call } = await connect("claude-code");
    expect(await call("get_project_map", { project: "weather-app" })).toMatchObject({ map: null });
    const m = await call("set_project_map", {
      project: "weather-app",
      lanes: ["input", "core"],
      nodes: [
        { id: "collector", label: "Log collector", lane: "input", tasks: ["t-001"] },
        { id: "engine", label: "Detection engine", lane: "core", tasks: ["t-002", "t-003"] },
      ],
      edges: [{ from: "collector", to: "engine", label: "events" }],
      focus: "engine",
    });
    expect(m.summary).toMatchObject({ parts: 2, done: 1, building: 1, focus: { id: "engine", label: "Detection engine" } });
    expect(m.nodes[1]).toMatchObject({ status: "building", progress: 0 });

    expect((await call("update_map_node", { project: "weather-app", node: "engine", status: "done" })).error).toMatch(/RULE.*t-002, t-003/);
    const added = await call("update_map_node", { project: "weather-app", node: "alerts", label: "Alerts", lane: "core" });
    expect(added.nodes.map((n: { id: string }) => n.id)).toEqual(["collector", "engine", "alerts"]);
    expect((await call("set_map_focus", { project: "weather-app", node: "alerts" })).focus).toBe("alerts");
  });
});

describe("schedule", () => {
  it("plans a time block and shows it with classes, dues and Google events", async () => {
    const google = {
      status: () => ({ client: true, connected: true, calendar_id: "c", last_sync: null, last_error: null }),
      sync: async () => ({ calendar_id: "c", pulled: 0, pushed: 1, removed: 0, last_sync: "x" }),
      external: async () => [
        { key: "google:primary/1", kind: "google" as const, title: "Dentist", date: "2026-11-30", start: "08:00", end: "09:00", ref: null },
      ],
    };
    const { call, store } = await connect("codex", { google });
    const ev = await call("add_event", { title: "Study pods", date: "2026-11-30", start: "14:00", end: "16:00", links: ["learning/kubernetes"] });
    expect(ev).toMatchObject({ id: "2026-11-30-study-pods" });
    expect(store.listActivity()[0]).toMatchObject({ agent: "codex", entity: "schedule/events" });

    const week = await call("get_schedule", { from: "2026-11-30", to: "2026-12-01" });
    expect(week.map((i: { kind: string; title: string }) => `${i.kind}:${i.title}`)).toEqual([
      "google:Dentist", "class:Operating Systems", "event:Study pods", "assignment:Process scheduling lab",
    ]);
    expect(await call("update_event", { id: ev.id, start: null, end: null })).toMatchObject({ start: null });
    expect(await call("add_event", { title: "x", date: "2026-11-30", start: "10:00" })).toMatchObject({ error: expect.stringMatching(/VALIDATION/) });
    expect(await call("sync_calendar")).toMatchObject({ pushed: 1 });
    await call("delete_event", { id: ev.id });
    expect(store.listEvents()).toEqual([]);
  });

  it("explains how to connect when Google is not connected", async () => {
    const { call } = await connect();
    expect((await call("sync_calendar")).error).toMatch(/not connected/);
  });
});

describe("stdio process", () => {
  it("runs with plain `node src/main.ts` like an MCP client launches it", async () => {
    const dataDir = tempDataDir();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve(import.meta.dirname, "../src/main.ts"), "--agent", "stdio-test", "--data", dataDir],
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "0" });
    await client.connect(transport);
    clients.push(client);
    const res = (await client.callTool({ name: "add_task", arguments: { project: "weather-app", title: "From stdio" } })) as {
      content: { text: string }[];
    };
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ id: "t-005", title: "From stdio" });
    const store = new Store({ dataDir, agent: "check" });
    expect(store.listActivity()[0]).toMatchObject({ agent: "stdio-test" });
  }, 20_000);
});

it("classroom profile stages an inert draft and cannot invoke legacy live writers", async () => {
  const { client, call, store } = await connect("classroom-synthetic-test", { profile: "classroom" });
  expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["classroom_format", "get_draft_receipt", "get_draft_status", "submit_course_draft", "validate_course_visual"]);
  const format = await call("classroom_format");
  const first = await call("submit_course_draft", { request_id: "synthetic-01", bundle: format.example });
  expect(first).toMatchObject({ ok: true, status: "staged" });
  expect(await call("submit_course_draft", { request_id: "synthetic-01", bundle: format.example })).toEqual(first);
  expect(await call("get_draft_receipt", { request_id: "synthetic-01" })).toEqual(first);
  for (const name of ["create_course", "create_quiz", "save_visual", "get_overview", "publish_course", "undo_change"]) {
    expect((await client.callTool({ name, arguments: {} })).isError).toBe(true);
  }
  expect(store.listLearning().some((item) => item.id === format.example.course_id)).toBe(false);
});

it("reports draft execution via stdio and recovers the same receipt after reconnecting", async () => {
  const dataDir = tempDataDir();
  const args = [resolve(import.meta.dirname, "../src/main.ts"), "--profile", "classroom", "--data", dataDir];
  const start = async () => {
    const client = new Client({ name: "isolated-draft-stdio", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args, stderr: "pipe" }));
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}, messages?: string[]) => {
    const result = (await client.callTool({ name, arguments: args }, undefined, messages ? {
      onprogress: ({ message }) => { if (message) messages.push(message); },
    } : undefined)) as { content: { text: string }[]; isError?: boolean };
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0]!.text);
  };
  const first = await start();
  const request_id = "synthetic-stdio-01";
  expect(await call(first, "get_draft_status", { request_id })).toEqual({ request_id, status: "unknown" });
  const { example } = await call(first, "classroom_format");
  const incomplete = structuredClone(example);
  delete incomplete.lessons[0].guidance;
  expect(await call(first,"submit_course_draft",{request_id,bundle:incomplete})).toMatchObject({ok:false,issues:[{rule:"lesson-guidance-required",fix:expect.any(String)}]});
  expect(await call(first, "get_draft_status", { request_id })).toEqual({ request_id, status: "unknown" });
  const messages: string[] = [];
  const receipt = await call(first, "submit_course_draft", { request_id, bundle: example }, messages);
  expect(messages).toEqual(["running"]);
  expect(receipt).toMatchObject({ ok: true, status: "staged" });
  await first.close();
  const again = await start();
  expect(await call(again, "get_draft_status", { request_id })).toEqual({ request_id, status: "staged", receipt });
  expect(await call(again, "submit_course_draft", { request_id, bundle: example })).toEqual(receipt);
  expect(await call(again, "submit_course_draft", { request_id, bundle: { ...example, title: "Different" } })).toMatchObject({
    ok: false, issues: [{ code: "REQUEST_CONFLICT" }],
  });
  expect(await call(again, "submit_course_draft", { request_id: "synthetic-rejected", bundle: {} })).toMatchObject({ ok: false });
  expect(await call(again, "get_draft_status", { request_id: "synthetic-rejected" })).toEqual({
    request_id: "synthetic-rejected", status: "unknown",
  });
}, 20_000);

describe("published classroom read model", () => {
  it("makes current courses discoverable, scopes reads, and does not return drafts or answers", async () => {
    const { call, store, client } = await connect("remote-chatgpt", {profile:"remote"});
    const db = new ClassroomStore(store.dataDir);
    const format=await call("classroom_format",{include_schema:true});
    expect(format.schema.properties).toHaveProperty("lessons");
    const sample=format.example;
    sample.title="Imported networking test course";
    const lesson=sample.lessons[0]!;
    lesson.questions[0].model_answer="SECRET-CLASSROOM-ANSWER";
    lesson.questions[0].rubric=["SECRET-CLASSROOM-RUBRIC"];
    lesson.blocks.push({type:"visual",fallback:"Worked example",visual:{id:"native-visual",title:"Native visual",type:"lesson",data:{blocks:[{
      kind:"check",q:"Explain the example",a:"SECRET-INLINE-CHECK"
    }]}}});
    const first=db.submit({request_id:"read-classroom-first",bundle:sample});
    expect(first.ok).toBe(true);
    if(!first.ok)throw Error(JSON.stringify(first));
    expect(await call("list_published_courses")).toEqual([]);
    expect(await call("get_published_course",{course_id:sample.course_id})).toMatchObject({ok:false,error:{code:"NOT_FOUND",retryable:false}});
    db.publish(first.revision_id);
    const next=db.submit({request_id:"read-classroom-pending",base_revision:first.revision_id,bundle:{...sample,title:"PRIVATE-PENDING-DRAFT"}});
    if(!next.ok)throw Error(JSON.stringify(next));
    const [overview,search,list,course,legacyAlias,visuals,section,visual,anchor]=await Promise.all([
      call("get_overview"),call("search",{query:"networking test"}),call("list_learning"),
      call("get_published_course",{course_id:sample.course_id}),
      call("get_learning",{id:sample.course_id}),
      call("get_visuals",{learning:sample.course_id}),
      call("get_course_lesson",{course_id:sample.course_id,lesson_id:lesson.id,section:"check",limit:1}),
      call("get_course_visuals",{course_id:sample.course_id,lesson_id:lesson.id,visual_id:"native-visual"}),
      call("get_course_revision_anchor",{course_id:sample.course_id})
    ]);
    expect(overview.classroom).toMatchObject({published_count:1,courses:[{course_id:sample.course_id,revision_id:first.revision_id}]});
    expect(search.hits).toContainEqual(expect.objectContaining({ref:"courses/"+sample.course_id}));
    expect(list).toContainEqual(expect.objectContaining({id:sample.course_id,kind:"classroom",progress:null}));
    expect(legacyAlias).toEqual(course);
    expect(course.lessons).toHaveLength(1);
    expect(visuals).toContainEqual(expect.objectContaining({lesson_id:lesson.id,id:"native-visual"}));
    expect(section.entries[0]).toMatchObject({type:"explain",prompt:lesson.questions[0].prompt});
    expect(visual.visual.data.blocks[0]).toEqual({kind:"check",q:"Explain the example"});
    expect(anchor).toEqual({course_id:sample.course_id,published_revision_id:first.revision_id,base_revision:next.revision_id,pending_draft:true});
    expect(JSON.stringify([overview,search,list,course,legacyAlias,visuals,section,visual,anchor])).not.toMatch(/SECRET-|PRIVATE-PENDING-DRAFT/);
    expect((await call("get_course_activity",{course_id:sample.course_id})).events).toEqual([
      expect.objectContaining({action:"publish",revision_id:first.revision_id})
    ]);
    expect(await call("get_published_course",{course_id:sample.course_id,revision_id:next.revision_id})).toMatchObject({ok:false,error:{code:"CONFLICT"}});
    expect((await client.listTools()).tools.map(t=>t.name)).not.toContain("publish_course");
  });
});

it("advertises and validates cross-subject scenes without creating a draft", async () => {
  for (const profile of ["remote","classroom"] as const) {
    const { call, store } = await connect("scene-test", {profile});
    const format = await call("classroom_format", {include_scene_schema:true});
    expect(format.scene_schema).toMatchObject({type:"object",additionalProperties:false});
    const scene = format.scene_example.data;
    expect(await call("validate_course_visual",{scene})).toEqual({ok:true,scene_version:1});
    expect(await call("validate_course_visual",{scene:{...scene,tracks:[{...scene.tracks[0],entity:"missing"}]}}))
      .toMatchObject({ok:false,issues:[{path:"tracks.0.entity"}]});
    expect(new ClassroomStore(store.dataDir).listDrafts()).toEqual([]);
    expect(await call("validate_course_visual",{scene:{...scene,tracks:[]}}))
      .toMatchObject({ok:false,issues:[{rule:"classroom-visual-motion",fix:expect.any(String)}]});
    expect(format.example.lessons[0].blocks[1].visual).toEqual(format.scene_example);
    expect(await call("submit_course_draft",{request_id:"motion-fixture",bundle:format.example})).toMatchObject({ok:true,status:"staged"});
    expect(new ClassroomStore(store.dataDir).listPublished()).toEqual([]);
  }
});

it("exposes compact ISO authoring without adding a remote tool or Classroom v1 type", async () => {
  const { client, call, store } = await connect("iso-preview-test", {profile:"remote"});
  const tools=(await client.listTools()).tools;
  expect(tools.map(t=>t.name).sort()).toEqual([...REMOTE_TOOLS].sort());
  expect(JSON.stringify(tools)).not.toContain("load-balancer");
  const generic=await call("visual_formats");
  expect(generic.types.iso).toMatch(/Isometric/);
  const menu=await call("visual_formats",{type:"iso"});
  expect(menu.packs).toEqual(["network","physics"]);
  expect(menu.components).toBeUndefined();
  const f=await call("visual_formats",{type:"iso",pack:"network"});
  expect(f).toMatchObject({availability:"ready",example:{type:"iso",data:{pack:"network"}}});
  for (const spec of [f,await call("visual_formats",{type:"iso",pack:"physics"}),(await call("classroom_format",{iso_pack:"network"})).iso]) {
    expect(spec.rules).toContainEqual(expect.stringMatching(/projected overlap.*at least one clear view/i));
    expect(spec.rules).toContainEqual(expect.stringMatching(/one meaningful event per step/i));
  }
  expect(f.examples).toBeUndefined();
  expect(f.components.map((c:{component:string})=>c.component)).not.toContain("lamp");
  expect(f.components.find((c:{component:string})=>c.component==="client").anchors).toEqual({out:"out"});
  expect((await call("visual_formats",{type:"iso",pack:"biology"})).issue?.fix).toMatch(/network or physics/);
  const before=store.listActivity().length;
  expect((await call("save_visual",{learning:"unused-iso-learning",...f.example})).error).toMatch(/NOT_FOUND/);
  const {example}=await call("classroom_format");
  example.lessons[0]!.blocks.push({type:"visual",visual:{id:"iso-demo",...f.example},fallback:"Text fallback."});
  example.schema_version=1;
  delete example.lessons[0].guidance;
  expect(await call("submit_course_draft",{request_id:"iso-frozen-v1",bundle:example})).toMatchObject({ok:false,issues:expect.arrayContaining([expect.objectContaining({rule:"classroom-version"})])});
  expect(store.listActivity().length).toBe(before);
  expect(new ClassroomStore(store.dataDir).listDrafts()).toHaveLength(0);
});

it("authors ISO through only format output and stores a safe undoable visual",async()=>{
  const { call, store }=await connect("remote-iso",{profile:"remote"});
  const course=store.listLearning()[0]!;
  expect(course).toBeDefined();
  const before=store.listActivity().length;
  for(const pack of ["network","physics"]){
    const f=await call("visual_formats",{type:"iso",pack});
    expect(f.availability).toBe("ready");
    const scene={...f.example,id:"test-iso-"+pack};
    const bad=structuredClone(scene);
    bad.data.connections[0].from.anchor="wrong-port";
    const reject=await call("save_visual",{learning:course.id,...bad});
    expect(reject.error).toMatch(/anchors-exist/);
    expect(reject.error).toMatch(/data.connections.0.from/);
    const saved=await call("save_visual",{learning:course.id,...scene});
    expect(saved).toMatchObject({type:"iso"});
    expect(await call("get_visuals",{learning:course.id,id:scene.id})).toMatchObject({type:"iso",data:{pack}});
  }
  const format=await call("visual_formats",{type:"iso",pack:"network"});
  const cache=structuredClone(format.example);
  cache.id="test-iso-cache";cache.title="How a cached lookup reaches a cache";
  const target=cache.data.objects.at(-1);
  const catalogCache=format.components.find((part:{component:string})=>part.component==="cache");
  expect(catalogCache.anchors).toHaveProperty("in");
  target.component=catalogCache.component;target.label="Cache";
  cache.steps[1].text="The balancer routes the lookup to the cache.";
  expect(await call("save_visual",{learning:course.id,...cache})).toMatchObject({type:"iso",title:cache.title});
  expect(store.listActivity().length).toBe(before+3);
  const mismatch=await call("save_visual",{learning:course.id,id:"test-iso-network",title:"Accidental overwrite",type:"html",data:{html:"<p>no</p>"}});
  expect(mismatch.error).toMatch(/different type|retain its existing type/i);
  const latest=store.listActivity()[0]!;
  store.undo(latest.id);
  expect(()=>store.getVisual(course.id,"test-iso-cache")).toThrow(/not found/i);
  expect(store.getVisual(course.id,"test-iso-network").type).toBe("iso");
});

it("validates legacy ISO, preserves v2 imports, and rejects it for new MCP authoring",async()=>{
  const {client,call,store}=await connect("remote-iso-course",{profile:"remote"});
  const authoring=await call("classroom_format",{iso_pack:"physics"});
  expect(authoring.supported_versions).toEqual([1,2]);
  const bundle={...authoring.example, schema_version:2};
  bundle.lessons[0].blocks.push({type:"visual",fallback:"The switch opens the circuit.",visual:{id:"circuit",...authoring.iso.example}});
  const malformed=structuredClone(bundle);
  malformed.lessons[0].blocks.at(-1).visual.data.objects[0].at[0]=.25;
  expect(await call("submit_course_draft",{request_id:"bad-iso-v2",bundle:malformed})).toMatchObject({ok:false,issues:expect.arrayContaining([expect.objectContaining({rule:"grid-aligned",fix:expect.any(String)})])});
  const v1={...bundle,schema_version:1};
  expect(await call("submit_course_draft",{request_id:"iso-not-v1",bundle:v1})).toMatchObject({ok:false});
  expect(await call("submit_course_draft",{request_id:"valid-iso-v2",bundle}))
    .toMatchObject({ok:false,issues:[{rule:"classroom-visual-3d"}]});
  expect(await call("list_published_courses")).toEqual([]);
  expect((await client.listTools()).tools.map(t=>t.name)).not.toContain("publish_course");
  const db=new ClassroomStore(store.dataDir);
  expect(db.listDrafts()).toHaveLength(0);
  const restored=db.submit({request_id:"historic-iso-import",bundle});
  if(!restored.ok) throw Error(JSON.stringify(restored));
  expect(db.getRevision(restored.revision_id)?.bundle).toMatchObject({schema_version:2});
});

it("teaches fresh MCP clients the enforced draft contract and returns actionable repairs", async () => {
  for (const profile of ["classroom", "local", "remote"] as const) {
    const {client, call, store} = await connect("fresh-course-author", {profile});
    const tools = (await client.listTools()).tools;
    expect(tools.find(t => t.name === "submit_course_draft")?.description).toMatch(/classroom_format.*v2/i);
    expect(tools.map(t => t.name)).not.toContain("publish_course");
    const format = await call("classroom_format");
    expect(format.authoring_version).toBe(2);
    expect(format.example).toMatchObject({schema_version:2, lessons:[{guidance:{question:expect.any(String), takeaways:[expect.any(String)]}}]});
    const broken = structuredClone(format.example);
    delete broken.lessons[0].guidance;
    const db = new ClassroomStore(store.dataDir);
    const request_id = "fresh-course-01";
    expect(await call("submit_course_draft", {request_id, bundle:broken})).toMatchObject({ok:false,issues:[
      {path:"bundle.lessons.0.guidance",rule:"lesson-guidance-required",message:expect.stringContaining(broken.lessons[0].id),fix:expect.stringContaining("takeaways")},
    ]});
    expect(await call("get_draft_status", {request_id})).toMatchObject({status:"unknown"});
    expect(db.listDrafts()).toEqual([]);
    const invalid = structuredClone(format.example);
    invalid.lessons[0].guidance.takeaways = [];
    expect(await call("submit_course_draft",{request_id,bundle:invalid})).toMatchObject({ok:false,issues:[{path:"bundle.lessons.0.guidance.takeaways",rule:"lesson-guidance-format",fix:expect.any(String)}]});
    const legacy = {...broken, schema_version:1};
    expect(await call("submit_course_draft", {request_id, bundle:legacy})).toMatchObject({ok:false,issues:[
      {path:"bundle.schema_version",rule:"authoring-version",fix:expect.stringContaining("2")},
    ]});
    const receipt = await call("submit_course_draft", {request_id, bundle:format.example});
    expect(receipt).toMatchObject({ok:true,status:"staged"});
    expect(await call("submit_course_draft", {request_id, bundle:format.example})).toEqual(receipt);
    expect(db.getRevision(receipt.revision_id)?.bundle.lessons[0]?.guidance).toEqual(format.example.lessons[0].guidance);
    expect(db.listPublished()).toEqual([]);

    const revised = structuredClone(format.example);
    const opening = revised.lessons[0].blocks[0];
    revised.lessons[0].blocks = [{type:"visual", fallback:"A comparison.", visual:{type:"lesson", id:"comparison", title:"Comparison", data:{blocks:[{kind:"text",md:"Compare the two cases."}]}}}, opening];
    expect(await call("submit_course_draft", {request_id:"fresh-course-02",base_revision:receipt.revision_id,bundle:revised})).toMatchObject({ok:false,issues:[
      {path:"bundle.lessons.0.blocks.0",rule:"lesson-text-first",fix:expect.stringContaining("text")},
    ]});
  }
});

it.each(["local", "remote", "classroom"] as const)(
  "%s requires a teaching visual and a Check question in each new MCP lesson",
  async (profile) => {
    const {client, call, store}=await connect("course-quality", {profile});
    const format=await call("classroom_format");
    const complete=structuredClone(format.example.lessons[0]);
    const tickTree={type:"visual", fallback:"Four equal intervals connect the 100 and 300 mL marks.",
      visual:{type:"tree",id:"tick-tree",title:"Tick marks",data:{root:{id:"mark-100",label:"100 mL",
        children:[{id:"mark-150",label:"150 mL"}]}}}};
    const prose={type:"visual",fallback:"Text-only material",
      visual:{type:"lesson",id:"prose-wrapper",title:"Read the text",data:{blocks:[{kind:"text",md:"Count each interval."},
        {kind:"check",q:"Result?",a:"50 mL"}]}}};
    const weak={...structuredClone(complete),id:"second-lesson",title:"Read the lower mark",
      blocks:[complete.blocks[0]],questions:[],
      labs:[{...format.lab_authoring.example, visuals:[{...format.lab_authoring.step_visual_example}]}]};
    const course={...format.example,lessons:[complete,weak]};
    const request_id="missing-learn-check-01";
    expect(await call("submit_course_draft",{request_id,bundle:course})).toMatchObject({ok:false,issues:[
      {path:"bundle.lessons.1.blocks",rule:"lesson-learn-visual-required",fix:expect.any(String)},
      {path:"bundle.lessons.1.questions",rule:"lesson-check-question-required",fix:expect.any(String)},
    ]});
    const db=new ClassroomStore(store.dataDir);
    expect(db.listDrafts()).toEqual([]);
    expect(await call("get_draft_status",{request_id})).toMatchObject({status:"unknown"});
    weak.questions=structuredClone(complete.questions);
    expect(await call("submit_course_draft",{request_id,bundle:course})).toMatchObject({ok:false,issues:[
      {path:"bundle.lessons.1.blocks",rule:"lesson-learn-visual-required"},
    ]});
    for (const invalid of [tickTree,prose]) {
      weak.blocks[1]=invalid;
      expect(await call("submit_course_draft", {request_id, bundle:course})).toMatchObject({ok:false,issues:[
        {path:"bundle.lessons.1.blocks.1.visual",rule:"classroom-visual-3d",fix:expect.stringContaining("include_scene_schema")},
      ]});
    }
    weak.blocks[1] = complete.blocks[1];
    const good=await call("submit_course_draft",{request_id,bundle:course});
    expect(good).toMatchObject({ok:true,status:"staged"});
    expect(db.listDrafts()).toHaveLength(1);
    expect(db.getRevision(good.revision_id)?.bundle.lessons[1]?.questions[0]?.type).toBe("explain");

    expect(format.authoring_rules).toMatchObject({min_learn_visuals:1,min_check_questions:1});
    expect(format.example.lessons[0].blocks).toEqual(expect.arrayContaining([expect.objectContaining({type:"visual"})]));
    expect((await client.listTools()).tools.find(t=>t.name==="submit_course_draft")?.description).toMatch(/Learn visual and Check question/);
  },
);

it("guides authors to the known receipt for an unpublished revision without exposing a private lookup",async()=>{
  const {client,call,store}=await connect("revise-unpublished-draft",{profile:"remote"});
  const format=await call("classroom_format");
  const request_id="private-first-submission";
  const first=await call("submit_course_draft",{request_id,bundle:format.example});
  expect(first).toMatchObject({ok:true,status:"staged"});
  expect(await call("get_course_revision_anchor",{course_id:format.example.course_id})).toEqual(
    await call("get_course_revision_anchor",{course_id:"missing-course"}),
  );
  expect(await call("get_course_revision_anchor",{course_id:format.example.course_id})).toMatchObject(
    {ok:false,error:{code:"NOT_FOUND",message:expect.stringMatching(/published.*get_draft_status/i)}},
  );
  expect(client.getInstructions()).toMatch(/unpublished.*base_revision/s);
  expect(format.submission).toMatch(/published.*unpublished.*get_draft_status/);
  expect(await call("list_published_courses")).toEqual([]);
  const latest=await call("get_draft_status",{request_id});
  expect(latest).toMatchObject({status:"staged",receipt:{revision_id:first.revision_id}});
  const revised={...format.example,title:"Revised measuring jug lesson"};
  const next=await call("submit_course_draft",{request_id:"private-second-submission",base_revision:latest.receipt.revision_id,bundle:revised});
  expect(next).toMatchObject({ok:true,status:"staged"});
  const db=new ClassroomStore(store.dataDir);
  expect(db.getRevision(next.revision_id)?.bundle.title).toBe(revised.title);
  expect(db.listPublished()).toEqual([]);
});

it("keeps sparse historical v2 content and exact receipts readable without accepting sparse revisions through MCP",async()=>{
  const {call,store}=await connect("old-v2-draft",{profile:"remote"});
  const db=new ClassroomStore(store.dataDir);
  const {example}=await call("classroom_format");
  const lesson=example.lessons[0];
  const historical={...example,lessons:[{...lesson,blocks:[lesson.blocks[0]],questions:[]}]};
  const original={request_id:"historic-v2-01",bundle:historical};
  const prior=db.submit(original);
  if(!prior.ok) throw Error(JSON.stringify(prior));
  expect(await call("submit_course_draft",original)).toEqual(prior);
  expect(await call("submit_course_draft",{request_id:"historic-v2-02",base_revision:prior.revision_id,bundle:historical})).toMatchObject({ok:false});
  expect(db.getRevision(prior.revision_id)?.bundle.lessons[0]?.questions).toEqual([]);
  db.publish(prior.revision_id);
  expect(db.getPublished(historical.course_id)?.revision_id).toBe(prior.revision_id);
});

it("preserves legacy published courses, import and receipt recovery under the MCP authoring gate", async () => {
  const {call,store} = await connect("legacy-course-author", {profile:"remote"});
  const format = await call("classroom_format");
  const bundle = {...format.example,schema_version:1};
  delete bundle.lessons[0].guidance;
  const db = new ClassroomStore(store.dataDir);
  const payload = {request_id:"legacy-course-01",bundle};
  const receipt = db.submit(payload);
  if(!receipt.ok) throw Error(JSON.stringify(receipt));
  db.publish(receipt.revision_id);
  expect(db.getPublished(bundle.course_id)?.bundle.schema_version).toBe(1);
  expect(await call("submit_course_draft",payload)).toEqual(receipt);
  expect(await call("submit_course_draft",{...payload,bundle:{...bundle,title:"Different"}})).toMatchObject({ok:false,issues:[{code:"REQUEST_CONFLICT"}]});
  expect(db.listDrafts()).toHaveLength(1);
});


it("requires explicit lab titles for new MCP drafts and advertises a valid lab shape",async()=>{
  const {call,store}=await connect("lab-authoring-rules",{profile:"remote"});
  const {example,lab_authoring}=await call("classroom_format");
  expect(lab_authoring.required).toContain("title");
  expect(lab_authoring.example).toMatchObject({title:expect.any(String),steps:[expect.any(String)],expected:expect.any(String)});
  example.lessons[0].labs=[{platform:"both",environment:"offline",prerequisites:["Use the sample"],steps:["Compare two values."],expected:"The second value is larger."}];
  const req={request_id:"lab-with-title",bundle:example};
  const legacy=new ClassroomStore(store.dataDir);
  expect(await call("submit_course_draft",req)).toMatchObject({ok:false,issues:[{path:"bundle.lessons.0.labs.0.title",rule:"lab-title-required",fix:expect.any(String)}]});
  expect(legacy.listDrafts()).toHaveLength(0);
  example.lessons[0].labs[0].title="Compare readings";
  expect(await call("submit_course_draft",req)).toMatchObject({ok:true,status:"staged"});
});


it("validates optional typed Lab visuals against numbered steps without accepting raw HTML",async()=>{
  const {call,store}=await connect("lab-visuals",{profile:"remote"});
  const {example,lab_authoring}=await call("classroom_format");
  expect(lab_authoring.step_visuals).toMatch(/after_step/);
  const documented=lab_authoring.step_visual_example;
  const image={type:"lesson",id:"compare-scale",title:"Read the scale",data:{blocks:[{kind:"text",md:"Compare the two tick marks."}]}};
  const lab={...lab_authoring.example,visuals:[{after_step:2,visual:image,fallback:"Read the two tick marks."}]};
  example.lessons[0].labs=[lab];
  const request_id="lab-multimedia";
  expect(await call("submit_course_draft",{request_id,bundle:example})).toMatchObject({ok:false,issues:[{path:"bundle.lessons.0.labs.0.visuals.0.after_step",rule:"lab-visual-step"}]});
  lab.visuals[0].after_step=1;
  lab.visuals.push({...lab.visuals[0],visual:{...image,id:"other-visual"}});
  expect(await call("submit_course_draft",{request_id,bundle:example})).toMatchObject({ok:false,issues:[{rule:"lab-visual-per-step"}]});
  lab.visuals.pop();
  lab.visuals[0].visual={type:"html",id:"raw",title:"Raw HTML",data:{html:"<p>raw</p>"}};
  expect(await call("submit_course_draft",{request_id,bundle:example})).toMatchObject({ok:false});
  lab.visuals[0].visual=image;
  expect(await call("submit_course_draft",{request_id,bundle:example})).toMatchObject({ok:false,issues:[
    {path:"bundle.lessons.0.labs.0.visuals.0.visual",rule:"classroom-visual-3d"},
  ]});
  lab.visuals[0].visual={...documented.visual,id:image.id};
  const documentedCourse=structuredClone(example);
  documentedCourse.course_id="documented-lab-visual";
  documentedCourse.lessons[0].labs[0].visuals=[{...documented,visual:{...documented.visual,data:{}}}];
  const docReq={request_id:"documented-lab-visual",bundle:documentedCourse};
  expect(await call("submit_course_draft",docReq)).toMatchObject({ok:false,issues:[{rule:"classroom-visual-format",fix:expect.stringContaining("step_visual_example")}]});
  documentedCourse.lessons[0].labs[0].visuals=[documented];
  expect(await call("submit_course_draft",docReq)).toMatchObject({ok:true,status:"staged"});
  const accepted=await call("submit_course_draft",{request_id,bundle:example});
  expect(accepted).toMatchObject({ok:true,status:"staged"});
  const db=new ClassroomStore(store.dataDir);
  expect(db.getRevision(accepted.revision_id)?.bundle.lessons[0]?.labs[0]).toMatchObject({visuals:[{after_step:1,fallback:"Read the two tick marks."}]});
  db.publish(accepted.revision_id);
  const course_id=example.course_id, lesson_id=example.lessons[0].id;
  expect(await call("get_course_lesson",{course_id,lesson_id,section:"lab"})).toMatchObject({entries:[{title:lab.title,visuals:[{id:image.id,after_step:1}]}]});
  expect(await call("get_course_visuals",{course_id,lesson_id,visual_id:image.id})).toMatchObject({visual:{id:image.id}});
});

it.each(["local", "remote", "classroom"] as const)(
  "%s normalizes either draft encoding to the same validation, storage, receipts and conflicts",
  async (profile) => {
    const {store, client, call} = await connect("encoding-test", {profile, classroomFirst:true});
    const db = new ClassroomStore(store.dataDir);
    const format = await call("classroom_format");
    const example = format.example;
    const submit = (request_id:string, bundle:unknown, base_revision?:string) =>
      call("submit_course_draft", {request_id,bundle,...(base_revision===undefined?{}:{base_revision})});
    const encoded = (bundle:unknown) => JSON.stringify(bundle,null,2);
    const wireSchema=(await client.listTools()).tools.find(t=>t.name==="submit_course_draft")?.inputSchema.properties?.bundle;
    expect(wireSchema).toMatchObject({anyOf:expect.arrayContaining([
      expect.objectContaining({type:"object"}),expect.objectContaining({type:"string"}),
    ])});
    const broken = (edit:(b:typeof example)=>void) => {
      const b=structuredClone(example); edit(b); return b;
    };
    const invalids = [
      {name:"missing-guidance", bundle:broken(b=>delete b.lessons[0].guidance),path:"bundle.lessons.0.guidance"},
      {name:"unsafe-source", bundle:broken(b=>b.sources[0].url="file://source.pdf"),path:"bundle.sources.0.url"},
      {name:"raw-markup", bundle:broken(b=>b.lessons[0].blocks[0].markdown="<p>Markup</p>"),path:"bundle.lessons.0.blocks.0.markdown"},
      {name:"legacy-version",bundle:broken(b=>{b.schema_version=1;delete b.lessons[0].guidance;}),path:"bundle.schema_version"},
      {name:"unknown-field",bundle:{...example,unexpected:true},path:"bundle"},
      {name:"oversize",bundle:{...example,title:"ก".repeat(100_000)},path:""},
    ];
    for (const {name,bundle,path} of invalids) {
      const a=await submit("reject-"+name,bundle);
      const b=await submit("reject-"+name,encoded(bundle));
      expect(a).toEqual(b);
      expect(a).toMatchObject({ok:false,issues:expect.arrayContaining([expect.objectContaining({path})])});
    }
    for (const raw of ["{broken", JSON.stringify(JSON.stringify(example)), "[]", "null", "42"]) {
      expect(await submit("reject-encoding",raw)).toMatchObject({ok:false,issues:[{path:"bundle",fix:expect.any(String)}]});
    }
    const hugeWire=JSON.stringify(example)+" ".repeat(524_288);
    expect(await submit("reject-padding",hugeWire)).toMatchObject({ok:false,issues:[{fix:expect.any(String)}]});
    expect(db.listDrafts()).toEqual([]);
    expect(await call("get_draft_status",{request_id:"reject-encoding"})).toMatchObject({status:"unknown"});

    for (const stringFirst of [false,true]) {
      const bundle = {...example,course_id:stringFirst?"string-first":"object-first"};
      const request = "draft-"+bundle.course_id;
      const first=await submit(request,stringFirst?encoded(bundle):bundle);
      expect(first).toMatchObject({ok:true,status:"staged"});
      expect(await submit(request,stringFirst?bundle:encoded(bundle))).toEqual(first);
      expect(db.getRevision(first.revision_id)?.bundle).toEqual(ClassroomBundleSchema.parse(bundle));
      expect(await call("get_draft_status",{request_id:request})).toMatchObject({status:"staged",receipt:first});
      const changed={...bundle,title:'บทเรียนที่แก้แล้ว "ไทย"'};
      for (const form of [changed,encoded(changed)]) {
        expect(await submit(request,form)).toMatchObject({ok:false,issues:[{code:"REQUEST_CONFLICT"}]});
        expect(await submit("revision-"+request,form)).toMatchObject({ok:false,issues:[{code:"STALE_REVISION"}]});
      }
      const revision=await submit("revision-"+request,encoded(changed),first.revision_id);
      expect(revision).toMatchObject({ok:true,status:"staged"});
      expect(await submit("revision-"+request,changed,first.revision_id)).toEqual(revision);
      expect(db.getRevision(revision.revision_id)?.bundle).toEqual(ClassroomBundleSchema.parse(changed));
    }
    expect(db.listDrafts()).toHaveLength(4);
    expect(db.listPublished()).toEqual([]);
  },
);

it("model authors can discover, validate and stage a fresh external form through the existing Classroom tools",async()=>{
 const {call,store}=await connect("external-model-author",{profile:"classroom"});
 const guide=await call("classroom_format",{include_scene_schema:true});
 expect(guide.studio_authoring).toMatch(/no app rebuild/i);expect(guide.studio_example.version).toBe(1);
 expect(guide.scene_schema.properties.studio).toBeDefined();
 const {readFileSync}=await import("node:fs");
 const course=JSON.parse(readFileSync(new URL("../../../fixtures/studio-queue-course.json",import.meta.url),"utf8"));
 const raw=course.lessons[0].blocks[1].visual;raw.data.studio.nodes.tray.form.id="fresh-queue-shape";
 const valid=await call("validate_course_visual",{scene:raw.data});expect(valid.ok).toBe(true);
 const bad=structuredClone(course);bad.lessons[0].blocks[1].visual.data.studio.nodes.tray.form.parts[0].outline=[[0,0],[1,1],[1,0],[0,1]];
 const refused=await call("submit_course_draft",{request_id:"invalid-new-form",bundle:bad});expect(refused.ok).toBe(false);
 expect(refused.issues.some((i:{path:string})=>i.path.includes("studio.nodes.tray.form.parts.0.outline"))).toBe(true);
 expect(new ClassroomStore(store.dataDir).listDrafts()).toHaveLength(0);
 const staged=await call("submit_course_draft",{request_id:"valid-new-form",bundle:course});expect(staged.ok).toBe(true);
 expect(new ClassroomStore(store.dataDir).getRevision(staged.revision_id)?.bundle.lessons[0]?.blocks[1]).toMatchObject({visual:{data:{studio:raw.data.studio}}});
});
