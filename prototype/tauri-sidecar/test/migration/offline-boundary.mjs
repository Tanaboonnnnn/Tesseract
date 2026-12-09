// Private synthetic QA only. No command-line paths, production copying, checkpointing or recovery.
import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export function openClosedFixture(file) {
  // Pinning immutable disables SQLite's lock/recovery/sidecar writes while inspecting
  // a fixture WE know is shut down. It is NOT safe as a way to read an arbitrary live DB.
  for (const suffix of ['-wal','-shm','-journal']) {
    if (lstatSync(file + suffix, {throwIfNoEntry:false}))
      throw Error('Offline snapshot refused: SQLite sidecar ' + suffix);
  }
  const url = pathToFileURL(file);
  url.searchParams.set('immutable','1');
  return new DatabaseSync(url.href,{readOnly:true});
}

const at = '2026-12-11T00:00:00.000Z';
const answer = 'wal-only-answer';
const resume = {course:'net-demo',lesson:'routing'};

export async function rehearseOfflineBoundary({root, old, dbName, copy, equal, current, draft, restored}) {
  const source = path.join(root,'WAL fixture'), target = path.join(root,'WAL recovery snapshot');
  await copy(old,source);
  const pointer = '.fieldbook-resume.json';
  await fs.writeFile(path.join(source,pointer), JSON.stringify(resume), {flag:'wx'});
  const file = dbName(source);
  const reject = async (suffix,hook) => {
    await assert.rejects(copy(source,target,hook),new RegExp('Offline snapshot refused: SQLite sidecar ' + suffix));
    await assert.rejects(fs.lstat(target),{code:'ENOENT'});
    assert(!(await fs.readdir(root)).some(n=>n.startsWith('.verified-snapshot-')), 'No leaked partial snapshot');
  };
  const writer = new DatabaseSync(file);
  try {
    assert.equal(writer.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
    writer.exec('PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE');
    writer.prepare(`INSERT INTO attempts (attempt_id,revision_id,lesson_id,question_id,question_hash,answer,score,created_at)
      SELECT ?,?,lesson_id,question_id,question_hash,'[1]',0,? FROM attempts WHERE attempt_id='prior-answer'`)
      .run(answer,current.revision_id,at);
    const log = writer.prepare('INSERT INTO journal (at,action,revision_id) VALUES (?,?,?)');
    // Identical clocks: row order decides the final hidden vs recovered state.
    for (const [row,actions] of [[draft,['draft-trash','draft-recover','draft-trash']],[restored,['draft-trash','draft-recover']]]) {
      for (const action of actions) log.run(at,action,row.revision_id);
    }
    writer.exec('COMMIT');
    assert((await fs.stat(file+'-wal')).size > 32);
    assert.equal(writer.prepare('SELECT count(*) n FROM attempts WHERE attempt_id=?').get(answer).n,1);
    // A structurally healthy main file can still silently lose a committed answer.
    const staleFile = path.join(root,'unsafe main-only copy.sqlite');
    await fs.copyFile(file,staleFile);
    const stale = openClosedFixture(staleFile);
    try {
      assert.equal(stale.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(stale.prepare('SELECT count(*) n FROM attempts WHERE attempt_id=?').get(answer).n,0);
      assert.equal(stale.prepare('SELECT count(*) n FROM journal WHERE at=?').get(at).n,0);
    } finally { stale.close(); }
    await reject('-wal');
    // Only our fixture writer may checkpoint. The verifier never checkpoints or deletes anything.
    const checkpoint = writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    assert.equal(checkpoint.busy,0);
    // Both runners accept this ordinary closed DB after its synthetic owner switches mode.
    assert.equal(writer.prepare('PRAGMA journal_mode=DELETE').get().journal_mode,'delete');
    writer.exec("BEGIN IMMEDIATE; UPDATE attempts SET score=1 WHERE attempt_id='wal-only-answer'");
    assert((await fs.stat(file+'-journal')).size>0);
    await reject('-journal');
    writer.exec('ROLLBACK');
  } finally { writer.close(); }
  // Even orphaned / zero-byte sidecars are conservatively refused, not cleaned up by the verifier.
  for(const suffix of ['-shm','-wal','-journal']) {
    await fs.writeFile(file+suffix,'',{flag:'wx'});
    try { await reject(suffix); assert.equal((await fs.stat(file+suffix)).size,0); }
    finally { await fs.unlink(file+suffix); }
  }
  await reject('-shm',stage=>fs.writeFile(dbName(stage)+'-shm','',{flag:'wx'}));
  await copy(source,target);
  await equal(source,target);
  assert.equal(await fs.readFile(path.join(target,pointer),'utf8'),JSON.stringify(resume));
  // HTTP attempts lists only the current revision; the audit separately checks BOTH revisions.
  const saved = openClosedFixture(dbName(target));
  try {
    assert.deepEqual(saved.prepare('SELECT attempt_id FROM attempts ORDER BY attempt_id').all().map(r=>r.attempt_id),
      ['prior-answer',answer].sort());
  } finally { saved.close(); }
  return {target,answer,resume,async checkRead(read) {
    assert.deepEqual((await read('classroom/published/net-demo')).bundle,JSON.parse(current.body));
    const rows = await read('classroom/published/net-demo/progress?revision='+current.revision_id);
    assert.deepEqual(rows.map(r=>[r.attempt_id,r.revision_id,r.lesson_id,r.question_id,r.answer,r.score]),
      [[answer,current.revision_id,'routing','next-hop','[1]',0]]);
    const attempts=await read('classroom/published/net-demo/attempts');
    assert.deepEqual(attempts.map(r=>r.attempt_id),[answer]);
    const trash=await read('classroom/trash');
    assert.deepEqual(trash.map(r=>[r.kind,r.id,r.trashed_at]),[['draft',draft.revision_id,at]]);
    const drafts=await read('classroom/drafts');
    assert(!drafts.some(r=>r.revision_id===draft.revision_id));
    assert(drafts.some(r=>r.revision_id===restored.revision_id));
  }};
}
