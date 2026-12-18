import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveDataDir, Store } from "@tesseract/core";
import { fromGoogle, GoogleApiError, readState, syncGoogle, type CalendarApi, type GEvent, type GEventBody } from "../src/index.ts";

const TZ = "Asia/Bangkok";
const NOW = () => new Date(2026, 10, 23, 12, 0, 0);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "brain-gcal-"));
  cpSync(resolveDataDir(), join(dir, "data"), { recursive: true });
  const store = new Store({ dataDir: join(dir, "data"), agent: "google-sync", now: NOW });
  const google = fakeGoogle();
  const statePath = join(dir, "state.json");
  const run = (activeStore = store) => syncGoogle(activeStore, google.api, { statePath, timeZone: TZ, now: NOW });
  return { store, google, run, statePath };
}

/** In-memory Google Calendar with sync tokens (sequence numbers). */
function fakeGoogle() {
  const calendars = new Set<string>();
  const events = new Map<string, GEvent & { seq: number; cal: string }>();
  let seq = 0;
  let clock = Date.UTC(2026, 10, 24, 0, 0, 0);
  let nextId = 1;
  const tick = () => new Date((clock += 60_000)).toISOString();
  const put = (cal: string, e: GEvent) => {
    const saved = { ...e, cal, seq: ++seq, updated: e.updated ?? tick() };
    events.set(e.id, saved);
    const { seq: _s, cal: _c, ...out } = saved;
    return out as GEvent;
  };
  const calls: string[] = [];
  let expireToken = false;

  const api: CalendarApi = {
    async createCalendar(summary) {
      const id = `cal-${calendars.size + 1}`;
      calendars.add(id);
      calls.push(`createCalendar ${summary}`);
      return { id };
    },
    calendarExists: async (id) => calendars.has(id),
    async listChanges(cal, token) {
      if (token && expireToken) {
        expireToken = false;
        throw new GoogleApiError(410, "gone");
      }
      const since = token ? Number(token) : 0;
      const items = [...events.values()].filter((e) => e.cal === cal && e.seq > since).map(({ seq: _s, cal: _c, ...e }) => e);
      return { items, nextSyncToken: String(seq) };
    },
    listRange: async () => [],
    async get(cal, id) {
      const event = events.get(id);
      if (event?.cal !== cal) throw new GoogleApiError(404, "not found");
      return event;
    },
    async insert(cal, body) {
      calls.push(`insert ${body.summary}`);
      if (events.has(body.id)) throw new GoogleApiError(409, "already exists");
      return put(cal, { ...body, status: "confirmed" });
    },
    async patch(cal, id, body) {
      const cur = events.get(id);
      if (!cur || cur.status === "cancelled") throw new GoogleApiError(404, "not found");
      calls.push(`patch ${body.summary}`);
      return put(cal, { ...cur, ...body, id, updated: undefined });
    },
    async remove(_cal, id) {
      const cur = events.get(id);
      calls.push(`remove ${cur?.summary}`);
      if (cur) put(cur.cal, { ...cur, status: "cancelled", updated: undefined });
    },
  };
  return {
    api,
    calls,
    events,
    expire: () => (expireToken = true),
    /** Simulate the user editing in Google / Notion Calendar. */
    userEdit: (id: string, patch: Partial<GEvent>) => put(events.get(id)!.cal, { ...events.get(id)!, ...patch, updated: patch.updated }),
    userCreate: (cal: string, body: GEventBody) => put(cal, { ...body, id: `u${nextId++}`, status: "confirmed" }),
    byKey: (key: string) => [...events.values()].find((e) => e.extendedProperties?.private?.sb_key === key && e.status !== "cancelled"),
  };
}

