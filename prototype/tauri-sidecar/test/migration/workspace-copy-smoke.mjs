// Offline prototype regression, not a user-data migration utility. All data paths are owned temp dirs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildLegacyProbe, exercisePreviewServer } from "./legacy-rc3.mjs";
import { openClosedFixture, rehearseOfflineBoundary } from './offline-boundary.mjs';
assert(process.argv.slice(2).every(arg => arg === "--legacy-rc3"), "Only a synthetic legacy RC3 rehearsal may be requested");

const resources = path.resolve(import.meta.dirname, '../../src-tauri/staged');
const win = process.platform === 'win32';
const runtime = path.join(resources, 'node', win ? 'node.exe' : 'node');
const server = path.join(resources, 'backend/server.mjs');
await Promise.all([runtime, server].map(p => fs.access(p)));
const root = await fs.mkdtemp(path.join(tmpdir(), 'p5 migrate ทดสอบ '));
const old = path.join(root, 'old installation', 'data'), candidate = path.join(root, 'new workspace');
const home = path.join(root, 'synthetic profile'), empty = path.join(root, 'empty PATH');
const sql = await fs.readFile(new URL('rc3-classroom.sql', import.meta.url), 'utf8');
const dbName = p => path.join(p, '.classroom', 'classroom.sqlite');
const sha = b => createHash('sha256').update(b).digest('hex');

async function tree(dir, prefix = '') {
  let out = [];
  for (const e of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const name = prefix ? prefix + '/' + e.name : e.name;
    if (e.isDirectory()) { out.push([name + '/', '']); out.push(...await tree(dir, name)); }
    else { assert.ok(e.isFile(), 'fixture must not contain links or special files'); out.push([name, sha(await fs.readFile(path.join(dir, name)))]); }
  }
  return out.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function inspect(dir) {
  // readOnly is essential: a missing Classroom database must NOT be created or treated as empty.
  const db = openClosedFixture(dbName(dir));
  try {
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check), ['ok']);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const tables = ['revisions','published','history','attempts','journal'];
    return Object.fromEntries(tables.map(t => [t, db.prepare('SELECT rowid AS fixture_rowid, * FROM ' + t + ' ORDER BY rowid').all()]));
  } finally { db.close(); }
}

async function proveEqual(from, to) {
  assert.deepEqual(inspect(to), inspect(from), 'Classroom rows or content differ');
  assert.deepEqual(await tree(to), await tree(from), 'workspace bytes or directory layout differ');
}

// Test-only decision model: compare frozen receipt against both workspaces.
// Neither no changes nor converged changes is proof of a live safe cutover.
function snapshotRelation(baseline, oldCurrent, newCurrent) {
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const oldChanged = !same(baseline,oldCurrent), newChanged = !same(baseline,newCurrent);
  if (!oldChanged && !newChanged) return 'unchanged';
  if (oldChanged && newChanged) return same(oldCurrent,newCurrent) ? 'equal-but-changed' : 'diverged-preserve-both';
  return oldChanged ? 'old-changed' : 'new-changed-archive-before-rollback';
}
async function state(dir) { return { rows: inspect(dir), files: await tree(dir) }; }

// Private fixture-only rehearsal: no caller-supplied workspaces or concurrent
// users of the staging parent. This catches visible changes, not all live-copy
// races (e.g. writes that are later undone). Real migration still needs quiescence.
async function verifiedFixtureCopy(from,to,afterCopy=async()=>{}) {
  const base=await fs.realpath(root);
  const source=await fs.realpath(from);
  const parent=await fs.realpath(path.dirname(to));
  const target=path.join(parent,path.basename(to));
  function inside(dir, child) {
    const rel=path.relative(dir,child);
    return rel===''||(!path.isAbsolute(rel)&&rel.split(path.sep)[0]!=='..');
  }
  assert(inside(base,source)&&source!==base&&inside(base,target)&&!inside(source,target)&&!inside(target,source),
    'Non-overlapping private fixture paths required');
  async function absent() {
    try { await fs.lstat(target); } catch(e) { if(e.code==='ENOENT')return; throw e; }
    throw Error('Snapshot destination already exists');
  }
  await absent();
  const before=await state(source);
  const stage=await fs.mkdtemp(path.join(parent,'.verified-snapshot-'));
  const copy=path.join(stage,'workspace');
  try {
    await fs.cp(source,copy,{recursive:true,errorOnExist:true,force:false});
    await afterCopy(copy);
    assert.deepEqual(await state(source),before,'Source changed during snapshot');
    assert.deepEqual(await state(copy),before,'Snapshot copy failed verification');
    await absent();
    await fs.rename(copy,target);
    return before;
  } finally { await fs.rm(stage,{recursive:true,force:true,maxRetries:5}); }
}


