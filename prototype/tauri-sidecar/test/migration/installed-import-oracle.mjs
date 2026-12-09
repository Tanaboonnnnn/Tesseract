// Independent observable oracle. No production importer or staging helpers are used.
// Only children of a purpose-created temporary directory may be seeded or reopened.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {spawn} from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {exercisePreviewServer} from './legacy-rc3.mjs';

const note={id:'from-the-actual-rc3',title:'RC3 created this note',body:'ข้อมูลทดสอบจากรุ่นเดิม — Café 42'};
const draftTitle='This draft was written by RC3 during this run';
const assessment='assessments/2026-11-20-ai-quiz-pods.md';
const raw='inbox/assessment-evidence.txt';
const pointer='.fieldbook-resume.json';
const sourceName='data ไทย', canary='FAKE-ONLY-DO-NOT-TRANSFER-';
const tables=['revisions','published','history','attempts','journal'];
const hash=b=>createHash('sha256').update(b).digest('hex');
const cloneJSON=x=>JSON.parse(JSON.stringify(x));
const dbFile=dir=>path.join(dir,'.classroom','classroom.sqlite');

export function fixturePaths(root) {
  assert(path.isAbsolute(root)&&path.basename(root).startsWith('tess-installed-import-'),'Disposable QA root required');
  return {source:path.join(root,'RC3 test installation',sourceName),
    home:path.join(root,'old isolated home'),wal:path.join(root,'unfinished WAL ไทย'),
    evidence:path.join(root,'baseline.json')};
}
async function files(dir,stamp=false) {
  const out={};
  async function visit(rel){
    for(const ent of await fs.readdir(path.join(dir,rel),{withFileTypes:true})) {
      const key=rel?rel+'/'+ent.name:ent.name;
      const filename=path.join(dir,key);
      let meta=null;
      if(stamp){const st=await fs.lstat(filename,{bigint:true});
        meta=[st.mode,st.ino,st.nlink,st.mtimeNs,st.ctimeNs].map(String);}
      if(ent.isDirectory()){out[key+'/']=meta;await visit(key);}
      else {assert(ent.isFile()&&!ent.isSymbolicLink(),'Unexpected non-file in synthetic input');
        const sum=hash(await fs.readFile(filename));out[key]=stamp?[sum,...meta]:sum;}
    }
  }
  await visit('');return out;
}
async function inspectClosed(root,dir){
  // Inspect a throwaway copy so SQLite cannot create helper files on the retained source.
  const file=dbFile(dir);
  for(const suffix of ['-wal','-shm','-journal']) await assert.rejects(fs.lstat(file+suffix),{code:'ENOENT'});
  const probe=await fs.mkdtemp(path.join(root,'inspect-')), snap=path.join(probe,'sqlite');
  try{
    await fs.copyFile(file,snap);
    const db=new DatabaseSync(snap,{readOnly:true});
    try {
      assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(x=>x.integrity_check),['ok']);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
      return cloneJSON(Object.fromEntries(tables.map(t=>[t,db.prepare('SELECT rowid AS ordinal,* FROM '+t+' ORDER BY rowid').all()])));
    }finally{db.close();}
  }finally{await fs.rm(probe,{recursive:true,force:true});}
}
async function evidence(root){return JSON.parse(await fs.readFile(fixturePaths(root).evidence,'utf8'));}
export async function seed(root,runtime,entry) {
  const {source,home,wal,evidence:receipt}=fixturePaths(root);
  assert((await fs.lstat(root)).isDirectory()&&!(await fs.lstat(root)).isSymbolicLink());
  assert.deepEqual(await fs.readdir(root),[],'Refusing preexisting fixture');
  await fs.mkdir(path.dirname(source));await fs.mkdir(home);
  await fs.cp(path.resolve(import.meta.dirname,'../../../../app/fixtures/sample-data'),source,{recursive:true,force:false,errorOnExist:true});
  await fs.mkdir(path.dirname(dbFile(source)));
  const db=new DatabaseSync(dbFile(source));
  try{db.exec(await fs.readFile(new URL('rc3-classroom.sql',import.meta.url),'utf8'));}finally{db.close();}
  // Write through the actual previous server, not SQL fabricated to imitate its schema.
  await exercisePreviewServer({root,dir:source,profile:home,entry,runtime},async(read,request)=>{
    const write=async(route,obj)=>{const r=await request(route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(obj)});assert.equal(r.status,201,route+' ('+r.status+')');return r.json();};
    assert.equal((await write('notes',note)).id,note.id);
    const bundle=(await read('classroom/published/net-demo')).bundle;
    bundle.course_id='rc3-wrote-this';bundle.title=draftTitle;
    assert((await write('classroom/import',{format:'json',contents:Buffer.from(JSON.stringify(bundle)).toString('base64'),
      confirm:true,request_id:'actual-rc3-run'})).revision_id);
  });
  const read=async(name)=>fs.readFile(path.join(source,name),'utf8');
  await fs.writeFile(path.join(source,assessment),(await read(assessment)).replace(/^raw: null$/m,'raw: '+raw));
  await fs.writeFile(path.join(source,raw),'ไฟล์แนบของ assessment จริง\n',{flag:'wx'});
  await fs.writeFile(path.join(source,pointer),JSON.stringify({course:'net-demo',lesson:'routing'}),{flag:'wx'});
  const secret=canary+randomUUID(); // harmless sentinel, not a credential
  const undo=JSON.stringify({id:'fake-setting-change',action:'update',entity:'settings',files:[
    {path:'schedule/google.yaml',before:secret,after:null}]})+'\n';
  await fs.appendFile(path.join(source,'.activity/log.jsonl'),undo);
  for(const f of ['schedule/google.yaml','credentials.json','browser/Local Storage/leveldb/000003.log','inbox/unreferenced.txt']){
    const dst=path.join(source,f);await fs.mkdir(path.dirname(dst),{recursive:true});await fs.writeFile(dst,secret,{flag:'wx'});}
  await fs.mkdir(path.join(path.dirname(source),'sidecar-profile'));
  await fs.writeFile(path.join(path.dirname(source),'sidecar-profile','token'),secret,{flag:'wx'});
  const rows=await inspectClosed(root,source);
  assert.equal(rows.revisions.length,7);assert.equal(rows.published.length,2);assert.equal(rows.attempts[0].attempt_id,'prior-answer');
  await fs.cp(source,wal,{recursive:true,errorOnExist:true,force:false});
  await fs.writeFile(dbFile(wal)+'-wal','',{flag:'wx'}); // deliberately incomplete, including a zero-byte live-sidecar indicator
  // Take only the main file WHILE an extra committed answer lives in WAL. This
  // superficially healthy main passes integrity_check but lacks that actual answer;
  // there are deliberately no -wal/-shm files in the incomplete copy directory.
  const staleMain=path.join(root,'stale main only'),writerDir=path.join(root,'WAL graph writer');
  await fs.cp(source,staleMain,{recursive:true});await fs.mkdir(writerDir);
  const tempDb=path.join(writerDir,'writer.sqlite');await fs.copyFile(dbFile(source),tempDb);
  const writer=new DatabaseSync(tempDb);
  try{
    assert.equal(writer.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
    writer.exec('PRAGMA wal_autocheckpoint=0;PRAGMA wal_checkpoint(TRUNCATE)');
    writer.exec("INSERT INTO attempts SELECT 'present-only-in-wal',revision_id,lesson_id,question_id,question_hash,answer,score,created_at FROM attempts WHERE attempt_id='prior-answer'");
    assert.equal(writer.prepare('SELECT count(*) c FROM attempts').get().c,2);
    await fs.copyFile(tempDb,dbFile(staleMain));
    const header=await fs.readFile(dbFile(staleMain));assert.deepEqual([...header.subarray(18,20)],[2,2]);
    assert.equal((await inspectClosed(root,staleMain)).attempts.length,1);
  }finally{writer.close();}
  await fs.cp(source,path.join(root,'later changed'),{recursive:true});
  await fs.writeFile(receipt,JSON.stringify({rows,source:await files(path.dirname(source)),retained:await files(path.dirname(source),true),bad:await files(wal,true),staleMain:await files(staleMain,true),secret}),{flag:'wx'});
  console.log('RC3 wrote new course draft and Thai note; retained original, closed SQLite, referenced asset and excluded canaries frozen.');
}
export async function assertSource(root) {
  const {source,wal}=fixturePaths(root),before=await evidence(root);
  assert.deepEqual(await files(path.dirname(source),true),before.retained,'Retained original contents, identity, mode or timestamps changed');
  assert.deepEqual(await files(wal,true),before.bad,'Rejected source changed, including its SQLite helper');
  assert.deepEqual(await files(path.join(root,'stale main only'),true),before.staleMain,'Incomplete main-only snapshot changed');
}
export async function changeLater(root) {
  const {source}=fixturePaths(root);
  const name='notes/'+note.id+'.md', file=path.join(root,'later changed',name);
  const before=await fs.readFile(file,'utf8');assert.equal(before,await fs.readFile(path.join(source,name),'utf8'));
  const after=before.replace('Café 42','Café 43');assert.notEqual(before,after);assert.equal(Buffer.byteLength(before),Buffer.byteLength(after));
  await fs.writeFile(file,after,{flag:'r+'});
}
export async function assertAPI(root,read) {
  const {rows}=await evidence(root);
  const list=await read('classroom/published');
  assert.deepEqual(list.map(x=>[x.course_id,x.revision_id]).sort(),rows.published.map(x=>[x.course_id,x.revision_id]).sort());
  const drafts=await read('classroom/drafts');
  assert.deepEqual(drafts.map(x=>x.revision_id).sort(),rows.revisions.map(x=>x.revision_id).sort());
  for(const rev of rows.revisions)assert.deepEqual((await read('classroom/drafts/'+rev.revision_id)).bundle,JSON.parse(rev.body),'Changed revision '+rev.request_id);
  assert(drafts.some(x=>x.course_id==='rc3-wrote-this'&&x.title===draftTitle&&!x.published),'Genuinely RC3-written unpublished draft missing');
  const current=rows.published.find(x=>x.course_id==='net-demo');
  const progress=await read('classroom/published/net-demo/progress?revision='+current.revision_id);
  assert.equal(progress.length,1);
  for(const key of ['attempt_id','revision_id','lesson_id','question_id','score','answer'])
    assert.deepEqual(progress[0][key],rows.attempts[0][key],'Historical carried progress '+key);
  const retained=await read('notes/'+note.id);assert.equal(retained.title,note.title);assert(retained.body.includes(note.body),'Actual RC3 note body changed');
}
export async function assertInstalled(root,workspace){
  const {source}=fixturePaths(root),before=await evidence(root);
  assert.deepEqual(await inspectClosed(root,workspace),before.rows,'Semantic SQL row/field/order changed');
  for(const [key,digest] of Object.entries(before.source)){
    if(!key.startsWith(sourceName+'/')||digest===null)continue;
    const local=key.slice(sourceName.length+1);
    if(local==='.classroom/classroom.sqlite' || local==='.activity/log.jsonl'||local==='schedule/google.yaml'||
       local==='credentials.json'||local.startsWith('browser/')||local==='inbox/unreferenced.txt'||local.endsWith('/.gitkeep')) continue;
    assert.equal(hash(await fs.readFile(path.join(workspace,local))),digest,'Lost/damaged supported file '+local);
  }
  for(const file of ['schedule/google.yaml','credentials.json','browser/Local Storage/leveldb/000003.log','inbox/unreferenced.txt','sidecar-profile/token']){
    await assert.rejects(fs.lstat(path.join(workspace,file)),{code:'ENOENT'});
  }
  for(const key of Object.keys(await files(workspace))){
    if(!key.endsWith('/'))assert(!(await fs.readFile(path.join(workspace,key))).includes(Buffer.from(before.secret)),
      'Excluded account, browser or undo canary present in Candidate');
  }
  if(['Tesseract Desktop Candidate Data','tesseract-desktop-candidate'].includes(path.basename(path.dirname(workspace)))) {
    const sidecar=path.join(path.dirname(workspace),'sidecar-profile');
    for(const key of Object.keys(await files(sidecar))){
      if(!key.endsWith('/')) assert(!(await fs.readFile(path.join(sidecar,key))).includes(Buffer.from(before.secret)),
        'Excluded account canary found in the Candidate runtime profile');
    }
  }
  await assertSource(root);
  console.log('All Classroom rows/revisions/answers, RC3-created note, resume and referenced files survived; excluded canaries absent.');
}
export async function reopenOriginal(root,runtime,entry){
  const {source,home}=fixturePaths(root);
  await assertSource(root);
  const copy=path.join(root,'reopen retained original');await fs.cp(source,copy,{recursive:true,errorOnExist:true,force:false});
  assert.deepEqual(await files(copy),await files(source));
  await exercisePreviewServer({root,dir:copy,profile:home,entry,runtime},read=>assertAPI(root,read));
  await assertSource(root);console.log('Pinned RC3 reopened byte-identical clone of the retained original after installed migration.');
}
export async function withActiveLegacy(root,runtime,entry,operation){
  const {source}=fixturePaths(root);
  await assertSource(root);
  const active=path.join(root,'active sidecar fixture'),dir=path.join(active,'data'),home=path.join(active,'empty-home');
  await fs.mkdir(active);await fs.mkdir(dir);await fs.mkdir(home);
  for(const member of ['.classroom','notes'])await fs.cp(path.join(source,member),path.join(dir,member),{recursive:true});
  // Supply only the non-secret web index RC3 requires before it reports its desktop workspace identity.
  const script=path.join(active,'apps/server/src/main.mjs'),web=path.join(active,'apps/web/dist');
  await fs.mkdir(path.dirname(script),{recursive:true});await fs.mkdir(web,{recursive:true});
  await fs.copyFile(entry,script);await fs.writeFile(path.join(web,'index.html'),'<title>Synthetic RC3 fixture</title>');
  const expected=realpathSync.native(dir),win=process.platform==='win32';
  const identity=hash(win?expected.toLowerCase():expected),url='http://127.0.0.1:4320/api/session';
  const latch=net.createServer();await new Promise((res,rej)=>latch.once('error',rej).listen(4320,'127.0.0.1',res));
  await new Promise(res=>latch.close(res));
  const child=spawn(runtime,[script,'--desktop','--port','4320','--data',dir],{cwd:home,windowsHide:true,
    env:{PATH:path.join(home,'no-PATH'),HOME:home,APPDATA:home,LOCALAPPDATA:home,USERPROFILE:home,
      XDG_DATA_HOME:home,XDG_CONFIG_HOME:home,TMP:home,TEMP:home,TMPDIR:home,
      ...(win?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR}:{})},stdio:['ignore','ignore','pipe']});
  let diagnostics='';child.stderr.on('data',p=>diagnostics=(diagnostics+String(p)).slice(-850));
  const stopped=new Promise((res,rej)=>{child.once('exit',res);child.once('error',rej);});stopped.catch(()=>{});
  try {
    let ready=false;
    for(let i=0;i<100&&!ready;i++){
      if(child.exitCode!==null||child.signalCode)throw Error('Owned RC3 sidecar exited: '+diagnostics);
      try{const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(350)}),v=await r.json();
        assert.equal(v.desktop.workspace,identity);ready=v.app==='tesseract'&&v.ok===true&&v.local===true;
      }catch(e){if(e.code==='ERR_ASSERTION')throw e;}
      if(!ready)await new Promise(r=>setTimeout(r,65));
    }
    assert(ready,'Actual RC3 desktop identity did not appear');
    for(const suffix of ['-wal','-shm','-journal'])await assert.rejects(fs.lstat(dbFile(dir)+suffix),{code:'ENOENT'});
    const immutable=await files(dir);
    await operation(dir);
    assert.deepEqual(await files(dir),immutable,'Checking the active workspace changed the source');
    assert.equal(child.exitCode,null,'Candidate killed the independent legacy process');
    const still=await(await fetch(url,{redirect:'error',signal:AbortSignal.timeout(600)})).json();
    assert.equal(still.desktop.workspace,identity,'Candidate replaced the legacy listener');
  }finally{
    if(child.pid&&child.exitCode===null&&!child.signalCode)child.kill('SIGTERM');
    await stopped;
  }
  await assertSource(root);
}

export async function assertCandidateAPI(root,workspace,build) {
  const origin='http://127.0.0.1:24320';
  const read=async route=>{const r=await fetch(origin+'/api/'+route,{redirect:'error',signal:AbortSignal.timeout(3000)});
    assert.equal(r.status,200);return r.json();};
  const s=await read('session');
  const physical=realpathSync.native(workspace);
  assert.equal(s.desktop.workspace,hash(process.platform==='win32'?physical.toLowerCase():physical));
  assert.equal(s.desktop.build,build);
  await assertAPI(root,read);
}
if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const [op,root,a,b]=process.argv.slice(2);
  if(op==='seed')await seed(root,a,b);else if(op==='change')await changeLater(root);else if(op==='source')await assertSource(root);
  else if(op==='offline')await assertInstalled(root,a);else if(op==='online')await assertCandidateAPI(root,a,b);
  else if(op==='active')await withActiveLegacy(root,a,b,async()=>{console.log('READY owned RC3');for await(const _ of process.stdin){};});
  else if(op==='reopen')await reopenOriginal(root,a,b);else throw Error('Unknown fixture oracle operation');
}
