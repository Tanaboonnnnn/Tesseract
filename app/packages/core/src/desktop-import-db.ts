/** Private native importer only. Never open a database handle on the legacy workspace. */
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { CLASSROOM_SQL_SCHEMA, classroomQuestionHash, storedBundle } from "./classroom.ts";

export class ImportFailure extends Error {
  readonly code: string;
  readonly count?: number;
  constructor(code: string, count?: number) { super(code); this.code = code; this.count = count; }
}
export const refuse = (code: string): never => { throw new ImportFailure(code); };
export const requireImport: (ok: unknown, code: string) => asserts ok = (ok, code) => { if (!ok) refuse(code); };
const valid = (x: unknown) => requireImport(x, "INVALID_CLASSROOM");
const hashPattern = /^[0-9a-f]{64}$/;
const iso = (s: unknown) => typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && Number.isFinite(Date.parse(s));
export const projection = [
  ["revisions", "sequence,revision_id,course_id,title,created_at,body,request_id,payload_hash"],
  ["history", "rowid,revision_id"], ["published", "rowid,course_id,revision_id"],
  ["attempts", "rowid,attempt_id,revision_id,lesson_id,question_id,question_hash,answer,score,created_at"],
  ["journal", "rowid,at,action,revision_id"],
] as const;
export const normSchema = (db: DatabaseSync) => JSON.stringify(db.prepare(
  "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name LIMIT 33",
).all().map(r => [r.type,r.name,r.tbl_name,typeof r.sql === "string" ? r.sql.match(/[a-z_][a-z_0-9]*|[0-9]+|[^\s]/gi)?.map(token=>token.toLowerCase()) : r.sql]));
type Counters = { courses: number; revisions: number; attempts: number };
type Ptr = { course: string; lesson: string } | null;

function requireRollbackSpool(file: string) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.alloc(100);
    let n = 0;
    while (n < header.length) {
      const got = readSync(fd, header, n, header.length - n, null);
      valid(got > 0);
      n += got;
    }
    valid(header.subarray(0, 16).equals(Buffer.from("SQLite format 3\0", "ascii")));
    // SQLite format bytes 18 (write version) and 19 (read version): 1 is
    // rollback, 2 is WAL. A WAL main file can pass integrity_check while
    // silently lacking committed rows; an absent -wal is not evidence.
    requireImport(header[18] === 1 && header[19] === 1, "UNSUPPORTED_CLASSROOM_JOURNAL");
  } finally { closeSync(fd); }
}

