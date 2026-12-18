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
import { courseSlots, type ScheduleEvent, type ScheduleItem, type Store } from "@tesseract/core";
import { GoogleApiError, type CalendarApi, type GEvent, type GEventBody } from "./api.ts";
import { readJson, withSyncJournal, writeJson } from "./files.ts";

export const CALENDAR_NAME = "Tesseract";
const KEY = "sb_key";
const WRITE_HASH = "sb_write";

type PushReceipt = { google_id: string; hash: string; pull_hash?: string; replaces?: string; updated?: string };
type PendingWrite = { google_id: string; replaces?: string; attempts: Record<string, string | null> };
const MAX_ATTEMPTS = 32;

export interface SyncState {
  sync_token: string | null;
  last_sync: string | null;
  calendar_id?: string;
  /** Last acknowledged write per key. Older caches omit the server timestamp and replaced ID. */
  pushed: Record<string, PushReceipt>;
  /** Persist the identity before INSERT so the same operation can be recovered after process exit. */
  pending_inserts?: Record<string, PendingWrite>;
  pending_patches?: Record<string, PendingWrite>;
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
  try { return readWritableState(path); } catch { return emptyState(); }
}

function readWritableState(path: string): SyncState {
  const state = readJson<SyncState>(path, true);
  if (!state) return emptyState();
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  const knownKey = (key: string) => /^(event|task|exam|assignment|class):.+$/.test(key);
  const id = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 1024;
  const hash = (value: unknown, length: number) => typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
  const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
  const base = (value: unknown) => record(value) && id(value.google_id) && (value.replaces === undefined || id(value.replaces));
  const pending = (value: unknown, inserting: boolean) => value === undefined || (record(value) && Object.entries(value).every(([key, write]) =>
    knownKey(key) && base(write) && record(write) && (!inserting || /^[0-9a-f]{32}$/.test(write.google_id as string)) &&
    record(write.attempts) && Object.keys(write.attempts).length > 0 && Object.keys(write.attempts).length <= MAX_ATTEMPTS &&
    Object.entries(write.attempts).every(([k, fields]) => hash(k, 40) && (fields === null || hash(fields, 64)))));
  if (!(state.sync_token === null || typeof state.sync_token === "string") || !(state.last_sync === null || timestamp(state.last_sync)) ||
      !(state.calendar_id === undefined || id(state.calendar_id)) || !record(state.pushed) ||
      !Object.entries(state.pushed).every(([key, receipt]) => knownKey(key) && base(receipt) && hash(receipt.hash, 40) &&
        (receipt.pull_hash === undefined || hash(receipt.pull_hash, 64)) && (receipt.updated === undefined || timestamp(receipt.updated))) ||
      !pending(state.pending_inserts, true) || !pending(state.pending_patches, false) ||
      Object.keys(state.pending_inserts ?? {}).some(key => Object.hasOwn(state.pending_patches ?? {}, key)) ||
      ((Object.keys(state.pending_inserts ?? {}).length || Object.keys(state.pending_patches ?? {}).length) && !state.calendar_id)) {
    throw new Error("Invalid Google Calendar journal");
  }
  return state;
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

const hashFields = (fields: EventFields) =>
  createHash("sha256").update(JSON.stringify([fields.title, fields.date, fields.start, fields.end, fields.notes])).digest("hex");

function projectedHash(body: GEventBody, timeZone: string): string | undefined {
  const fields = fromGoogle({ ...body, id: "" }, timeZone);
  return fields ? hashFields(fields) : undefined;
}

function currentGoogleId(event: ScheduleEvent, receipt?: PushReceipt): string | undefined {
  return event.google_id && event.google_id !== receipt?.replaces ? event.google_id : receipt?.google_id;
}

function acknowledgeWrite(key: string, intent: PendingWrite, g: GEvent): PushReceipt {
  const properties = g.extendedProperties?.private;
  const remoteKey = properties?.[KEY];
  // A cancelled event may contain only its ID. An active event must also prove ownership.
  if (g.id !== intent.google_id || (remoteKey !== key && !(g.status === "cancelled" && !remoteKey))) {
    throw new Error("Could not verify the pending Google Calendar event. No replacement was created.");
  }
  const hash = properties?.[WRITE_HASH] ?? (g.status === "cancelled" ? Object.keys(intent.attempts)[0] : undefined);
  if (!hash || !Object.hasOwn(intent.attempts, hash)) {
    throw new Error("Google returned an unrecognized pending Calendar write. No replacement was created.");
  }
  return { google_id: g.id, hash, pull_hash: intent.attempts[hash] ?? undefined, replaces: intent.replaces, updated: g.updated };
}

const gone = (e: unknown) => e instanceof GoogleApiError && (e.status === 404 || e.status === 410);

function recordAttempt(intent: PendingWrite, hash: string, pullHash: string | undefined, body: GEventBody): GEventBody {
  if (!Object.hasOwn(intent.attempts, hash) && Object.keys(intent.attempts).length >= MAX_ATTEMPTS) {
    throw new Error("Too many unacknowledged Calendar writes for one event. No further write was sent.");
  }
  intent.attempts[hash] = pullHash ?? null;
  return { ...body, extendedProperties: { private: { ...body.extendedProperties?.private, [WRITE_HASH]: hash } } };
}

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

let running: Promise<SyncResult> | null = null;
class ReconcileCalendarWrite extends Error {}

/** One sync at a time per process; a second call joins the running one. */
export function syncGoogle(store: Store, api: CalendarApi, options: SyncOptions): Promise<SyncResult> {
  running ??= withSyncJournal(options.statePath, async () => {
    try {
      return await doSync(store, api, options);
    } catch (e) {
      if (!(e instanceof ReconcileCalendarWrite)) throw e;
      return doSync(store, api, options); // Pull verified pending writes once before claiming success.
    }
  }).finally(() => (running = null));
  return running;
}

async function doSync(store: Store, api: CalendarApi, options: SyncOptions): Promise<SyncResult> {
  const timeZone = options.timeZone ?? localTimeZone();
  const now = options.now ?? (() => new Date());
  // Unlike the status display, sync must fail closed if the existing journal cannot be read.
  let state: SyncState;
  try {
    state = readWritableState(options.statePath);
  } catch {
    throw new Error("Could not read the Google Calendar sync journal. No Calendar changes were made.");
  }
  const saveState = () => writeJson(options.statePath, state, true);

  /* 1. the dedicated calendar */
  let calendarId = store.getGoogleSettings().calendar_id;
  const unsettled = Object.keys(state.pending_inserts ?? {}).length || Object.keys(state.pending_patches ?? {}).length;
  const recoverBeforeSwitch = () => new Error("Google Calendar still has pending writes for the previous calendar. Resolve them before switching calendars.");
  if (unsettled && state.calendar_id !== calendarId) throw recoverBeforeSwitch();
  if (!calendarId || !(await api.calendarExists(calendarId))) {
    if (unsettled) throw recoverBeforeSwitch();
    calendarId = (await api.createCalendar(CALENDAR_NAME, timeZone)).id;
    store.updateGoogleSettings({ calendar_id: calendarId });
    state = { ...emptyState(), calendar_id: calendarId };
    const stale = store.listEvents().filter((e) => e.google_id);
    store.linkGoogleEvents(new Map(stale.map(e => [e.id, { previous: e.google_id, next: null }])), "reset Google ids (new calendar)");
    saveState();
  } else if (state.calendar_id && state.calendar_id !== calendarId) {
    state = emptyState();
    const stale = store.listEvents().filter((e) => e.google_id);
    store.linkGoogleEvents(new Map(stale.map(e => [e.id, { previous: e.google_id, next: null }])), "reset Google ids (new calendar)");
  }
  state.calendar_id = calendarId;
  const pending = (state.pending_inserts ??= {});
  const patches = (state.pending_patches ??= {});

  /* 2. pull changes made in Google */
  let changes;
  try {
    changes = await api.listChanges(calendarId, state.sync_token);
  } catch (e) {
    if (!(e instanceof GoogleApiError && e.status === 410)) throw e;
    changes = await api.listChanges(calendarId, null); // sync token expired → full list
  }
  const onPull = new Map(changes.items.map(g => [g.id, g]));
  for (const [key, intent] of Object.entries(pending)) {
    let found = onPull.get(intent.google_id);
    if (!found) {
      try {
        found = await api.get(calendarId, intent.google_id);
      } catch (e) {
        if (gone(e)) continue; // Retry the same ID, never invent a second one.
        throw e;
      }
      changes.items.push(found);
    }
    state.pushed[key] = acknowledgeWrite(key, intent, found);
    delete pending[key];
  }
  const unacknowledged = new Map<string, GEvent>();
  for (const [key, intent] of Object.entries(patches)) {
    let found = onPull.get(intent.google_id);
    if (!found) {
      try {
        found = await api.get(calendarId, intent.google_id);
      } catch (e) {
        if (!gone(e)) throw e;
        continue; // The next PATCH will confirm whether a replacement is required.
      }
      changes.items.push(found);
    }
    if (found.id !== intent.google_id) throw new Error("Google returned an unexpected event ID.");
    const properties = found.extendedProperties?.private;
    const observed = properties?.[WRITE_HASH];
    if (found.status !== "cancelled" && observed && Object.hasOwn(intent.attempts, observed)) {
      state.pushed[key] = acknowledgeWrite(key, intent, found);
      delete patches[key];
    } else if (!properties?.[KEY] || properties[KEY] === key) {
      unacknowledged.set(key, found);
    }
  }
  const local = store.listEvents();
  const byId = new Map(local.map((e) => [e.id, e]));
  const byGoogle = new Map<string, ScheduleEvent>();
  const receiptKeys = new Map([...Object.entries(patches), ...Object.entries(state.pushed)].map(([key, receipt]) => [receipt.google_id, key]));
  const retired = new Set([...Object.values(state.pushed), ...Object.values(pending)].map(write => write.replaces));
  for (const event of local) {
    const key = `event:${event.id}`;
    const id = pending[key]?.google_id ?? currentGoogleId(event, state.pushed[key]);
    if (id) byGoogle.set(id, event);
  }
  const taken = new Set(byId.keys());
  const upsert = new Map<string, ScheduleEvent>();
  const remove = new Set<string>();

  for (const g of changes.items) {
    const key = g.extendedProperties?.private?.[KEY] ?? receiptKeys.get(g.id);
    if (key && !key.startsWith("event:")) {
      if (g.status === "cancelled" && !pending[key] && state.pushed[key]?.google_id === g.id) delete state.pushed[key];
      continue;
    }
    // The logical key survives replacement; only the current provider ID can update or delete this row.
    const mine = byGoogle.get(g.id);
    if (key && mine && key !== `event:${mine.id}`) continue;
    const googleNewer = (ev: ScheduleEvent) => (g.updated ?? "") > ev.updated;
    if (g.status === "cancelled") {
      if (mine) {
        const receipt = state.pushed[`event:${mine.id}`];
        // Google can return an ID-only deletion. Honor it only for an acknowledged, unchanged event.
        if (g.updated ? googleNewer(mine) : receipt?.google_id === g.id && receipt.hash === hashOf(toGoogle(mine, timeZone))) remove.add(mine.id);
      }
      continue;
    }
    const fields = fromGoogle(g, timeZone);
    if (!fields) continue;
    // The next incremental pull includes our own writes. Their server timestamp can
    // postdate a local edit made while the request was outstanding.
    if (mine) {
      const receipt = state.pushed[`event:${mine.id}`];
      if (receipt?.google_id === g.id && (!g.updated || !receipt.updated || receipt.updated === g.updated) &&
          (receipt.pull_hash ? receipt.pull_hash === hashFields(fields) :
            receipt.hash === hashOf(toGoogle({ ...mine, ...fields }, timeZone)))) continue;
    }
    if (!mine) {
      if (key || retired.has(g.id)) continue; // retired/deleted here; don't import as a fresh event
      const id = store.newEventId(fields.date, fields.title, taken);
      taken.add(id);
      upsert.set(id, { id, ...fields, links: [], google_id: g.id, updated: g.updated ?? now().toISOString() });
    } else if (!sameFields(mine, fields) && googleNewer(mine)) {
      upsert.set(mine.id, { ...mine, ...fields, google_id: g.id, updated: g.updated! });
    }
  }
  const pulled = upsert.size || remove.size ? store.applyEventSync({ upsert: [...upsert.values()], remove: [...remove] }, "sync from Google Calendar", byId) : 0;
  state.sync_token = changes.nextSyncToken || null;

  /* 3. push the app's view */
  const want = desired(store, timeZone, store.today());
  const idUpdates = new Map<string, { previous: string | null; next: string }>();
  let pushed = 0;
  let removed = 0;
  let reconcile = false;

  try {
    for (const [key, { body, event }] of want) {
      const hash = hashOf(body);
      const prev = state.pushed[key];
      // A fallback insert can succeed before the local batch commits.
      const localId = event?.google_id;
      const gid = event ? currentGoogleId(event, prev) : prev?.google_id;
      if (!pending[key] && !patches[key] && gid && prev?.hash === hash && prev.google_id === gid) {
        if (event && event.google_id !== gid) idUpdates.set(event.id, { previous: event.google_id, next: gid });
        continue;
      }
      const fields = { hash, pull_hash: projectedHash(body, timeZone) };
      let receipt: PushReceipt | undefined;
      if (gid && !pending[key]) {
        const old = patches[key];
        const intent = old?.google_id === gid ? old : { google_id: gid, replaces: localId !== gid ? (localId ?? prev?.replaces) : prev?.replaces, attempts: {} };
        const stamped = recordAttempt(intent, hash, fields.pull_hash, body);
        patches[key] = intent;
        saveState();
        try {
          receipt = acknowledgeWrite(key, intent, await api.patch(calendarId, gid, stamped));
          delete patches[key];
          pushed++;
        } catch (e) {
          if (!gone(e)) throw e;
          delete patches[key];
        }
      }
      if (!receipt) {
        const intent = pending[key] ?? { google_id: randomUUID().replaceAll("-", ""), replaces: localId ?? gid, attempts: {} };
        const stamped = recordAttempt(intent, hash, fields.pull_hash, body);
        pending[key] = intent;
        saveState(); // Commit the intent before issuing a potentially ambiguous HTTP request.
        try {
          const saved = await api.insert(calendarId, { ...stamped, id: intent.google_id });
          receipt = acknowledgeWrite(key, intent, saved);
          pushed++;
        } catch (e) {
          if (!(e instanceof GoogleApiError && e.status === 409)) throw e;
          // A retry collided with the exact pending ID. Never claim an unrelated event.
          acknowledgeWrite(key, intent, await api.get(calendarId, intent.google_id));
          reconcile = true;
          continue; // Keep the intent until the next pull has evaluated potential external edits.
        }
        delete pending[key];
      }
      state.pushed[key] = receipt;
      if (event && event.google_id !== receipt.google_id) idUpdates.set(event.id, { previous: event.google_id, next: receipt.google_id });
    }
    for (const [key, prev] of Object.entries(state.pushed)) {
      if (want.has(key)) continue;
      await api.remove(calendarId, prev.google_id);
      delete state.pushed[key];
      delete patches[key];
      removed++;
    }
    for (const [key, g] of unacknowledged) {
      if (!patches[key] || !key.startsWith("event:") || want.has(key) ||
          store.listEvents().some(event => key === `event:${event.id}`)) continue;
      // This imported row already had the exact provider ID before its first tagging PATCH.
      // Its local deletion is authoritative even if Google never accepted the tag.
      if (g.status !== "cancelled") { await api.remove(calendarId, g.id); removed++; }
      delete patches[key];
    }
    store.linkGoogleEvents(idUpdates, "link events to Google Calendar");
    if (reconcile) throw new ReconcileCalendarWrite("Google Calendar is confirming recent changes. Try syncing again.");
    state.last_sync = now().toISOString();
  } finally {
    // Retain acknowledged writes even if a later request or the local link fails.
    // The cursor describes the pull already applied above. Only success advances last_sync.
    saveState();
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
