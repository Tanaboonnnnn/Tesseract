/**
 * Local, private files for Google Calendar — outside the repo and data folder (never committed):
 *   ~/.tesseract/google-client.json   OAuth client downloaded from Google Cloud (Desktop app)
 *   ~/.tesseract/google-token.json    access + refresh token
 *   ~/.tesseract/google-sync.json     sync cursor and what was pushed (machine-local cache)
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_DIR = join(homedir(), ".tesseract");

export function readJson<T>(path: string, strict = false): T | null {
  if (!strict && !existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as T;
    if (strict && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("Invalid JSON object");
    return value;
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

export function writeJson(path: string, data: unknown, flush = false): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flush });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows: user profile ACLs apply */
  }
}

/** The desktop/server and separate MCP processes can share the same machine journal. */
export async function withSyncJournal<T>(path: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock.sqlite`;
  const stat = lstatSync(lock, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0)) throw new Error("Invalid Google Calendar sync lock.");
  const db = new DatabaseSync(lock);
  try {
    try {
      db.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE");
    } catch (e) {
      if ((e as { errcode?: number }).errcode === 5) throw new Error("Google Calendar sync is already running in another process. Try again.");
      throw e;
    }
    return await run();
  } finally {
    db.close(); // also released by the OS if the process exits before acknowledgement
  }
}

export function removeFile(path: string): void {
  rmSync(path, { force: true });
}

export interface GooglePaths {
  client: string;
  token: string;
  state: string;
}

export function googlePaths(dir = DEFAULT_DIR): GooglePaths {
  return {
    client: join(dir, "google-client.json"),
    token: join(dir, "google-token.json"),
    state: join(dir, "google-sync.json"),
  };
}
