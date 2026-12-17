/** Synthetic workspace only. No test talks to Google or an owner's files. */
import { afterEach, beforeEach, expect, it } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  applyDriveSnapshot, captureDriveSnapshot, ClassroomStore, DriveChangeConflict, freshForDrive,
  stageDriveSnapshot, Store, StudyDraftStore,
} from "../src/index.ts";
import { studyDraftPattern } from "../src/study-draft-format.ts";

const demo=new URL("../../../fixtures/sample-data/",import.meta.url);
const quizId="2026-11-23-kubernetes-deployments";
const given=[1,1,0,0];
const remote={calendarLinked:false,checkpoint:()=>{}};
let temp:string, here:string, there:string;
const store=(root=here)=>new Store({dataDir:root,agent:"synthetic"});
const drafts=(root=here)=>new StudyDraftStore(root);
const read=(root:string,key:string)=>fs.readFileSync(join(root,key));
const write=(root:string,key:string,content:string)=>{
  const file=join(root,key);fs.mkdirSync(dirname(file),{recursive:true});
  fs.writeFileSync(file,content);
};
beforeEach(()=>{
  temp=fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()),"tesseract-study-draft-fixture-"));
  here=join(temp,"ข้อมูลต้นฉบับ");there=join(temp,"Second workspace");
  fs.cpSync(demo,here,{recursive:true});fs.mkdirSync(there);
});
afterEach(()=>fs.rmSync(temp,{recursive:true,force:true}));

it("binds each quiz draft to its exact quiz, stays durable, and does not hide grades in drafts",async()=>{
  const initial=drafts().quiz(quizId);
  expect(initial).toMatchObject({index:null,token:null,answers:[null,null,null,null]});
  const payload={...initial,index:2,answers:[1,null,0,null]};
  const saved=drafts().quiz(quizId,payload);
  expect(saved.token).not.toBeNull();
  expect(drafts().quiz(quizId)).toEqual(saved); // independent process-facing store
  expect(drafts().quiz(quizId,payload)).toEqual(saved); // lost response retry
  expect(()=>drafts().quiz(quizId,{...payload,index:1})).toThrow(/draft changed/);
  expect(()=>drafts().quiz(quizId,{...saved,revision:"0".repeat(64)})).toThrow(/questions have changed/);
  expect(()=>drafts().quiz(quizId,{...saved,answers:[99,null,null,null]})).toThrow();
  expect(()=>drafts().quiz(quizId,{...saved,profile:"private-value"})).toThrow();
  const snapshot=await captureDriveSnapshot(here);
  const part=snapshot.parts.find(p=>studyDraftPattern.test(p.key))!;
  expect(part.bytes.toString()).not.toMatch(/"correct"|"questions"|assessment|private-value/);
  expect(freshForDrive({...snapshot,parts:snapshot.parts.filter(p=>studyDraftPattern.test(p.key)||p.key===".tesseract-drive-v1")})).toBe(false);
  const before=await captureDriveSnapshot(there);
  await applyDriveSnapshot(there,before,snapshot,remote);
  expect(drafts(there).quiz(quizId)).toEqual(saved);
  const malformed={...snapshot,parts:snapshot.parts.map(p=>p===part?{...p,key:"quizzes/study-"+"0".repeat(64)+".json"}:p)};
  await expect(stageDriveSnapshot(there,malformed)).rejects.toThrow("INVALID_RECORD_ID");
});

