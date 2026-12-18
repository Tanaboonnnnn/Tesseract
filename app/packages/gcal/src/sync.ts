/**
 * Two-way sync between data/schedule/events.yaml and a dedicated "Tesseract" Google calendar.
 *
 * - Own events: two-way. Edits/deletes made in Google (or Notion Calendar, which shows Google calendars)
 *   come back; the newer `updated` wins. Events created directly in that calendar are imported.
 * - Task due dates, exams and weekly class times: one-way (the app is the source of truth).
 * - Other calendars (`pull_calendars`) are read-only and never written to data/.
 * All data writes go through Store (logged as the store's agent, e.g. "google-sync").
 */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { courseSlots, type ScheduleEvent, type ScheduleItem, type Store } from "@tesseract/core";
import { GoogleApiError, type CalendarApi, type GEvent, type GEventBody } from "./api.ts";
import { readJson, writeJson } from "./files.ts";

export const CALENDAR_NAME = "Tesseract";
const KEY = "sb_key";
const WRITE = "tesseract_write";
type PendingWrite = { keyHash: string; googleId: string; hash: string; marker: string; superseded?: true };
type PendingWrites = { calendarId: string; writes: PendingWrite[] };

export interface SyncState {
  sync_token: string | null;
  last_sync: string | null;
  /** What was pushed, by key: Google id + content hash (skip unchanged). */
  pushed: Record<string, { google_id: string; hash: string; providerUpdated?: string }>;
}

export interface SyncResult {
  calendar_id: string;
  /** Local events created/changed/removed from Google. */
  pulled: number;
  /** Google events created or updated. */
  pushed: number;
  /** Google events removed. */
  removed: number;
  last_sync: string;
}

export interface SyncOptions {
  statePath: string;
  timeZone?: string;
  now?: () => Date;
}

const emptyState = (): SyncState => ({ sync_token: null, last_sync: null, pushed: {} });

export function readState(path: string): SyncState {
  return { ...emptyState(), ...readJson<SyncState>(path) };
}

// Do not treat a missing acknowledgement as proof a PATCH was not applied.
// Store only the identity, app fingerprint and opaque marker, never event contents.
function readPendingWrites(path: string, calendarId: string): PendingWrites {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { calendarId, writes: [] };
    throw new Error("Calendar could not read pending sync state");
  }
  try {
    const pending = JSON.parse(raw) as PendingWrites;
    if (!pending || pending.calendarId !== calendarId || !Array.isArray(pending.writes) ||
        pending.writes.some((w) => !w || !/^[a-f0-9]{64}$/.test(w.keyHash) ||
          typeof w.googleId !== "string" || !w.googleId || !/^[a-f0-9]{40}$/.test(w.hash) ||
          (!/^[a-f0-9-]{36}$/.test(w.marker) || (w.superseded !== undefined && w.superseded !== true)))) throw new Error();
    return pending;
  } catch {
    throw new Error("Calendar has invalid pending sync state");
  }
}

function writePendingWrites(path: string, pending: PendingWrites): void {
  try { writeJson(path, pending); }
  catch { throw new Error("Calendar could not save pending sync state"); }
}

export const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/* ---------- date helpers ---------- */

function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

/** Wall-clock date and HH:MM of an instant in a time zone. */
function localParts(iso: string, timeZone: string): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

type EventFields = Pick<ScheduleEvent, "title" | "date" | "start" | "end" | "notes">;

/** Google event → our fields. null for recurring series (not supported as own events). */
export function fromGoogle(g: GEvent, timeZone: string): EventFields | null {
  if (g.recurrence?.length || !g.start) return null;
  const title = g.summary?.trim() || "(no title)";
  const notes = g.description ?? "";
  if (g.start.date) return { title, date: g.start.date, start: null, end: null, notes };
  if (!g.start.dateTime) return null;
  // Google can represent a wall time without an offset when the event includes a time zone.
  // In our target zone, do not let Date parse it in the server's (possibly different) zone.
  const parts = (value: { dateTime?: string; timeZone?: string }) => {
    const t = value.dateTime!;
    const wall = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(t);
    return wall && value.timeZone === timeZone ? { date: wall[1]!, time: wall[2]! } : localParts(t, timeZone);
  };
  const s = parts(g.start);
  const e = g.end?.dateTime ? parts(g.end) : s;
  let end = e.date === s.date ? e.time : "23:59";
  let start = s.time;
  if (end <= start) [start, end] = start === "23:59" ? ["23:58", "23:59"] : [start, "23:59"];
  return { title, date: s.date, start, end, notes };
}