describe("fromGoogle", () => {
  it("reads all-day and timed events in the local time zone", () => {
    expect(fromGoogle({ id: "a", summary: "Holiday", start: { date: "2026-12-05" }, end: { date: "2026-12-06" } }, TZ)).toEqual({
      title: "Holiday", date: "2026-12-05", start: null, end: null, notes: "",
    });
    // 02:00Z = 09:00 in Bangkok
    expect(
      fromGoogle({ id: "b", summary: "Call", start: { dateTime: "2026-12-05T02:00:00Z" }, end: { dateTime: "2026-12-05T03:30:00Z" } }, TZ),
    ).toMatchObject({ date: "2026-12-05", start: "09:00", end: "10:30" });
    expect(fromGoogle({ id: "c", recurrence: ["RRULE:FREQ=DAILY"], start: { date: "2026-12-05" } }, TZ)).toBeNull();
  });
});

describe("two-way sync", () => {
  it("creates the Tesseract calendar and pushes events, dues, exams and classes", async () => {
    const { store, google, run } = setup();
    store.addEvent({ title: "Study pods", date: "2026-11-25", start: "14:00", end: "16:00" });
    store.addTask("weather-app", { title: "Demo", due: "2026-12-01" });

    const r = await run();
    expect(google.calls[0]).toBe("createCalendar Tesseract");
    expect(store.getGoogleSettings().calendar_id).toBe("cal-1");
    expect(r.pushed).toBeGreaterThanOrEqual(5); // event, 5 open tasks with due dates, assignment, exam, class
    expect(store.listEvents()[0]!.google_id).toBe(google.byKey("event:2026-11-25-study-pods")!.id);
    expect(google.byKey("task:weather-app/t-005")).toMatchObject({ summary: "Due: Demo", start: { date: "2026-12-01" } });
    expect(google.byKey("exam:operating-systems/midterm")).toMatchObject({ summary: "Exam: Midterm" });
    expect(google.byKey("class:operating-systems/0")).toMatchObject({
      recurrence: ["RRULE:FREQ=WEEKLY"],
      start: { dateTime: "2026-11-23T09:00:00", timeZone: TZ }, // 2026-11-23 is a Monday
    });
    expect(google.byKey("event:2026-11-25-study-pods")!.start).toEqual({ dateTime: "2026-11-25T14:00:00", timeZone: TZ });

    // Nothing changed → nothing sent
    google.calls.length = 0;
    expect(await run()).toMatchObject({ pulled: 0, pushed: 0, removed: 0 });
    expect(google.calls).toEqual([]);
  });

  it("brings back edits and deletes made in Google", async () => {
    const { store, google, run } = setup();
    const e = store.addEvent({ title: "Study pods", date: "2026-11-25", start: "14:00", end: "16:00" });
    await run();
    const gid = store.getEvent(e.id).google_id!;

    google.userEdit(gid, { summary: "Study pods + services", start: { dateTime: "2026-11-26T08:00:00Z" }, end: { dateTime: "2026-11-26T10:00:00Z" } });
    expect((await run()).pulled).toBe(1);
    expect(store.getEvent(e.id)).toMatchObject({ title: "Study pods + services", date: "2026-11-26", start: "15:00", end: "17:00" });
    expect(store.listActivity()[0]).toMatchObject({ agent: "google-sync" });

    google.userEdit(gid, { status: "cancelled" });
    await run();
    expect(store.listEvents()).toEqual([]);
  });

  it("imports events created in the Tesseract calendar and tags them", async () => {
    const { store, google, run } = setup();
    await run();
    const g = google.userCreate("cal-1", { summary: "Dentist", start: { date: "2026-11-28" }, end: { date: "2026-11-29" } });
    await run();
    const imported = store.listEvents().find((x) => x.google_id === g.id)!;
    expect(imported).toMatchObject({ id: "2026-11-28-dentist", title: "Dentist", start: null });
    expect(google.events.get(g.id)!.extendedProperties?.private?.sb_key).toBe("event:2026-11-28-dentist");
  });

  it("keeps the newer side on conflict and removes Google events deleted in the app", async () => {
    const { store, google, run } = setup();
    const e = store.addEvent({ title: "Gym", date: "2026-11-25" });
    await run();
    const gid = store.getEvent(e.id).google_id!;
    // Google edit older than the app's last change → app wins and overwrites Google
    store.updateEvent(e.id, { title: "Gym (legs)" });
    google.userEdit(gid, { summary: "Gym (old)", updated: "2026-01-01T00:00:00.000Z" });
    await run();
    expect(store.getEvent(e.id).title).toBe("Gym (legs)");
    expect(google.events.get(gid)!.summary).toBe("Gym (legs)");

    store.deleteEvent(e.id);
    expect((await run()).removed).toBe(1);
    expect(google.events.get(gid)!.status).toBe("cancelled");
  });

  it("removes a task due date from Google once the task is done", async () => {
    const { store, google, run } = setup();
    store.addTask("weather-app", { title: "Demo", due: "2026-12-01" });
    await run();
    expect(google.byKey("task:weather-app/t-005")).toBeDefined();
    store.updateTask("weather-app", "t-005", { status: "done" });
    await run();
    expect(google.byKey("task:weather-app/t-005")).toBeUndefined();
  });

  it("recovers from an expired sync token and a deleted calendar", async () => {
    const { store, google, run, statePath } = setup();
    const e = store.addEvent({ title: "Gym", date: "2026-11-25" });
    await run();
    google.expire();
    await expect(run()).resolves.toMatchObject({ pulled: 0 });

    (google.api as { calendarExists: (id: string) => Promise<boolean> }).calendarExists = async () => false;
    const r = await run();
    expect(r.calendar_id).toBe("cal-2");
    expect(store.getEvent(e.id).google_id).not.toBeNull();
    expect(readState(statePath).last_sync).not.toBeNull();
  });

  it("respects push settings", async () => {
    const { store, google, run } = setup();
    store.updateGoogleSettings({ push: { task_dues: false, course_slots: false, exams: false } });
    store.addTask("weather-app", { title: "Demo", due: "2026-12-01" });
    store.addEvent({ title: "Gym", date: "2026-11-25" });
    await run();
    expect(google.calls.filter((c) => c.startsWith("insert"))).toEqual(["insert Gym"]);
  });
});

