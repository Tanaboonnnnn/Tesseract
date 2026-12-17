/**
 * Local projection for desktop Drive sync. No account or network access.
 * A part key names a logical component, never a destination supplied by Drive.
 * The transport authenticates/checksums bytes; this boundary independently
 * validates the data model before returning a usable workspace.
 */
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { workspaceRecordSchema } from "./backup.ts";
import { CLASSROOM_SQL_SCHEMA } from "./classroom.ts";
import { DATA_FOLDERS } from "./config.ts";
import { capture, localAsset } from "./desktop-import.ts";
import { checkedDriveWorkspaceRoot } from "./drive-workspace-path.ts";
import { ImportFailure, inspectClassroom, projection, requireImport as check } from "./desktop-import-db.ts";

export type DriveSummary = {
  courses: number; notes: number; attempts: number; attachments: number; records: number;
};
export type DriveSnapshot = {parts: {key: string; bytes: Buffer}[]; summary: DriveSummary};

const MiB = 1024 * 1024;
const VERSION = ".tesseract-drive-v1", FORMAT = "tesseract-drive-workspace/1\n";
const POINTER = ".fieldbook-resume.json";
const tableKey = (table: string) => ".classroom/" + table + ".jsonl";
const tableHeader = (table: string, fields: string) => JSON.stringify([table, fields]) + "\n";
const MAX_PARTS = 20_000, MAX_ROWS = 250_000, MAX_ROW_BYTES = 2 * MiB;
const MAX_TOTAL = 512 * MiB, MAX_CLASSROOM = 256 * MiB;
const invalid = "INVALID_DRIVE_SNAPSHOT";
const tooLarge = "LIMIT_EXCEEDED";

function sanitize(error: unknown): ImportFailure {
  if (error instanceof ImportFailure) return error;
  const {code, errcode} = (error ?? {}) as {code?:string; errcode?:number};
  if (code === "ENOSPC" || code === "EDQUOT" || errcode === 13) return new ImportFailure("NOT_ENOUGH_SPACE");
  if (code === "EACCES" || code === "EPERM") return new ImportFailure("ACCESS_DENIED");
  if (code === "ENOENT") return new ImportFailure("SOURCE_MISSING_OR_CHANGED");
  if (errcode === 5) return new ImportFailure("SOURCE_BUSY");
  // I/O, SQL, JSON and schema exceptions may contain local paths or private text.
  return new ImportFailure(invalid);
}

const tables = new Set(projection.map(([table]) => tableKey(table)));
function byteLimit(key: string) {
  check(typeof key === "string" && key.length > 0 && Buffer.byteLength(key) < 1024 &&
    !/[\x00-\x1f\x7f]/.test(key) && Buffer.from(key).toString() === key, invalid);
  if (key === VERSION) return FORMAT.length;
  if (key === POINTER) return 1024;
  if (tables.has(key)) return MAX_CLASSROOM;
  if (workspaceRecordSchema(key)) return 2 * MiB;
  localAsset(key); // Strict, non-hidden, portable inbox/attachments leaf or throws.
  return 32 * MiB;
}

function componentMap(parts: DriveSnapshot["parts"]): Map<string, Buffer> {
  check(Array.isArray(parts) && parts.length > 0 && parts.length <= MAX_PARTS, invalid);
  const files = new Map<string, Buffer>(), aliases = new Set<string>();
  let total = 0, classroom = 0, n = 0;
  for (const part of parts) {
    check(part && Buffer.isBuffer(part.bytes), invalid);
    const {key, bytes} = part;
    check(bytes.length <= byteLimit(key) && (total += bytes.length) <= MAX_TOTAL, tooLarge);
    const alias = key.normalize("NFKC").toLowerCase();
    check(!aliases.has(alias), "PATH_COLLISION");
    aliases.add(alias);
    if (tables.has(key)) {
      check((classroom += bytes.length) <= MAX_CLASSROOM, tooLarge);
      n++;
    }
    files.set(key, bytes);
  }
  check(files.get(VERSION)?.equals(Buffer.from(FORMAT)) && (n === 0 || n === tables.size), invalid);
  return files;
}