function timing(date: string, start: string | null, end: string | null, timeZone: string): Pick<GEventBody, "start" | "end"> {
  return start && end
    ? { start: { dateTime: `${date}T${start}:00`, timeZone }, end: { dateTime: `${date}T${end}:00`, timeZone } }
    : { start: { date }, end: { date: addDays(date, 1) } };
}

export function toGoogle(e: ScheduleEvent, timeZone: string): GEventBody {
  return {
    summary: e.title,
    description: e.notes,
    ...timing(e.date, e.start, e.end, timeZone),
    extendedProperties: { private: { [KEY]: `event:${e.id}` } },
  };
}

const hashOf = (body: GEventBody) => createHash("sha1").update(JSON.stringify(body)).digest("hex");
const fingerprint = (id: string) => createHash("sha256").update(id).digest("hex");

const sameFields = (a: EventFields, b: EventFields) =>
  a.title === b.title && a.date === b.date && a.start === b.start && a.end === b.end && a.notes === b.notes;

/* ---------- what the app pushes ---------- */

function desired(store: Store, timeZone: string, today: string): Map<string, { body: GEventBody; event?: ScheduleEvent }> {
  const settings = store.getGoogleSettings();
  const out = new Map<string, { body: GEventBody; event?: ScheduleEvent }>();
  const tag = (key: string) => ({ extendedProperties: { private: { [KEY]: key } } });

  if (settings.push.events) {
    for (const e of store.listEvents()) out.set(`event:${e.id}`, { body: toGoogle(e, timeZone), event: e });
  }
  if (settings.push.task_dues) {
    for (const p of store.listProjects()) {
      if (p.status === "archived" || p.status === "done") continue;
      for (const t of p.tasks) {
        if (t.status === "done" || !t.due) continue;
        const key = `task:${p.id}/${t.id}`;
        out.set(key, { body: { summary: `Due: ${t.title}`, description: `${p.title} · ${t.priority}`, ...timing(t.due, null, null, timeZone), ...tag(key) } });
      }
    }
  }
  const learning = settings.push.exams || settings.push.course_slots ? store.listLearning() : [];
  if (settings.push.exams) {
    for (const l of learning) {
      for (const x of l.exams ?? []) {
        if (!x.date) continue;
        const key = `exam:${l.id}/${x.id}`;
        out.set(key, { body: { summary: `Exam: ${x.title}`, description: l.title, ...timing(x.date, null, null, timeZone), ...tag(key) } });
      }
      for (const a of l.assignments ?? []) {
        if (a.status === "done" || !a.due) continue;
        const key = `assignment:${l.id}/${a.id}`;
        out.set(key, { body: { summary: `Due: ${a.title}`, description: l.title, ...timing(a.due, null, null, timeZone), ...tag(key) } });
      }
    }
  }
  if (settings.push.course_slots) {
    for (const s of courseSlots(store)) {
      // First meeting on or after today, then weekly until the course gets a grade.
      let first = today;
      for (let i = 0; i < 7 && new Date(`${first}T00:00:00Z`).getUTCDay() !== s.weekday; i++) first = addDays(first, 1);
      out.set(s.key, {
        body: {
          summary: s.title,
          ...(s.room ? { location: s.room } : {}),
          ...timing(first, s.start, s.end, timeZone),
          recurrence: ["RRULE:FREQ=WEEKLY"],
          ...tag(s.key),
        },
      });
    }
  }
  return out;
}

/* ---------- sync ---------- */

const running = new Map<string, Promise<SyncResult>>();

/** One sync per profile. Independent processes share the same OS-backed lease
 * as the workspace writer uses, on a separate empty database for Calendar.
 * The lease never holds the study workspace lock over provider I/O. */
export function syncGoogle(store: Store, api: CalendarApi, options: SyncOptions): Promise<SyncResult> {
  const statePath = resolve(options.statePath);
  const key = process.platform === "win32" ? statePath.toLowerCase() : statePath;
  const active = running.get(key);
  if (active) return active;
  const next = syncUnderLease(store, api, { ...options, statePath }).finally(() => { running.delete(key); });
  running.set(key, next);
  return next;
}

async function syncUnderLease(store: Store, api: CalendarApi, options: SyncOptions): Promise<SyncResult> {
  let lease: DatabaseSync | undefined;
  const dir = dirname(options.statePath);
  const file = options.statePath + ".lock.sqlite";
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0)) throw new Error();
    lease = new DatabaseSync(file);
    lease.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE");
  } catch (error) {
    lease?.close();
    if ((error as { errcode?: number }).errcode === 5) throw new Error("Another process is syncing this Google Calendar profile");
    throw new Error("Calendar could not claim its local sync profile");
  }
  try { return await doSync(store, api, options); }
  finally { lease.close(); }
}