it("persists an explicit clear across computers and rejects stale saves or a missing tombstone",async()=>{
  const initial=drafts().quiz(quizId);
  const saved=drafts().quiz(quizId,{...initial,index:2,answers:given});
  const before=await captureDriveSnapshot(here);
  await applyDriveSnapshot(there,await captureDriveSnapshot(there),before,remote);
  const req={...saved,index:null,answers:initial.answers,clear:true};
  const cleared=drafts().quiz(quizId,req);
  expect(cleared).toMatchObject({answers:initial.answers,index:null});
  expect(cleared.token).not.toBe(saved.token);
  expect(drafts().quiz(quizId,req)).toEqual(cleared);
  expect(()=>drafts().quiz(quizId,{...saved,answers:[0,0,0,0]})).toThrow(/draft changed/);
  expect(()=>store().submitQuiz(quizId,given,{draftRevision:saved.revision,draftToken:saved.token})).toThrow(/draft changed/);
  expect(()=>store().submitQuiz(quizId,given,{draftRevision:cleared.revision,draftToken:cleared.token})).toThrow(/draft changed/);
  const next=await captureDriveSnapshot(here);
  await applyDriveSnapshot(there,before,next,remote);
  expect(drafts(there).quiz(quizId)).toEqual(cleared);
  const oldClient={...next,parts:next.parts.filter(p=>!studyDraftPattern.test(p.key)),summary:{...next.summary,records:next.summary.records-1}};
  await expect(applyDriveSnapshot(there,next,oldClient,remote)).rejects.toBeInstanceOf(DriveChangeConflict);
  expect(drafts(there).quiz(quizId)).toEqual(cleared);
  expect(store().getQuiz(quizId).status).toBe("open");
});

it("grades one verified quiz submission, and stale draft history cannot re-open it",async()=>{
  const saved=drafts().quiz(quizId,{...drafts().quiz(quizId),answers:given,index:3});
  const base=await captureDriveSnapshot(here);
  await applyDriveSnapshot(there,await captureDriveSnapshot(there),base,remote);
  const approval={draftRevision:saved.revision,draftToken:saved.token};
  expect(()=>store().submitQuiz(quizId,given,{...approval,draftRevision:"1".repeat(64)})).toThrow(/questions have changed/);
  const result=store().submitQuiz(quizId,given,approval);
  expect(result.score).toBe(75);
  expect(()=>store().submitQuiz(quizId,given,approval)).toThrow(/already taken/);
  expect(()=>drafts().quiz(quizId,saved)).toThrow(/already been submitted/);
  expect(drafts().quiz(quizId)).toMatchObject({token:null,index:null,answers:[null,null,null,null]});
  await applyDriveSnapshot(there,base,await captureDriveSnapshot(here),remote);
  expect(store(there).getAssessment(quizId)).toEqual(result.assessment);
  expect(drafts(there).quiz(quizId)).toMatchObject({token:null,index:null,answers:[null,null,null,null]});
  expect(()=>drafts(there).quiz(quizId,saved)).toThrow(/already been submitted/);
});

const course={
  schema_version:1,course_id:"draft-classroom",title:"Local-first example",language:"th",
  sources:[{id:"reference",title:"Test reference",url:"https://example.org/reference",accessed_on:"2026-12-17",rights:"reference-only",summary:"Synthetic only"}],
  lessons:[{id:"lesson",title:"ภาษาไทย",objective:"Test progress.",source_ids:["reference"],blocks:[{type:"text",markdown:"Synthetic lesson."}],questions:[
    {id:"choice",type:"single",prompt:"Which route?",choices:["A","B"],correct:[0],explanation:"First route."},
    {id:"explain",type:"explain",prompt:"Why?",rubric:["Name the route"],model_answer:"First route."},
  ]}],
};