describe("edits while Google is responding", () => {
  it.each(["edit", "delete", "patch", "retry"] as const)("preserves a concurrent %s across restart", async (scenario) => {
    const { store, google, run, statePath } = setup();
    const other = new Store({ dataDir: store.dataDir, agent: "web-ui", now: NOW });
    const event = store.addEvent({ title: "Original", date: "2026-11-25" });
    const key = `event:${event.id}`;
    const edit = () => other.updateEvent(event.id, { title: "Latest", notes: "keep me" });
    if (scenario === "patch") {
      await run();
      await run(); // Consume the insert echo before exercising a real PATCH.
      store.updateEvent(event.id, { title: "Intermediate" });
      const patch = google.api.patch;
      google.api.patch = async (...args) => {
        edit();
        return patch(...args);
      };
      await run();
    } else {
      const insert = google.api.insert;
      google.api.insert = async (cal, body) => {
        if (body.summary === "Original") {
          if (scenario === "delete") other.deleteEvent(event.id);
          else edit();
        } else if (scenario === "retry") {
          throw new Error("offline");
        }
        return insert(cal, body);
      };
      if (scenario === "retry") {
        await expect(run()).rejects.toThrow("offline");
        expect(readState(statePath).last_sync).toBeNull();
      } else await run();
      google.api.insert = insert;
    }

    const reopened = new Store({ dataDir: store.dataDir, agent: "google-sync", now: NOW });
    const expected = scenario === "delete" ? [] : ["Latest"];
    expect.soft(reopened.listEvents().map(e => e.title)).toEqual(expected);
    const restart = () => syncGoogle(reopened, google.api, { statePath, timeZone: TZ, now: NOW });
    await restart();
    expect(reopened.listEvents().map(e => e.title)).toEqual(expected);
    if (scenario === "delete") expect(google.byKey(key)).toBeUndefined();
    else {
      expect(google.byKey(key)).toMatchObject({ summary: "Latest", description: "keep me" });
      expect(reopened.getEvent(event.id).google_id).toBe(google.byKey(key)!.id);
    }
    expect(google.calls.filter(c => c === "insert Original")).toHaveLength(1);
    await expect(restart()).resolves.toMatchObject({ pushed: 0, pulled: 0, removed: 0 });
  });
});