async function doSync(store: Store, api: CalendarApi, options: SyncOptions): Promise<SyncResult> {
  const timeZone = options.timeZone ?? localTimeZone();
  const now = options.now ?? (() => new Date());
  let state = readState(options.statePath);

  /* 1. the dedicated calendar */
  let calendarId = store.getGoogleSettings().calendar_id;
  if (!calendarId || !(await api.calendarExists(calendarId))) {
    calendarId = (await api.createCalendar(CALENDAR_NAME, timeZone)).id;
    store.updateGoogleSettings({ calendar_id: calendarId });
    state = emptyState();
    const stale = new Map(store.listEvents().filter((e) => e.google_id).map((e) => [e.id, { previous: e.google_id, next: null }]));
    if (stale.size) store.linkCalendarEvents(stale);
  }

  const pendingPath = options.statePath + ".pending-writes-" + fingerprint(calendarId);
  const pending = readPendingWrites(pendingPath, calendarId);
  const confirmedMarkers = new Set<string>();
  const retiredWrites = new Set<string>();
  const latestAcknowledged = new Set<string>();
  const repair = new Set<string>();
  const pair = (keyHash: string, googleId: string) => JSON.stringify([keyHash, googleId]);

  /* 2. pull changes made in Google */
  let changes;
  try {
    changes = await api.listChanges(calendarId, state.sync_token);
  } catch (e) {
    if (!(e instanceof GoogleApiError && e.status === 410)) throw e;
    changes = await api.listChanges(calendarId, null); // sync token expired → full list
  }
  const local = store.listEvents();
  const byId = new Map(local.map((e) => [e.id, e]));
  const byGoogle = new Map(local.filter((e) => e.google_id).map((e) => [e.google_id!, e]));
  const taken = new Set(byId.keys());
  const upsert = new Map<string, ScheduleEvent>();
  const remove = new Set<string>();

  for (const g of changes.items) {
    const key = g.extendedProperties?.private?.[KEY];
    if (key && !key.startsWith("event:")) {
      if (g.status === "cancelled" && state.pushed[key]?.google_id === g.id) {
        delete state.pushed[key]; // only the current one-way record can be retired
      }
      continue;
    }
    // An app key describes the intended local item, not a provider record's
    // current identity. A retired provider ID must not edit or delete its replacement.
    const mine = byGoogle.get(g.id);
    if (key && (!mine || key !== "event:" + mine.id)) continue;
    const googleNewer = (ev: ScheduleEvent) => (g.updated ?? "") > ev.updated;
    if (g.status === "cancelled") {
      if (mine && googleNewer(mine)) remove.add(mine.id);
      continue;
    }
    const fields = fromGoogle(g, timeZone);
    if (!fields) continue;
    if (!mine) {
      const id = store.newEventId(fields.date, fields.title, taken);
      taken.add(id);
      upsert.set(id, { id, ...fields, links: [], google_id: g.id, updated: g.updated ?? now().toISOString() });
    } else {
      const synced = { ...mine, ...fields, google_id: g.id, updated: g.updated ?? mine.updated };
      const appKey = "event:" + mine.id;
      const prior = state.pushed[appKey];
      const hash = hashOf(toGoogle(synced, timeZone));
      const writer = g.extendedProperties?.private?.[WRITE];
      // Only suppress an echo of a recorded app write or the exact acknowledged
      // provider revision. Other changes still follow normal conflict rules.
      const keyHash = fingerprint(appKey);
      const ownWrite = pending.writes.find((w) => w.keyHash === keyHash && w.googleId === g.id && w.marker === writer && w.hash === hash);
      if (ownWrite) {
        confirmedMarkers.add(ownWrite.marker);
        if (!sameFields(mine, fields)) repair.add(appKey);
        continue;
      }
      if (prior?.google_id === g.id && !!g.updated && g.updated === prior.providerUpdated && prior.hash === hash) continue;
      if (!sameFields(mine, fields) && googleNewer(mine)) upsert.set(mine.id, synced);
    }
  }
  const pulled = upsert.size || remove.size ? store.applyEventSync({ upsert: [...upsert.values()], remove: [...remove] }, "sync from Google Calendar") : 0;
  state.sync_token = changes.nextSyncToken || null;

  /* 3. push the app's view */
  const want = desired(store, timeZone, store.today());
  const links = new Map<string, { previous: string | null; next: string }>();
  let pushed = 0;
  let removed = 0;

  for (const [key, { body, event }] of want) {
    const hash = hashOf(body);
    const prev = state.pushed[key];
    const gid = event ? event.google_id : prev?.google_id ?? null;
    const keyHash = fingerprint(key);
    const scoped = event && gid ? pending.writes.filter((w) => w.keyHash === keyHash && w.googleId === gid) : [];
    if (gid && prev?.hash === hash && prev.google_id === gid && !repair.has(key) && !scoped.some((w) => !w.superseded)) continue;
    let update = body;
    let marker: string | undefined;
    if (event && gid) {
      const existing = scoped.find((w) => w.hash === hash);
      if (!existing && scoped.length >= 8) throw new Error("Calendar could not reconcile pending changes for an event");
      marker = existing?.marker ?? randomUUID();
      if (!existing) {
        pending.writes.push({ keyHash, googleId: gid, hash, marker });
        writePendingWrites(pendingPath, pending);
      }
      update = { ...body, extendedProperties: { private: { ...body.extendedProperties?.private, [WRITE]: marker } } };
    }
    let saved: GEvent;
    let replacing = false;
    try {
      saved = gid ? await api.patch(calendarId, gid, update) : await api.insert(calendarId, body);
    } catch (e) {
      if (!(gid && e instanceof GoogleApiError && (e.status === 404 || e.status === 410))) throw e;
      replacing = true;
      saved = await api.insert(calendarId, body); // gone in Google → create again
    }
    if (!saved?.id || typeof saved.id !== "string" || (gid && !replacing && saved.id !== gid)) {
      throw new Error("Calendar did not confirm the written event identity");
    }
    state.pushed[key] = { google_id: saved.id, hash, ...(saved.updated ? { providerUpdated: saved.updated } : {}) };
    if (event && gid && replacing) retiredWrites.add(pair(keyHash, gid));
    else if (marker && gid && saved.updated) {
      confirmedMarkers.add(marker);
      latestAcknowledged.add(pair(keyHash, gid));
    }
    if (event && event.google_id !== saved.id) links.set(event.id, { previous: event.google_id, next: saved.id });
    pushed++;
  }
  for (const [key, prev] of Object.entries(state.pushed)) {
    if (want.has(key)) continue;
    await api.remove(calendarId, prev.google_id);
    delete state.pushed[key];
    retiredWrites.add(pair(fingerprint(key), prev.google_id));
    removed++;
  }
  if (links.size) store.linkCalendarEvents(links);

  state.last_sync = now().toISOString();
  writeJson(options.statePath, state);
  // An acknowledgement settles its own marker, not earlier uncertain
  // requests for this same object. Retire all only when that ID was removed.
  const unsettled = pending.writes.filter((w) => !confirmedMarkers.has(w.marker) && !retiredWrites.has(pair(w.keyHash, w.googleId)));
  const writes = unsettled.map((w) => !w.superseded && latestAcknowledged.has(pair(w.keyHash, w.googleId))
    ? { ...w, superseded: true as const } : w);
  if (unsettled.length !== pending.writes.length || writes.some((w, i) => w !== unsettled[i])) {
    writePendingWrites(pendingPath, { calendarId, writes });
  }
  return { calendar_id: calendarId, pulled, pushed, removed, last_sync: state.last_sync };
}

/* ---------- read-only overlay ---------- */

/** Events from the user's other calendars, for display only (never written to data/). */
export async function externalItems(store: Store, api: CalendarApi, from: string, to: string, timeZone = localTimeZone()): Promise<ScheduleItem[]> {
  const settings = store.getGoogleSettings();
  const items: ScheduleItem[] = [];
  for (const calendarId of settings.pull_calendars) {
    if (calendarId === settings.calendar_id) continue;
    const events = await api.listRange(calendarId, `${from}T00:00:00Z`, `${addDays(to, 1)}T23:59:59Z`);
    for (const g of events) {
      if (g.status === "cancelled" || g.extendedProperties?.private?.[KEY]) continue;
      const f = fromGoogle({ ...g, recurrence: undefined }, timeZone);
      if (!f || f.date < from || f.date > to) continue;
      items.push({ key: `google:${calendarId}/${g.id}`, kind: "google", title: f.title, date: f.date, start: f.start, end: f.end, ref: null, ...(g.location ? { detail: g.location } : {}) });
    }
  }
  return items;
}
