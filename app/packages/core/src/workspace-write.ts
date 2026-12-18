import { lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isManagedRecord } from "./backup.ts";
import { ACTIVITY_LOG, PENDING_LOG } from "./config.ts";
import { BrainError } from "./errors.ts";
import { readText, writeAtomic } from "./files.ts";
import type { ActivityEntry, FileChange } from "./store.ts";

const activityEntry = z.looseObject({
  id: z.string(),
  ts: z.string(),
  agent: z.string(),
  action: z.enum(["create", "update", "delete", "undo"]),
  entity: z.string(),
  summary: z.string(),
  files: z.array(z.looseObject({
    path: z.string(),
    before: z.string().nullable(),
    after: z.string().nullable(),
  })).min(1),
});

function conflict(): never {
  throw new BrainError("CONFLICT", "Cannot safely apply this workspace change. Check the activity log and any pending change.");
}

function regularFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) conflict();
  return stat;
}

function parseLog(text: string | null): ActivityEntry[] {
  if (!text) return [];
  try {
    return text.split("\n").filter(line => line.trim()).map(line => activityEntry.parse(JSON.parse(line)));
  } catch {
    // JSON and schema errors can contain private record contents.
    conflict();
  }
}

/** GUI, local HTTP and independent stdio agents share the same Markdown and YAML workspace. */
export class WorkspaceWriter {
  readonly #root: string;
  readonly #log: string;
  readonly #pending: string;
  readonly #readOnly: boolean;
  readonly #failFastWhenBusy: boolean = false;
  #locked = false;
  #noWaitUntil = 0;

  constructor(dataDir: string, readOnly = false, failFastWhenBusy = false) {
    this.#root = dataDir;
    this.#log = join(dataDir, ACTIVITY_LOG);
    this.#pending = join(dataDir, PENDING_LOG);
    this.#readOnly = readOnly;
    // Keep the bounded recovery wait before a service starts accepting requests.
    if (this.#hasPending()) this.run(() => {});
    this.#failFastWhenBusy = failFastWhenBusy;
  }

  #hasPending(): boolean {
    return !!lstatSync(this.#pending, { throwIfNoEntry: false });
  }

  /** Retry the disk read under the lock if a writer was interrupted before or during it.
   * Keep ordinary reads available in read-only workspaces without creating a lock file. */
  read<T>(load: () => T): T {
    if (this.#locked) return load();
    if (!this.#hasPending()) {
      const result = load();
      if (!this.#hasPending()) return result;
    }
    return this.run(load);
  }

  /** Hold the OS-backed SQLite writer lock from the first read through the activity update.
   * No records live in this database. Closing it or losing the process releases the lock. */
  run<T>(change: () => T): T {
    if (this.#readOnly) throw new BrainError("RULE", "A read-only workspace cannot apply or recover changes.");
    if (this.#locked) conflict();
    const dir = dirname(this.#log);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) conflict();
    const lock = join(dir, "writer.sqlite");
    if (regularFile(lock)?.size) conflict();
    const db = new DatabaseSync(lock);
    try {
      // Services cannot block their event loop on another process. One-off
      // callers still get one bounded synchronous wait per burst.
      const wait = this.#failFastWhenBusy || performance.now() < this.#noWaitUntil ? 0 : 750;
      try {
        // Only the empty lock database uses an in-memory journal.
        db.exec("PRAGMA busy_timeout = " + wait + "; PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE");
      } catch (error) {
        if ((error as { errcode?: number }).errcode === 5) {
          this.#noWaitUntil = performance.now() + 250;
          throw new BrainError("CONFLICT", "Another process is updating this workspace. Try again.");
        }
        throw error;
      }
      this.#noWaitUntil = 0;
      this.#locked = true;
      if (regularFile(this.#pending)) this.#recover();
      return change();
    } finally {
      this.#locked = false;
      db.close();
    }
  }

  history(): ActivityEntry[] {
    return this.read(() => {
      if (lstatSync(dirname(this.#log), { throwIfNoEntry: false })?.isDirectory() === false) conflict();
      regularFile(this.#log);
      return parseLog(readText(this.#log, true));
    });
  }

  /** Check both undo and crash recovery before following paths from disk. A workspace
   * root may be an alias, but its activity and data files must stay inside that root. */
  checkPaths({ action, entity, files }: ActivityEntry): void {
    const folderChange = (action === "delete" || action === "undo") &&
      /^(projects|learning)\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entity) &&
      files.some(f => f.path === entity + (entity.startsWith("projects/") ? "/project.md" : "/learning.md"));
    const seen = new Set<string>();
    for (const { path, before, after } of files) {
      // deleteEntity includes extra files in the deleted subtree, even those excluded from backups.
      const extra = folderChange && path.startsWith(entity + "/") && (before === null || after === null);
      if (!extra && !isManagedRecord(path) && path !== "schedule/google.yaml") conflict();
      const key = process.platform === "win32" ? path.toLowerCase() : path;
      if (seen.has(key) || before === after) conflict();
      seen.add(key);
      let current = this.#root;
      const parts = path.split("/");
      for (const [i, part] of parts.entries()) {
        if (!part || part === "." || part === ".." || /[\\:\0]/.test(part)) conflict();
        if (process.platform === "win32" && /[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) conflict();
        current = join(current, part);
        if (i === parts.length - 1) regularFile(current);
        else if (lstatSync(current, { throwIfNoEntry: false })?.isDirectory() === false) conflict();
      }
    }
  }

  commit(entry: ActivityEntry, limit: number): void {
    if (!this.#locked) throw new Error("Workspace write outside a mutation");
    this.checkPaths(entry);
    const log = [...this.history(), entry].slice(-Math.max(0, limit));
    // The prospective log already contains all before-images. Its final rename is
    // the commit point, so a process exit leaves either a rollback record or a committed log.
    writeAtomic(this.#pending, log.map(e => JSON.stringify(e)).join("\n") + "\n");
    try {
      for (const file of entry.files) writeAtomic(join(this.#root, file.path), file.after);
      renameSync(this.#pending, this.#log);
    } catch (error) {
      this.#rollback(entry.files);
      throw error;
    }
  }

  #recover(): void {
    const text = readText(this.#pending, true);
    if (!text?.endsWith("\n")) conflict();
    const proposed = parseLog(text);
    if (!proposed.length) conflict();
    const committed = this.history();
    if (isDeepStrictEqual(committed, proposed)) {
      rmSync(this.#pending);
      return;
    }
    const entry = proposed.pop();
    if (!entry || committed.some(e => e.id === entry.id)) conflict();
    // The retained part of the log must be a suffix of the last committed history.
    if (proposed.length && !isDeepStrictEqual(committed.slice(-proposed.length), proposed)) conflict();
    this.checkPaths(entry);
    this.#rollback(entry.files);
  }

  #rollback(files: FileChange[]): void {
    // Check all files before restoring any. A second interruption here is safe to retry.
    const changed = files.filter(file => {
      const current = readText(join(this.#root, file.path), true);
      if (current === file.before) return false;
      if (current !== file.after) conflict();
      return true;
    });
    for (const file of changed) writeAtomic(join(this.#root, file.path), file.before);
    rmSync(this.#pending);
  }
}
