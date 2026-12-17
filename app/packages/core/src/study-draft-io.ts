/** Private, bounded draft file read and optional grading CAS. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { BrainError } from "./errors.ts";
import { STUDY_DRAFT_BYTES, StudyDraftSchema, studyDraftHash, studyDraftPath, type StudyDraftIdentity } from "./study-draft-format.ts";
export type DraftSubmission={draftRevision:string;draftToken:string|null};
function conflict(message="The draft changed on this workspace. Reopen it before submitting again."):never {
  throw new BrainError("CONFLICT",message);
}
function readOwned(file:string):string|null {
  const parent=lstatSync(dirname(file),{throwIfNoEntry:false,bigint:true});
  if(!parent)return null;
  if(!parent.isDirectory())conflict();
  const info=lstatSync(file,{throwIfNoEntry:false,bigint:true});
  if(!info)return null;
  if(!info.isFile()||info.nlink!==1n||info.size>BigInt(STUDY_DRAFT_BYTES))conflict();
  const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  const same=(a:typeof info,b:typeof info)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.ctimeNs===b.ctimeNs&&a.mtimeNs===b.mtimeNs;
  try {
    if(!same(info,fstatSync(fd,{bigint:true})))conflict();
    const bytes=Buffer.alloc(Number(info.size));let n=0;
    while(n<bytes.length){
      const got=readSync(fd,bytes,n,bytes.length-n,null);
      if(!got)conflict();n+=got;
    }
    const latest=lstatSync(file,{bigint:true});
    if(!same(info,latest)||!same(info,fstatSync(fd,{bigint:true})))conflict();
    const folder=lstatSync(dirname(file),{bigint:true});
    if(!folder.isDirectory()||folder.dev!==parent.dev||folder.ino!==parent.ino)conflict();
    return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  }finally{closeSync(fd);}
}

export function readStudyDraft(workspace:string,identity:StudyDraftIdentity){
  try{
    const key=studyDraftPath(identity),raw=readOwned(join(workspace,key));
    if(raw===null)return {record:null,token:null,raw};
    const record=StudyDraftSchema.parse(JSON.parse(raw));
    if(studyDraftPath(record)!==key)conflict();
    return {record,token:studyDraftHash(raw),raw};
  }catch{conflict("The saved study draft could not be read. Your study files are unchanged.");}
}

/** Invoke while holding the same workspace writer lock as autosave and Drive. */
export function assertDraftSubmission(workspace:string,identity:StudyDraftIdentity,expected:DraftSubmission){
  if(expected.draftRevision!==identity.revision)conflict("These questions have changed. Reopen them before submitting.");
  const current=readStudyDraft(workspace,identity);
  if(current.token!==expected.draftToken||current.record?.cleared)conflict();
}