type Scalar = string | number | null;
function validRow(values: unknown, count: number): values is Scalar[] {
  return Array.isArray(values) && values.length === count && Number.isSafeInteger(values[0]) && values[0] > 0 &&
    values.every(v => v === null || Number.isSafeInteger(v) || typeof v === "string" && !v.includes("\0"));
}

/** Use the caller's handle during fast-forward validation. No second open
 * (even raw fs reads can release POSIX locks held by a SQLite connection). */
export function driveTableBytes(db: DatabaseSync, table: typeof projection[number][0], maxBytes = MAX_CLASSROOM): Buffer {
  const entry = projection.find(([candidate]) => candidate === table);
  check(entry, "INVALID_CLASSROOM");
  const fields = entry[1], names = fields.split(",");
  const lines = [Buffer.from(tableHeader(table, fields))];
  let remaining = Math.min(maxBytes, MAX_CLASSROOM) - lines[0]!.length;
  check(remaining >= 0, tooLarge);
  for (const row of db.prepare("SELECT " + fields + " FROM " + table + " ORDER BY rowid").iterate()) {
    const values = names.map(name => row[name]);
    check(validRow(values, names.length), "INVALID_CLASSROOM");
    const line = Buffer.from(JSON.stringify(values) + "\n");
    check(lines.length <= MAX_ROWS && line.length <= MAX_ROW_BYTES && (remaining -= line.length) >= 0, tooLarge);
    lines.push(line);
  }
  return Buffer.concat(lines);
}

// The validated private rollback spool is immutable, and only named logical
// values go over the wire. Never send unused DB pages, indices, SQL or journals.
function readTables(spool: string, parts: DriveSnapshot["parts"], available: number) {
  const url = pathToFileURL(spool);
  url.searchParams.set("immutable", "1");
  url.searchParams.set("mode", "ro");
  const db = new DatabaseSync(url.href, {readOnly:true, allowExtension:false});
  let remaining = Math.min(MAX_CLASSROOM, available);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
    // Capture already validated this immutable spool. Creating a canonical DB
    // before the first application transaction adds no logical Classroom state.
    if (!projection.some(([table]) => db.prepare("SELECT 1 FROM " + table + " LIMIT 1").get())) return;
    for (const [table] of projection) {
      const bytes = driveTableBytes(db, table, remaining);
      parts.push({key:tableKey(table), bytes});
      remaining -= bytes.length;
    }
  } finally { db.close(); }
}

/** Synchronous counterpart for use inside a workspace transaction. */
export function captureDriveSnapshotSync(dataDir: string): DriveSnapshot {
  try {
    const root = checkedDriveWorkspaceRoot(dataDir);
    const temp = fs.realpathSync.native(os.tmpdir());
    const relative = path.relative(root, temp);
    check(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative), "OVERLAP");
    const scratch = fs.mkdtempSync(path.join(temp, "tesseract-drive-capture-"));
    try {
      const spool = path.join(scratch, "closed-input");
      const parts: DriveSnapshot["parts"] = [{key:VERSION, bytes:Buffer.from(FORMAT)}];
      const first = capture(root, spool, undefined, {write(key, bytes) { parts.push({key, bytes}); }});
      check(!first.counts.activeVisuals, "ACTIVE_VISUALS_UNSUPPORTED");
      // Same inode, size, mtime/ctime, bytes, references and no pending writes
      // before and after reading. No live database handle or recovery on export.
      check(capture(root, undefined, undefined, {}).digest === first.digest, "SOURCE_CHANGED");
      if (first.classroom) {
        try {
          Object.assign(first.counts, inspectClassroom(spool, first.resume));
        } catch (error) {
          if (!first.resume || !(error instanceof ImportFailure) || error.code !== "INVALID_RESUME") throw error;
          // Trash/publish can leave a syntactically valid cursor that the app
          // no longer displays. Nothing changes on disk; a remote snapshot
          // including that cursor still fails exact re-export on restore.
          Object.assign(first.counts, inspectClassroom(spool, null));
          const index = parts.findIndex(p => p.key === POINTER);
          if (index !== -1) parts.splice(index, 1);
        }
        readTables(spool, parts, MAX_TOTAL - parts.reduce((n,p) => n + p.bytes.length, 0));
      }
      componentMap(parts);
      const {courses, attempts, assets, records} = first.counts;
      const notes = parts.filter(p => p.key.startsWith("notes/")).length;
      return {
        parts: parts.sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
        summary: {courses, notes, attempts, attachments: assets, records},
      };
    } finally { fs.rmSync(scratch, {recursive:true, force:true}); }
  } catch (error) { throw sanitize(error); }
}