async function exerciseStagedSidecar(dir, operation) {
  const reserve = createServer();
  await new Promise((resolve,reject) => { reserve.once('error',reject); reserve.listen(0,'127.0.0.1',resolve); });
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const launchId = randomUUID(), origin = 'http://127.0.0.1:' + port;
  const env = { PATH:empty, HOME:home, USERPROFILE:home, APPDATA:home, LOCALAPPDATA:home,
    XDG_DATA_HOME:home, XDG_CONFIG_HOME:home, TEMP:root, TMP:root, TMPDIR:root,
    ...(win ? { SystemRoot:process.env.SystemRoot, WINDIR:process.env.WINDIR } : {}),
    TESSERACT_LAUNCH_ID:launchId, TESSERACT_SUPERVISED:'1',
    TESSERACT_WEB_DIR:path.join(resources, 'web'), TESSERACT_MCP_ENTRY:path.join(resources, 'backend/mcp-stdio.mjs') };
  const child = spawn(runtime,[server,'--desktop','--data',dir,'--port',String(port)],{env,cwd:home,windowsHide:true,stdio:['pipe','ignore','pipe']});
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-1400); });
  child.stdin.on('error', () => {});
  const done = new Promise((res,rej) => { child.once('error',rej); child.once('close',res); });
  done.catch(() => {});
  const request = async (endpoint, body) => {
    const r = await fetch(origin+'/api/'+endpoint,{redirect:'error',signal:AbortSignal.timeout(2500),
      ...(body ? {method:'POST', headers:{'content-type':'application/json',origin},body:JSON.stringify(body)} : {})});
    assert.ok(r.ok, endpoint + ': HTTP ' + r.status); return r.json();
  };
  let ready = false;
  try {
    for (let i=0; i<100; i++) {
      if (child.exitCode !== null || child.signalCode) throw new Error('Sidecar exited: '+diagnostic);
      let session;
      try { session = await request('session'); } catch { await sleep(50); continue; }
      assert.equal(session.desktop?.launchId, launchId, 'unexpected process on port');
      ready = true; break;
    }
    assert.ok(ready, 'Owned sidecar did not start: '+diagnostic);
    await operation(request);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.stdin.end('QUIT\n');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 6000);
    try { assert.equal(await done,0,'sidecar did not quit cleanly: '+diagnostic); }
    finally { clearTimeout(deadline); }
  }
}