// Read an immutable private spool, never a potentially live source. Materialize ONLY
// enumerated logical rows into fresh canonical tables. Slack/freelist pages, unknown
// objects, extension SQL, source journals and settings never enter the destination.
export function inspectClassroom(spool: string, resume: Ptr, destination?: string): Counters {
  requireRollbackSpool(spool);
  const u = pathToFileURL(spool); u.searchParams.set("immutable", "1"); u.searchParams.set("mode", "ro");
  const privateSource = new DatabaseSync(u.href, { readOnly:true, allowExtension:false });
  let canonical: DatabaseSync | undefined;
  try {
    if (destination) closeSync(openSync(destination, "wx", 0o600));
    canonical = new DatabaseSync(destination ?? ":memory:");
    canonical.exec(CLASSROOM_SQL_SCHEMA);
    privateSource.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
    requireImport(normSchema(privateSource) === normSchema(canonical) &&
      privateSource.prepare("PRAGMA user_version").get()?.user_version === 0 &&
      privateSource.prepare("PRAGMA application_id").get()?.application_id === 0, "UNSUPPORTED_CLASSROOM_SCHEMA");
    valid(privateSource.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok");
    valid(!privateSource.prepare("PRAGMA foreign_key_check").get());
    const missing = (sql: string) => privateSource.prepare(sql).get() !== undefined;
    valid(!missing("SELECT 1 FROM published p JOIN revisions r USING(revision_id) LEFT JOIN history h USING(revision_id) WHERE p.course_id!=r.course_id OR h.revision_id IS NULL LIMIT 1"));
    // Publishing/restoring atomically creates a history member and sets exactly one
    // pointer per published course (incl. hidden/trashed ones). Rowid resolves tied times.
    valid(!missing("WITH ranked AS (SELECT r.course_id,j.revision_id,ROW_NUMBER() OVER(PARTITION BY r.course_id ORDER BY j.rowid DESC) AS n FROM journal j JOIN revisions r USING(revision_id) WHERE j.action IN ('publish','restore')) SELECT 1 FROM ranked h LEFT JOIN published p USING(course_id) WHERE n=1 AND (p.revision_id IS NULL OR p.revision_id!=h.revision_id) LIMIT 1"));
    valid(!missing("SELECT 1 FROM journal j LEFT JOIN history h USING(revision_id) WHERE j.action IN ('publish','restore') AND h.revision_id IS NULL LIMIT 1"));
    valid(!missing("SELECT 1 FROM attempts a LEFT JOIN history h USING(revision_id) WHERE h.revision_id IS NULL LIMIT 1"));
    valid(!missing("SELECT 1 FROM journal j LEFT JOIN revisions r USING(revision_id) WHERE r.revision_id IS NULL LIMIT 1"));
    valid(!missing("SELECT 1 FROM revisions r WHERE NOT EXISTS(SELECT 1 FROM journal j WHERE j.revision_id=r.revision_id AND j.action='stage') LIMIT 1"));
    valid(!missing("SELECT 1 FROM history h WHERE NOT EXISTS(SELECT 1 FROM journal j WHERE j.revision_id=h.revision_id AND j.action='publish') LIMIT 1"));
    valid(!missing("SELECT 1 FROM journal WHERE action NOT IN ('stage','publish','restore','course-trash','course-recover','draft-trash','draft-recover') LIMIT 1"));
    const bounded = (sql: string) => Number(privateSource.prepare(sql).get()?.n);
    const counts = {courses:bounded("SELECT COUNT(DISTINCT course_id) n FROM revisions"),revisions:bounded("SELECT COUNT(*) n FROM revisions"),attempts:bounded("SELECT COUNT(*) n FROM attempts")};
    const totalRows = projection.reduce((n,[t]) => n+bounded("SELECT COUNT(*) n FROM "+t),0);
    requireImport(totalRows <= 250_000 && counts.revisions <= 25_000, "LIMIT_EXCEEDED");
    const published = resume ? privateSource.prepare("SELECT revision_id FROM published WHERE course_id=?").get(resume.course)?.revision_id : null;
    let resumeOK = !resume;
    if (resume && published) {
      const last = privateSource.prepare("SELECT action FROM journal JOIN revisions USING(revision_id) WHERE course_id=? AND action IN ('course-trash','course-recover') ORDER BY journal.rowid DESC LIMIT 1").get(resume.course);
      requireImport(last?.action !== "course-trash", "INVALID_RESUME");
    }
    // Do not load every bundle/answer into memory. Validate one revision and its
    // indexed attempts at a time, without auto-running any lesson or external URL.
    const attempts = privateSource.prepare("SELECT attempt_id,lesson_id,question_id,question_hash,score,answer,created_at FROM attempts WHERE revision_id=?");
    for (const r of privateSource.prepare("SELECT * FROM revisions ORDER BY sequence").iterate()) {
      valid(typeof r.sequence==="number" && Number.isSafeInteger(r.sequence) && r.sequence>0 &&
        typeof r.revision_id==="string" && /^[a-z0-9-]{1,128}$/i.test(r.revision_id) && typeof r.body==="string" && Buffer.byteLength(r.body)<=512*1024 &&
        iso(r.created_at) && typeof r.payload_hash==="string" && hashPattern.test(r.payload_hash) &&
        typeof r.request_id==="string" && /^[a-zA-Z0-9_-]{1,96}$/.test(r.request_id));
      const bundle = storedBundle(String(r.body));
      valid(bundle.course_id===r.course_id && bundle.title===r.title);
      if (resume && r.revision_id===published) resumeOK=bundle.lessons.some(l=>l.id===resume.lesson);
      for (const a of attempts.iterate(String(r.revision_id))) {
        const q=bundle.lessons.find(l=>l.id===a.lesson_id)?.questions.find(q=>q.id===a.question_id);
        if (!q || classroomQuestionHash(q)!==a.question_hash || typeof a.answer!=="string" || !iso(a.created_at) ||
          typeof a.attempt_id!=="string" || !/^[\w-]{6,96}$/.test(a.attempt_id)) refuse("INVALID_CLASSROOM");
        if (q!.type==="explain") valid(a.score===null && a.answer!.toString().trim().length>0 && a.answer!.toString().length<=4000);
        else {
          const picked: unknown = JSON.parse(String(a.answer));
          valid(Array.isArray(picked) && picked.length>0 && picked.length<=q!.choices.length &&
            picked.every((v,i)=>Number.isInteger(v) && v>=0 && v<q!.choices.length && (!i || v>picked[i-1])) &&
            a.score===Number(picked.length===q!.correct.length && q!.correct.every(v=>picked.includes(v))));
        }
      }
    }
    requireImport(resumeOK, "INVALID_RESUME");
    for (const r of privateSource.prepare("SELECT at FROM journal").iterate()) valid(iso(r.at));
    if (destination) {
      const rowHashes=new Map<string,string>();
      canonical.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
      for (const [table,fields] of projection) {
        const names=fields.split(","), select="SELECT "+fields+" FROM "+table+" ORDER BY rowid";
        const put=canonical.prepare("INSERT INTO "+table+"("+fields+") VALUES ("+names.map(()=>"?").join(",")+")");
        const h=createHash("sha256"), h2=createHash("sha256");
        for (const r of privateSource.prepare(select).iterate()) {
          const values=names.map(k=>r[k] as SQLInputValue); h.update(JSON.stringify(values)+"\n"); put.run(...values);
        }
        for (const r of canonical.prepare(select).iterate()) h2.update(JSON.stringify(names.map(k=>r[k]))+"\n");
        const digest=h.digest("hex");valid(digest===h2.digest("hex"));rowHashes.set(table,digest);
      }
      canonical.exec("COMMIT");canonical.close();canonical=undefined;
      // Reopen transformed output, rather than relying on the writer's page cache.
      canonical=new DatabaseSync(destination,{readOnly:true,allowExtension:false});
      for(const [table,fields] of projection){const names=fields.split(","),h=createHash("sha256");
        for(const r of canonical.prepare("SELECT "+fields+" FROM "+table+" ORDER BY rowid").iterate())h.update(JSON.stringify(names.map(k=>r[k]))+"\n");
        valid(h.digest("hex")===rowHashes.get(table));
      }
      valid(canonical.prepare("PRAGMA integrity_check(1)").get()?.integrity_check==="ok" && !canonical.prepare("PRAGMA foreign_key_check").get());
    }
    return counts;
  } catch (e) { if (e instanceof ImportFailure) throw e; if ((e as {errcode?:number})?.errcode===13) throw new ImportFailure("NOT_ENOUGH_SPACE"); throw new ImportFailure("INVALID_CLASSROOM"); }
  finally { try { canonical?.close(); } finally { privateSource.close(); } }
}