export async function captureDriveSnapshot(dataDir: string): Promise<DriveSnapshot> {
  return captureDriveSnapshotSync(dataDir);
}

function rebuildTables(root: string, parts: Map<string, Buffer>) {
  const dir = path.join(root, ".classroom");
  fs.mkdirSync(dir, {mode:0o700});
  const filename = path.join(dir, "classroom.sqlite");
  fs.closeSync(fs.openSync(filename, "wx", 0o600));
  const db = new DatabaseSync(filename, {allowExtension:false});
  const decoder = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true});
  let rows = 0;
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA page_size=4096; PRAGMA max_page_count=65536; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;");
    db.exec(CLASSROOM_SQL_SCHEMA);
    for (const [table, fields] of projection) {
      const bytes = parts.get(tableKey(table))!;
      const header = Buffer.from(tableHeader(table, fields));
      check(bytes.subarray(0, header.length).equals(header), invalid);
      const names = fields.split(",");
      // Identifiers come exclusively from the same compile-time projection as
      // the offline importer. No SQL, file path or identifier is read from JSON.
      const put = db.prepare("INSERT INTO " + table + "(" + fields + ") VALUES (" + names.map(()=>"?").join(",") + ")");
      let last = 0;
      for (let start = header.length; start < bytes.length;) {
        const end = bytes.indexOf(10, start);
        check(end > start && end + 1 - start <= MAX_ROW_BYTES, invalid);
        check(++rows <= MAX_ROWS, tooLarge);
        const values: unknown = JSON.parse(decoder.decode(bytes.subarray(start, end)));
        check(validRow(values, names.length) && Number(values[0]) > last, invalid);
        last = Number(values[0]);
        put.run(...values);
        start = end + 1;
      }
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}

/**
 * Never overlays a workspace. Reopen the exclusive private sibling and compare
 * its entire re-export, not just the remote summary, before allowing promotion.
 */
export async function stageDriveSnapshot(dataDir: string, snapshot: DriveSnapshot): Promise<{path:string; summary:DriveSummary}> {
  try {
    const root = checkedDriveWorkspaceRoot(dataDir);
    const parts = componentMap(snapshot?.parts);
    const stage = fs.mkdtempSync(path.join(path.dirname(root), "tesseract-drive-recovery-"));
    const id = fs.lstatSync(stage, {bigint:true});
    let complete = false;
    try {
      checkedDriveWorkspaceRoot(stage);
      for (const name of DATA_FOLDERS) fs.mkdirSync(path.join(stage, name), {mode:0o700});
      for (const [key, bytes] of parts) {
        if (key === VERSION || tables.has(key)) continue;
        const target = path.join(stage, key);
        fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700});
        fs.writeFileSync(target, bytes, {flag:"wx", mode:0o600, flush:true});
      }
      if (parts.has(tableKey("revisions"))) rebuildTables(stage, parts);
      // The same strict links, asset magic, Classroom schema, history, resume,
      // question-hash and scoring checks as on export must pass on disk.
      const actual = captureDriveSnapshotSync(stage);
      check(actual.parts.length === parts.size && actual.parts.every(p => parts.get(p.key)?.equals(p.bytes)), "OUTPUT_MISMATCH");
      complete = true;
      return {path:stage, summary:actual.summary};
    } finally {
      if (!complete) {
        const current = fs.lstatSync(stage, {bigint:true, throwIfNoEntry:false});
        if (current?.isDirectory() && current.dev === id.dev && current.ino === id.ino) {
          fs.rmSync(stage, {recursive:true, force:true});
        }
      }
    }
  } catch (error) { throw sanitize(error); }
}