try {
  await Promise.all([home,empty,path.dirname(dbName(old)),path.join(old,'notes'),path.join(old,'.activity'),path.join(old,'inbox'),path.join(old,'attachments')].map(d => fs.mkdir(d,{recursive:true})));
  const seed = new DatabaseSync(dbName(old)); try { seed.exec(sql); } finally { seed.close(); }
  await fs.writeFile(path.join(old,'notes/first-note.md'),'---\nid: first-note\ntitle: Fixture note\ntype: note\ntags: []\nlinks: []\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\nบันทึกจำลอง\n');
  await fs.writeFile(path.join(old,'.activity/log.jsonl'),'');
  await fs.writeFile(path.join(old,'inbox/idea.txt'),'Thai fixture: ไอเดีย');
  await fs.writeFile(path.join(old,'attachments/แผนภาพ.bin'),Buffer.from([0x00,0xff,0x12]));
  const original = await state(old);
  const row = key => { const r = original.rows.revisions.find(r => r.request_id === key); assert.ok(r,key); return r; };
  const previous = row('net-r1'), current = row('net-r2'), draft = row('net-r3'), neverPublished = row('draft-r1');
  assert.equal(original.rows.published.length,2);
  assert.equal(original.rows.revisions.length,6);
  assert.equal(original.rows.attempts.length,1);
  assert.equal(original.rows.history.length,4);
  assert.ok(original.rows.journal.length >= 5);

  // No writers exist: this test seeded and closed the only DB in its private temp directory.
  await verifiedFixtureCopy(old,candidate);
  await proveEqual(old,candidate);

  const wal = await rehearseOfflineBoundary({root,old,dbName,copy:verifiedFixtureCopy,equal:proveEqual,
    current,draft,restored:neverPublished});
  const walProbe = path.join(root,'closed recovery candidate reader');
  await verifiedFixtureCopy(wal.target,walProbe);
  await exerciseStagedSidecar(walProbe,async read=>{
    await wal.checkRead(read);
    const response=await read('classroom/resume');
    assert.deepEqual(response,{enabled:true,resume:{...wal.resume,title:JSON.parse(current.body).lessons[0].title}});
  });
  await proveEqual(wal.target,walProbe);
  console.log('PASS: healthy main-only copy lost a committed answer; live WAL/journal and residual sidecars refused. Closed recovery retained the answer, ordered trash/recover state and desktop resume.');

  const raceSource=path.join(root,'source changed mid-copy');
  const raceTarget=path.join(root,'must not publish changed source');
  await fs.cp(old,raceSource,{recursive:true,errorOnExist:true,force:false});
  await assert.rejects(verifiedFixtureCopy(raceSource,raceTarget,async()=>{
    // Same length, different content, so a count/size-only check would miss it.
    await fs.writeFile(path.join(raceSource,'attachments/แผนภาพ.bin'),Buffer.from([0xff,0x00,0x12]));
  }),/Source changed during snapshot/);
  await assert.rejects(fs.lstat(raceTarget),{code:"ENOENT"});
  const badTarget=path.join(root,'must not publish altered copy');
  await assert.rejects(verifiedFixtureCopy(old,badTarget,async copied=>{
    await fs.writeFile(path.join(copied,'attachments/แผนภาพ.bin'),Buffer.from([0xff,0x00,0x12]));
  }),/Snapshot copy failed verification/);
  await assert.rejects(fs.lstat(badTarget),{code:"ENOENT"});
  await assert.rejects(verifiedFixtureCopy(old,candidate),/destination already exists/);
  const contender=path.join(root,'destination appears during copy');
  const marker=path.join(contender,'keep.txt');
  await assert.rejects(verifiedFixtureCopy(old,contender,async()=>{
    await fs.mkdir(contender);
    await fs.writeFile(marker,'Unrelated owner data');
  }),/destination already exists/);
  assert.deepEqual(await fs.readdir(contender),['keep.txt']);
  assert.equal(await fs.readFile(marker,'utf8'),'Unrelated owner data');
  await assert.rejects(verifiedFixtureCopy(old,path.join(old,'nested clone')),/Non-overlapping/);
  const alias=path.join(root,'alias to original');
  await fs.symlink(old,alias,win?'junction':'dir');
  try {
    await assert.rejects(verifiedFixtureCopy(old,path.join(alias,'nested via alias')),/Non-overlapping/);
    await assert.rejects(fs.lstat(path.join(old,'nested via alias')),{code:"ENOENT"});
  } finally { await fs.unlink(alias); }
  assert(!(await fs.readdir(root)).some(name=>name.startsWith('.verified-snapshot-')));
  await proveEqual(old,candidate);
  // Adversarial controls: same item count with an altered unpublished revision title; missing DB; non-DB file mismatch.
  const damaged = path.join(root,'damaged copy');
  await fs.cp(candidate,damaged,{recursive:true});
  const changed = new DatabaseSync(dbName(damaged));
  try { changed.prepare("UPDATE revisions SET title='unexpected change' WHERE revision_id=?").run(draft.revision_id); }
  finally { changed.close(); }
  await assert.rejects(proveEqual(old,damaged), /Classroom rows/);
  await fs.unlink(dbName(damaged)); assert.throws(()=>inspect(damaged)); await assert.rejects(fs.access(dbName(damaged)));
  await fs.writeFile(path.join(candidate,'attachments/แผนภาพ.bin'),Buffer.from([0xff,0x00,0x12]));
  await assert.rejects(proveEqual(old,candidate), /workspace bytes/);
  await fs.copyFile(path.join(old,'attachments/แผนภาพ.bin'),path.join(candidate,'attachments/แผนภาพ.bin'));

  assert.equal(snapshotRelation(original,await state(old),await state(candidate)),'unchanged');
  const newAttempt = 'after-switch-answer';
  await exerciseStagedSidecar(candidate,async req => {
    const published = await req('classroom/published');
    assert.deepEqual(published.map(x=>[x.course_id,x.revision_id]).sort(),original.rows.published.map(x=>[x.course_id,x.revision_id]).sort());
    const drafts = await req('classroom/drafts');
    assert.deepEqual(drafts.map(x=>x.revision_id).sort(),original.rows.revisions.map(x=>x.revision_id).sort());
    for (const rev of [draft,neverPublished,previous]) {
      const exposed = await req('classroom/drafts/'+rev.revision_id); assert.deepEqual(exposed.bundle,JSON.parse(rev.body));
    }
    const opened = await req('classroom/published/net-demo'); assert.deepEqual(opened.bundle,JSON.parse(current.body));
    const iso = (await req('classroom/published/cloud-demo')).bundle;
    assert.deepEqual(iso,JSON.parse(row('cloud-r2-v2').body));
    assert.equal(iso.schema_version,2); assert.equal(iso.lessons[0].blocks[1].visual.type,'iso');
    assert.equal(iso.lessons[0].labs[0].title,'Offline inspection');
    const progress = await req('classroom/published/net-demo/progress?revision='+current.revision_id);
    assert.equal(progress.length,1); assert.equal(progress[0].attempt_id,'prior-answer'); assert.equal(progress[0].revision_id,previous.revision_id);
    assert.equal(progress[0].score,1); assert.equal(progress[0].answer,'[0]');
    assert.match(JSON.stringify(await req('notes/first-note')),/บันทึกจำลอง/);
    await req('classroom/published/net-demo/attempts',{revision_id:current.revision_id,attempt_id:newAttempt,lesson_id:'routing',question_id:'next-hop',answer:[1]});
  });
  await exerciseStagedSidecar(candidate,async req => {
    const attempts=await req('classroom/published/net-demo/attempts');
    assert.ok(attempts.some(r=>r.attempt_id===newAttempt && r.score===0 && r.answer==='[1]'));
  });
  const active=await state(candidate);
  assert.equal(snapshotRelation(original,await state(old),active),'new-changed-archive-before-rollback');
  // Recording one attempt must not silently drop/change unrelated rows or workspace files.
  for (const t of ['published','history','journal','revisions']) assert.deepEqual(active.rows[t],original.rows[t]);
  assert.deepEqual(active.rows.attempts.filter(a=>a.attempt_id!==newAttempt),original.rows.attempts);
  assert.equal(active.rows.attempts.length,original.rows.attempts.length+1);
  const nonDb = files => files.filter(([name])=>name!=='.classroom/classroom.sqlite');
  assert.deepEqual(nonDb(active.files),nonDb(original.files));
  assert.deepEqual(await state(old),original,'original workspace must remain untouched');
  // Explicitly prove recovery of BOTH histories while retaining the current active workspace.
  const savedLatest=path.join(root,'recovery after new work');
  await verifiedFixtureCopy(candidate,savedLatest);
  await proveEqual(candidate,savedLatest);
  assert.ok(inspect(savedLatest).attempts.some(r=>r.attempt_id===newAttempt));
  assert.ok(inspect(old).attempts.some(r=>r.attempt_id==='prior-answer'));
  // A legacy user and an upgraded user can both edit different copies after a fork.
  // Never decide to overwrite either branch: archive both for explicit reconciliation.
  const oldAdvanced=path.join(root,'legacy clone with independent edits');
  await fs.cp(old,oldAdvanced,{recursive:true,errorOnExist:true,force:false});
  await fs.writeFile(path.join(oldAdvanced,'inbox/legacy-only.txt'),'Independent work from the old installation');
  const oldEdits=await state(oldAdvanced);
  assert.equal(snapshotRelation(original,oldEdits,original),'old-changed');
  assert.equal(snapshotRelation(original,oldEdits,active),'diverged-preserve-both');
  assert.equal(snapshotRelation(original,active,active),'equal-but-changed');
  assert.deepEqual(await state(old),original);
  assert.deepEqual(await state(candidate),active);

  // Same-origin writes used to succeed even in preview. Exercise the actual
  // packaged preview entrypoint (an independent process), not only a mock API.
  const previewProfile=await fs.mkdtemp(path.join(root,'candidate preview profile '));
  const previewData=path.join(await fs.mkdtemp(path.join(root,'candidate preview copy ')),'workspace');
  await fs.cp(candidate,previewData,{recursive:true,errorOnExist:true,force:false});
  await exercisePreviewServer({root,entry:server,profile:previewProfile,dir:previewData,runtime},async (read,request)=>{
    const note=await read('notes/first-note');
    assert.match(JSON.stringify(note),/บันทึกจำลอง/);
    const rejected=await request('notes/first-note',{
      method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({body:'Must not overwrite'}),
    });
    assert.equal(rejected.status,403);
    assert.equal((await rejected.json()).message,'Restore preview is read-only');
  });
  await proveEqual(candidate,previewData);
  console.log('PASS: packaged preview rejects workspace writes; clone unchanged.');
  if(process.argv.includes('--legacy-rc3')){
    const {entry,close}=await buildLegacyProbe(root);
    try {
      for(const [snapshot,expected] of [[old,'prior-answer'],[savedLatest,newAttempt],[wal.target,wal.answer]]){
        // RC3 preview disables integrations, but predates write rejection. Only
        // a disposable clone may be opened by that server, even for a GET-only run.
        const dir=path.join(await fs.mkdtemp(path.join(root,'RC3 disposable view ')),'workspace');
        await fs.cp(snapshot,dir,{recursive:true,errorOnExist:true,force:false});
        await proveEqual(snapshot,dir);
        const before=await state(dir);
        const profile=await fs.mkdtemp(path.join(root,'RC3 profile '));
        await exercisePreviewServer({root,entry,profile,dir,runtime},async read=>{
          if(expected===wal.answer) await wal.checkRead(read);
          assert.deepEqual((await read('classroom/published/net-demo')).bundle,JSON.parse(current.body));
          const progress=await read('classroom/published/net-demo/progress?revision='+current.revision_id);
          // listProgress exposes the latest answer for a question. Its prior
          // revision row must still exist, although it is superseded in this view.
          assert.deepEqual(progress.map(r=>[r.attempt_id,r.revision_id,r.lesson_id,r.question_id,r.answer,r.score]),[
            expected!=='prior-answer'
              ? [expected,current.revision_id,'routing','next-hop','[1]',0]
              : ['prior-answer',previous.revision_id,'routing','next-hop','[0]',1],
          ],'RC3 must return exactly the expected answer, score and source revision');
          assert.ok(inspect(dir).attempts.some(r=>r.attempt_id==='prior-answer'));
          assert.match(JSON.stringify(await read('notes/first-note')),/บันทึกจำลอง/);
        });
        assert.deepEqual(await state(dir),before,'Legacy preview changed workspace bytes or contents');
        await proveEqual(snapshot,dir);
      }
    } finally { await close(); }
    console.log('PASS: pinned RC3 server read disposable clones of three snapshots, including the latest committed quiz response and recovered trash chronology, without modifying the clones.');
  }
  console.log('PASS: frozen RC3 workspace, whole-tree offline copy + source-mutation, damaged copy, overlap and existing-target negative controls, staged app reads courses/drafts/note/progress, persists new attempt after restart, separate old/new recovery snapshots, and dual-write divergence classified without overwriting either.');
} finally { await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:150}); }
