import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@tesseract/core";
import { expect, it, vi } from "vitest";
import { googlePaths, googleService, saveToken, type CalendarApi } from "../src/index.ts";

it("drains an admitted automatic Calendar sync and stops admitting work before shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tesseract-gcal-shutdown-"));
  vi.useFakeTimers();
  try {
    const store = new Store({ dataDir: dir, agent: "test" });
    const options = { dir: join(dir, "config") };
    saveToken(googlePaths(options.dir), { access_token: "fixture", refresh_token: "fixture", expires_at: Date.now() + 3_600_000 });
    let finish!: (value: { id: string }) => void;
    const gate = new Promise<{ id: string }>((resolve) => { finish = resolve; });
    const createCalendar = vi.fn(() => gate);
    const api: CalendarApi = {
      createCalendar,
      calendarExists: async () => true,
      listChanges: async () => ({ items: [], nextSyncToken: "fixture" }),
      listRange: async () => [],
      get: async () => { throw new Error("unexpected get"); },
      insert: async () => { throw new Error("unexpected insert"); },
      patch: async () => { throw new Error("unexpected patch"); },
      remove: async () => {},
    };
    const google = googleService(store, { ...options, api });
    google.startAutoSync(1);
    expect(createCalendar).toHaveBeenCalledTimes(1);
    const joined = google.sync();
    let stopped = false;
    const stopping = google.stopSync().then(() => { stopped = true; });
    expect(vi.getTimerCount()).toBe(0);
    await expect(google.sync()).rejects.toThrow("Google Calendar sync is stopping.");
    google.startAutoSync(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).toBe(false);
    expect(createCalendar).toHaveBeenCalledTimes(1);
    finish({ id: "calendar-fixture" });
    await joined;
    await stopping;
    expect(store.getGoogleSettings().calendar_id).toBe("calendar-fixture");
    expect(google.status().last_sync).toBeTruthy();
    expect(stopped).toBe(true);
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
