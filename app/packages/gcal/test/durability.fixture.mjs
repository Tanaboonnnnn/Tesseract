/** Disposable provider state on disk; never communicates with Google. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "@tesseract/core";
import { GoogleApiError, readState, syncGoogle, withSyncJournal } from "../src/index.ts";

const [, , dir, mode = "parent"] = process.argv;
const dataDir = join(dir, "data");
const statePath = join(dir, "state.json");
const remotePath = join(dir, "remote.json");
const now = () => new Date("2026-11-23T12:00:00Z");
if (mode === "parent") cpSync(fileURLToPath(new URL("../../../fixtures/sample-data", import.meta.url)), dataDir, { recursive: true });
const store = new Store({ dataDir, now, agent: "calendar-fixture" });
const remote = () => existsSync(remotePath) ? JSON.parse(readFileSync(remotePath, "utf8")) : null;
const child = next => spawnSync(process.execPath, [process.argv[1], dir, next], { encoding: "utf8" });
const api = {
  calendarExists: async () => true,
  listChanges: async () => ({ items: remote() ? [remote()] : [], nextSyncToken: "1" }),
  get: async (_calendar, id) => {
    const event = remote();
    if (id !== event?.id) throw new GoogleApiError(404, "not found");
    return event;
  },
  insert: async (_calendar, body) => {
    if (remote()) throw new Error("duplicate event insert");
    assert.match(body.id, /^[0-9a-v]{5,1024}$/);
    writeFileSync(remotePath, JSON.stringify({ ...body, status: "confirmed", updated: "2026-11-24T00:00:00Z" }), { flush: true });
    process.exit(71); // Simulate an abrupt process exit after acceptance but before acknowledgement.
  },
  patch: async (_calendar, id, data) => {
    const event = remote();
    assert.equal(id, event?.id);
    const updated = { ...event, ...data, id, updated: "2026-11-25T00:00:00Z" };
    writeFileSync(remotePath, JSON.stringify(updated));
    return updated;
  },
};
const run = () => syncGoogle(store, api, { statePath, timeZone: "UTC", now });
if (mode === "worker") {
  await run();
  throw new Error("worker did not reach the intended boundary");
} else if (mode === "contender") {
  await assert.rejects(run(), /already running in another process/);
} else {
  store.updateGoogleSettings({ calendar_id: "mock-calendar", push: { events: true, task_dues: false, course_slots: false, exams: false } });
  const local = store.addEvent({ title: "In flight", date: "2026-11-25" });
  await withSyncJournal(statePath, async () => {
    const attempt = child("contender");
    assert.equal(attempt.status, 0, attempt.stderr);
    assert.equal(remote(), null);
  });
  const interrupted = child("worker");
  assert.equal(interrupted.status, 71, interrupted.stderr);
  const id = remote().id;
  assert.equal(store.getEvent(local.id).google_id, null);
  assert.equal(readState(statePath).pending_inserts[`event:${local.id}`].google_id, id);
  store.updateEvent(local.id, { title: "After restart" });
  await run();
  assert.equal(remote().id, id);
  assert.equal(remote().summary, "After restart");
  assert.equal(store.getEvent(local.id).google_id, id);
  assert.equal(store.getEvent(local.id).title, "After restart");
  assert.deepEqual(readState(statePath).pending_inserts, {});
}