it("recovers a replacement Google ID after a later insert fails", async () => {
  const { store, google, run } = setup();
  const first = store.addEvent({ title: "First", date: "2026-11-25" });
  await run();
  await run();
  google.events.delete(store.getEvent(first.id).google_id!);
  store.updateEvent(first.id, { title: "Replacement" });
  store.addEvent({ title: "Second", date: "2026-11-26" });
  const insert = google.api.insert;
  google.api.insert = async (cal, body) => {
    if (body.summary === "Second") throw new Error("offline");
    return insert(cal, body);
  };
  await expect(run()).rejects.toThrow("offline");
  google.api.insert = insert;
  await run();
  expect(google.calls.filter(call => call === "insert Replacement")).toHaveLength(1);
  expect(store.getEvent(first.id).google_id).toBe(google.byKey(`event:${first.id}`)!.id);
});

it("ignores retired IDs after replacement but accepts changes and cancellation of the current ID", async () => {
  const { store, google, run } = setup();
  const event = store.addEvent({ title: "Original", date: "2026-11-25" });
  const key = `event:${event.id}`;
  await run();
  await run();
  const oldId = store.getEvent(event.id).google_id!;
  const old = { ...google.events.get(oldId)! };
  google.events.delete(oldId); // PATCH will report the old instance as gone.
  store.updateEvent(event.id, { title: "Replacement" });
  await run();
  const current = store.getEvent(event.id).google_id!;
  expect(current).not.toBe(oldId);
  const list = google.api.listChanges;
  for (const stale of [{ ...old, summary: "Stale" }, { ...old, status: "cancelled" as const }, { ...old, extendedProperties: undefined }]) {
    google.api.listChanges = async (...args) => {
      const result = await list(...args);
      return { ...result, items: [...result.items, { ...stale, updated: "2026-11-30T00:00:00.000Z" }] };
    };
    expect((await run()).pulled).toBe(0);
    expect(store.listEvents()).toMatchObject([{ title: "Replacement", google_id: current }]);
    expect(google.byKey(key)?.id).toBe(current);
  }
  google.api.listChanges = list;
  google.userEdit(current, { summary: "Legitimate edit" });
  expect((await run()).pulled).toBe(1);
  expect(store.getEvent(event.id).title).toBe("Legitimate edit");
  google.api.listChanges = async () => ({ items: [{ id: current, status: "cancelled" }], nextSyncToken: "100" });
  expect((await run()).pulled).toBe(1);
  expect(store.listEvents()).toHaveLength(0);
});

it("retries one opaque ID when the original write is hidden, and preserves edits between attempts", async () => {
  const { store, google, run, statePath } = setup();
  store.updateGoogleSettings({ push: { task_dues: false, course_slots: false, exams: false } });
  const event = store.addEvent({ title: "Original", date: "2026-11-25" });
  const key = `event:${event.id}`;
  const insert = google.api.insert;
  google.api.insert = async () => { throw new Error("transport interrupted"); };
  await expect(run()).rejects.toThrow("transport interrupted");
  const id = readState(statePath).pending_inserts![key]!.google_id;
  expect(id).toMatch(/^[0-9a-v]{5,1024}$/);
  store.updateEvent(event.id, { title: "Second revision" });
  google.api.insert = async (...args) => {
    expect(args[1].id).toBe(id);
    await insert(...args);
    throw new Error("acknowledgement lost");
  };
  await expect(run()).rejects.toThrow("acknowledgement lost");
  store.updateEvent(event.id, { title: "Latest revision" });
  const list = google.api.listChanges;
  const get = google.api.get;
  google.api.listChanges = async () => ({ items: [], nextSyncToken: "0" });
  google.api.get = async () => { throw new GoogleApiError(404, "temporarily not visible"); };
  google.api.insert = async (...args) => {
    expect(args[1].id).toBe(id);
    google.api.get = get; // now the exact-ID lookup can establish ownership after HTTP 409
    return insert(...args);
  };
  await run(new Store({ dataDir: store.dataDir, agent: "google-sync", now: NOW }));
  google.api.listChanges = list;
  await run();
  expect(google.events.size).toBe(1);
  expect(google.byKey(key)).toMatchObject({ id, summary: "Latest revision" });
  expect(store.getEvent(event.id)).toMatchObject({ title: "Latest revision", google_id: id });
  expect(readState(statePath).pending_inserts).toEqual({});
});

