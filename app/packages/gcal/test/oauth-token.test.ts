import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@tesseract/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accessToken, googlePaths, googleService, loadToken, saveToken, type GooglePaths } from "../src/index.ts";

let dir: string;
let paths: GooglePaths;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tesseract-calendar-token-"));
  paths = googlePaths(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const valid = { access_token: "access-fixture", refresh_token: "refresh-fixture", expires_at: 0 };

it.each([
  ["bad JSON", "{"],
  ["an array", "[]"],
  ["a partial file", JSON.stringify({ expires_at: 8_000_000_000_000 })],
  ["a nonnumeric expiry", JSON.stringify({ ...valid, expires_at: "9000" })],
  ["an overflowing expiry", '{"access_token":"fixture","refresh_token":"fixture","expires_at":1e999}'],
  ["an empty refresh token", JSON.stringify({ ...valid, refresh_token: "" })],
  ["a placeholder access token", JSON.stringify({ ...valid, access_token: "undefined" })],
  ["a multiline access token", JSON.stringify({ ...valid, access_token: "access\nfixture" })],
])("does not use or overwrite %s", async (_category, bytes) => {
  writeFileSync(paths.token, bytes);
  const fetchFn = vi.fn();
  const service = googleService(new Store({ dataDir: dir, agent: "test" }), { dir, fetchFn });
  expect(service.status().connected).toBe(false);
  expect(loadToken(paths)).toBeNull();
  await expect(accessToken(paths, fetchFn)).rejects.toThrow("Google Calendar is not connected");
  expect(fetchFn).not.toHaveBeenCalled();
  expect(readFileSync(paths.token, "utf8")).toBe(bytes);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("does not replace a token file the process cannot read", async () => {
  const bytes = JSON.stringify({ ...valid, expires_at: Date.now() + 3_600_000 });
  writeFileSync(paths.token, bytes, { mode: 0o600 });
  chmodSync(paths.token, 0);
  try {
    const fetchFn = vi.fn();
    expect(loadToken(paths)).toBeNull();
    await expect(accessToken(paths, fetchFn)).rejects.toThrow("Google Calendar is not connected");
    expect(fetchFn).not.toHaveBeenCalled();
  } finally {
    chmodSync(paths.token, 0o600);
  }
  expect(readFileSync(paths.token, "utf8")).toBe(bytes);
});

it("reuses a valid old token while fresh and retains its refresh token after renewal", async () => {
  const fetchFn = vi.fn(async () => Response.json({ access_token: "renewed-fixture", expires_in: "1800" }));
  saveToken(paths, { ...valid, expires_at: Date.now() + 120_000 });
  expect(await accessToken(paths, fetchFn)).toBe(valid.access_token);
  expect(fetchFn).not.toHaveBeenCalled();

  saveToken(paths, valid);
  writeFileSync(paths.client, JSON.stringify({ installed: { client_id: "fixture", client_secret: "fixture" } }));
  expect(await accessToken(paths, fetchFn)).toBe("renewed-fixture");
  expect(fetchFn).toHaveBeenCalledTimes(1);
  expect(loadToken(paths)).toMatchObject({ access_token: "renewed-fixture", refresh_token: valid.refresh_token });
});

it.each([{}, { access_token: "new-fixture", expires_in: "bad" }])("does not replace a saved token with a malformed refresh response: %j", async (body) => {
  saveToken(paths, valid);
  const before = readFileSync(paths.token, "utf8");
  writeFileSync(paths.client, JSON.stringify({ installed: { client_id: "fixture", client_secret: "fixture" } }));
  const fetchFn = vi.fn(async () => Response.json(body));
  await expect(accessToken(paths, fetchFn)).rejects.toThrow(/^Google/);
  expect(fetchFn).toHaveBeenCalledTimes(1);
  expect(readFileSync(paths.token, "utf8")).toBe(before);
});
