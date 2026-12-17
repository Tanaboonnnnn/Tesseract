/** Independently versioned drafts. The existing quiz/Classroom record is the
 * authority on submission; drafts never grade, rewrite or reveal answer keys. */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ClassroomStore } from "./classroom.ts";
import { BrainError } from "./errors.ts";
import { writeAtomic } from "./files.ts";
import { Store } from "./store.ts";
import {
  classroomDraftInput, quizDraftInput, quizDraftRevision, STUDY_DRAFT_BYTES, StudyDraftSchema, studyDraftHash, studyDraftPath,
  type ClassroomDraft, type QuizDraft, type StudyDraftRecord,
} from "./study-draft-format.ts";
import { WorkspaceWriter } from "./workspace-write.ts";
import { readStudyDraft } from "./study-draft-io.ts";

function ensure(ok:unknown,message:string):asserts ok {
  if(!ok)throw new BrainError("VALIDATION",message);
}
function conflict(message="The draft changed on this workspace. Reopen it before saving again."):never {
  throw new BrainError("CONFLICT",message);
}
type QuizRecord=Extract<StudyDraftRecord,{kind:"quiz"}>;
type ClassroomRecord=Extract<StudyDraftRecord,{kind:"classroom"}>;
type RecordState<T extends StudyDraftRecord>=Omit<T,"generation">;
type Existing<T extends StudyDraftRecord>={record:T|null;token:string|null;raw:string|null};
const comparable=(r:StudyDraftRecord)=>[r.cleared,r.index,r.answers];

export class StudyDraftStore {
  readonly #writer:WorkspaceWriter;
  readonly #store:Store;
  readonly #classroom:ClassroomStore;
  readonly dataDir:string;
  constructor(dataDir:string,readOnly=false){
    this.dataDir=dataDir;
    this.#store=new Store({dataDir,agent:"study-draft",readOnly});
    this.#classroom=new ClassroomStore(dataDir);
    this.#writer=new WorkspaceWriter(dataDir,readOnly);
  }
  #get<T extends StudyDraftRecord>(identity:RecordState<T>):Existing<T>{
    return readStudyDraft(this.dataDir,identity) as Existing<T>;
  }
  #put<T extends StudyDraftRecord>(old:Existing<T>,next:RecordState<T>,prior:string|null):Existing<T>{
    const record=StudyDraftSchema.parse({...next,generation:randomUUID()}) as T;
    // Same intended result is safe to retry after a response was lost.
    if(old.record&&isDeepStrictEqual(comparable(old.record),comparable(record)))return old;
    if(old.token!==prior)conflict();
    const raw=JSON.stringify(record)+"\n";
    ensure(Buffer.byteLength(raw)<=STUDY_DRAFT_BYTES,"This study draft is too large.");
    const path=studyDraftPath(record);
    // Autosaves use the same lock and path guard as Store/Drive, but don't evict
    // authored changes from the unrelated local Activity/Undo history.
    this.#writer.checkPaths({id:"study-draft",ts:"",agent:"study",action:"update",entity:"study",
      summary:"Save study draft",files:[{path,before:old.raw,after:raw}]});
    writeAtomic(join(this.dataDir,path),raw);
    return {record,token:studyDraftHash(raw),raw};
  }
  quiz(id:string,input?:unknown):QuizDraft{
    const operation=()=>{
      const quiz=this.#store.getQuiz(id);
      const revision=quizDraftRevision(quiz);
      const empty:RecordState<QuizRecord>={version:1,kind:"quiz",id,revision,cleared:false,index:null,answers:quiz.questions.map(()=>null)};
      if(quiz.status!=="open"){
        if(input!==undefined)conflict("This quiz has already been submitted.");
        return {revision,token:null,index:null,answers:empty.answers};
      }
      const check=(a:QuizDraft)=>a.answers.length===quiz.questions.length&&(a.index===null||a.index<quiz.questions.length)&&a.answers.every((v,i)=>{
        const q=quiz.questions[i]!;
        if(v===null)return true;
        if(q.type==="short")return typeof v==="string";
        if(q.type==="single")return typeof v==="number"&&v<q.choices.length;
        return Array.isArray(v)&&v.every(x=>x<q.choices.length);
      });
      let old=this.#get<QuizRecord>(empty);
      if(input!==undefined){
        const req=quizDraftInput.safeParse(input);ensure(req.success,"Enter valid quiz draft answers.");
        const {answers,index,token,clear}=req.data;
        if(req.data.revision!==revision)conflict("These quiz questions have changed. Reopen the quiz first.");
        ensure(check(req.data)&&(!clear||index===null&&answers.every(a=>a===null)),"A draft answer or question does not match this quiz.");
        old=this.#put(old,{...empty,index,answers,cleared:clear===true},token);
      }
      const out={revision,token:old.token,index:old.record?.index??null,answers:old.record?.answers??empty.answers};
      if(!check(out))conflict("The saved draft does not match these quiz questions.");
      return out;
    };
    return input===undefined?this.#writer.read(operation):this.#writer.run(operation);
  }
  classroom(courseId:string,revision:string,lessonId:string,input?:unknown):ClassroomDraft{
    const operation=()=>{
      const current=this.#classroom.getPublished(courseId);
      if(!current||current.revision_id!==revision)conflict("This lesson version is no longer current. Reopen the lesson first.");
      const lesson=current.bundle.lessons.find(l=>l.id===lessonId);
      if(!lesson)throw new BrainError("NOT_FOUND","Lesson not found.");
      const empty:RecordState<ClassroomRecord>={version:1,kind:"classroom",id:courseId,revision,lesson:lessonId,cleared:false,index:null,answers:{}};
      const questions=new Map(lesson.questions.map(q=>[q.id,q]));
      const submitted=new Set(this.#classroom.listProgress(revision).filter(r=>r.lesson_id===lessonId).map(r=>r.question_id));
      const check=(a:ClassroomDraft)=>(a.index===null||a.index<lesson.questions.length)&&Object.entries(a.answers).every(([id,v])=>{
        const q=questions.get(id);
        if(!q)return false;
        if(q.type==="explain")return typeof v==="string";
        return Array.isArray(v)&&(q.type!=="single"||v.length<=1)&&v.every(x=>x<q.choices.length);
      });
      let old=this.#get<ClassroomRecord>(empty);
      if(input!==undefined){
        const req=classroomDraftInput.safeParse(input);ensure(req.success,"Enter valid lesson draft answers.");
        const {answers,index,token,clear}=req.data;
        if(req.data.revision!==revision||req.data.lesson!==lessonId)conflict("This draft belongs to a different lesson version.");
        if(Object.keys(answers).some(id=>submitted.has(id)))conflict("A draft question has already been submitted. Reopen the lesson to see its result.");
        ensure(check(req.data)&&(!clear||index===null&&Object.keys(answers).length===0),"A draft answer or question does not match this lesson.");
        old=this.#put(old,{...empty,index,answers,cleared:clear===true},token);
      }
      const answers=Object.fromEntries(Object.entries(old.record?.answers??{}).filter(([id])=>!submitted.has(id)));
      const out={revision,lesson:lessonId,token:old.token,index:old.record?.index??null,answers};
      if(!check(out))conflict("The saved draft does not match these lesson questions.");
      return out;
    };
    return input===undefined?this.#writer.read(operation):this.#writer.run(operation);
  }
}