it("retains a newer local edit after a PATCH was accepted but its receipt was lost", async () => {
  const { store, google, run, statePath } = setup();
  store.updateGoogleSettings({ push: { task_dues: false, course_slots: false, exams: false } });
  const event = store.addEvent({ title: "First", date: "2026-11-25" });
  const key = `event:${event.id}`;
  await run();
  const id = store.getEvent(event.id).google_id;
  store.updateEvent(event.id, { title: "In flight" });
  const patch = google.api.patch;
  google.api.patch = async (...args) => {
    await patch(...args);
    throw new Error("acknowledgement lost");
  };
  await expect(run()).rejects.toThrow("acknowledgement lost");
  expect(readState(statePath).pending_patches![key]!.google_id).toBe(id);
  store.updateEvent(event.id, { title: "Latest" });
  google.api.patch = patch;
  await run(new Store({ dataDir: store.dataDir, agent: "google-sync", now: NOW }));
  expect(google.events.size).toBe(1);
  expect(google.byKey(key)).toMatchObject({ id, summary: "Latest" });
  expect(store.getEvent(event.id)).toMatchObject({ title: "Latest", google_id: id });
});

it("does not resurrect a locally deleted import when its first tagging PATCH was interrupted", async () => {
  const { store, google, run, statePath } = setup();
  store.updateGoogleSettings({ push: { task_dues: false, course_slots: false, exams: false } });
  const { calendar_id: calendar } = await run();
  const remote = google.userCreate(calendar, { summary: "Imported", start: { date: "2026-11-28" }, end: { date: "2026-11-29" } });
  const patch = google.api.patch;
  google.api.patch = async () => { throw new Error("interrupted before tagging"); };
  await expect(run()).rejects.toThrow("interrupted before tagging");
  const [event] = store.listEvents();
  expect(readState(statePath).pending_patches![`event:${event!.id}`]!.google_id).toBe(remote.id);
  store.deleteEvent(event!.id);
  google.api.patch = patch;
  await run();
  expect(store.listEvents()).toEqual([]);
  expect(google.events.get(remote.id)?.status).toBe("cancelled");
});

it("keeps an unsettled journal if the workspace calendar changes or the provider cannot find it", async () => {
  const { store, google, run, statePath } = setup();
  store.updateGoogleSettings({ push: { task_dues: false, course_slots: false, exams: false } });
  store.addEvent({ title: "Unsettled", date: "2026-11-25" });
  google.api.insert = async () => { throw new Error("write outcome unknown"); };
  await expect(run()).rejects.toThrow("write outcome unknown");
  const before = readState(statePath);
  expect(Object.keys(before.pending_inserts ?? {})).toHaveLength(1);
  const calls = [...google.calls];
  store.updateGoogleSettings({ calendar_id: "different-calendar" });
  await expect(run()).rejects.toThrow("pending writes for the previous calendar");
  store.updateGoogleSettings({ calendar_id: before.calendar_id! });
  google.api.calendarExists = async () => false;
  await expect(run()).rejects.toThrow("pending writes for the previous calendar");
  expect(google.calls).toEqual(calls);
  expect(readState(statePath)).toEqual(before);
});

it.each(["{", "null", "[]", "{}", JSON.stringify({ sync_token: "1", last_sync: null, pushed: {}, pending_inserts: { "event:mock": { google_id: "invalid" } } })])(
  "fails before contacting Google when a committed sync journal is malformed (%s)",
  async raw => {
    const { google, run, statePath } = setup();
    writeFileSync(statePath, raw);
    await expect(run()).rejects.toThrow("No Calendar changes were made");
    expect(google.calls).toEqual([]);
  }
);