it("round-trips Classroom drafts, authentic published answers, and the rest of the persisted workspace",async()=>{
  const classes=new ClassroomStore(here), receipt=classes.submit({request_id:"fixture-create",bundle:course});
  if(!receipt.ok)throw Error(JSON.stringify(receipt.issues)); classes.publish(receipt.revision_id);
  const pending=classes.submit({request_id:"fixture-next",base_revision:receipt.revision_id,bundle:{...course,title:"Unpublished draft"}});
  if(!pending.ok)throw Error(JSON.stringify(pending.issues));
  const {course_id,revision_id}=receipt, lesson="lesson";
  const initial=drafts().classroom(course_id,revision_id,lesson);
  const stale=drafts().classroom(course_id,revision_id,lesson,{...initial,index:1,answers:{choice:[0],explain:"คำตอบยังไม่ส่ง"}});
  const s=store();
  s.adjustSkill({skill:"kubernetes-ops",delta:1,evidence:["notes/why-typescript-monorepo"],reason:"Synthetic supported evidence"});
  s.addTask("weather-app",{title:"Review lesson",status:"done",topic_refs:["learning/"+course_id+"#"+lesson]});
  s.createNote({id:"proof-note",title:"Proof note",body:"[Referenced PDF](<../attachments/หลักฐาน A.pdf>)"});
  const quiz=s.submitQuiz(quizId,given);
  write(here,"attachments/หลักฐาน A.pdf","%PDF-1.7\nSynthetic file");
  write(here,"inbox/unreferenced.txt","NO-UPLOAD-INBOX");write(here,".tesseract/token","NO-UPLOAD-TOKEN");
  write(here,".fieldbook-resume.json",JSON.stringify({course:course_id,lesson}));
  const base=await captureDriveSnapshot(here);
  await applyDriveSnapshot(there,await captureDriveSnapshot(there),base,remote);
  expect(drafts(there).classroom(course_id,revision_id,lesson)).toEqual(stale);
  const current=drafts().classroom(course_id,revision_id,lesson,{...stale,index:0});
  const attempt={attempt_id:"attempt-draft-fixture",revision_id,lesson_id:lesson,question_id:"choice",answer:[0]};
  expect(()=>classes.recordAttempt(attempt,{draftRevision:revision_id,draftToken:stale.token})).toThrow(/draft changed/);
  const approval={draftRevision:revision_id,draftToken:current.token};
  expect(classes.recordAttempt(attempt,approval)).toEqual({score:1});
  expect(drafts().classroom(course_id,revision_id,lesson).answers).toEqual({explain:"คำตอบยังไม่ส่ง"});
  expect(()=>drafts().classroom(course_id,revision_id,lesson,current)).toThrow(/already been submitted/);
  expect(()=>classes.recordAttempt({...attempt,attempt_id:"second-attempt"},approval)).toThrow(/already been submitted/);
  const after=drafts().classroom(course_id,revision_id,lesson,{...current,index:1,answers:{explain:"คำตอบยังไม่ส่ง"}});
  expect(after.token).not.toBe(current.token);
  expect(classes.recordAttempt(attempt,approval)).toEqual({score:1});
  expect(classes.listAttempts(revision_id)).toHaveLength(1);
  const next=await captureDriveSnapshot(here);
  await applyDriveSnapshot(there,base,next,remote);
  expect(await captureDriveSnapshot(there)).toEqual(next);
  const merged=new ClassroomStore(there), copied=store(there);
  expect(merged.getPublished(course_id)).toEqual(classes.getPublished(course_id));
  expect(merged.getRevision(pending.revision_id)).toEqual(classes.getRevision(pending.revision_id));
  expect(merged.listAttempts(revision_id)).toEqual(classes.listAttempts(revision_id));
  expect(drafts(there).classroom(course_id,revision_id,lesson)).toEqual(after);
  expect(copied.getAssessment(quizId)).toEqual(quiz.assessment);
  expect(copied.getSkillProfile()).toEqual(s.getSkillProfile());
  expect(copied.listAdjustments()).toEqual(s.listAdjustments());
  expect(copied.listGoals()).toEqual(s.listGoals());
  expect(copied.listLearning()).toEqual(s.listLearning());
  expect(copied.listProjects()).toEqual(s.listProjects());
  expect(copied.listNotes()).toEqual(s.listNotes());
  for(const key of ["attachments/หลักฐาน A.pdf",".fieldbook-resume.json"])expect(read(there,key)).toEqual(read(here,key));
  expect(next.parts.every(p=>!p.bytes.includes("NO-UPLOAD-")&&!p.bytes.includes("SQLite format 3"))).toBe(true);
});
