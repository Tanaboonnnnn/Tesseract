/** Explicit portable study state; not published content, grades or credentials. */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Quiz } from "./schemas.ts";

const id = z.string().max(180).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const selected = z.number().int().min(0).max(7);
const choices = z.array(selected).max(8).refine(v=>new Set(v).size===v.length);
const quizAnswers = z.array(z.union([selected,choices,z.string().max(500),z.null()])).max(50);
const classroomAnswers = z.record(id,z.union([choices,z.string().max(4000)])).refine(v=>Object.keys(v).length<=30);
const index = z.number().int().min(0).max(49).nullable();
const token = digest.nullable();
const clear = z.literal(true).optional();
const quizShape = {revision:digest,index,answers:quizAnswers};
const classroomShape = {revision:z.uuid(),lesson:id,index,answers:classroomAnswers};
export const quizDraftInput = z.strictObject({...quizShape,token,clear});
export const classroomDraftInput = z.strictObject({...classroomShape,token,clear});
const state = {
  version:z.literal(1),id,generation:z.uuid(),
  cleared:z.boolean(),
};
export const StudyDraftSchema = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("quiz"),...state,...quizShape}),
  z.strictObject({kind:z.literal("classroom"),...state,...classroomShape}),
]).refine(r=>!r.cleared||(r.index===null&&(r.kind==="quiz"?r.answers.every(a=>a===null):Object.keys(r.answers).length===0)));
export type StudyDraftRecord = z.infer<typeof StudyDraftSchema>;
export type QuizDraft = Omit<z.infer<typeof quizDraftInput>,"clear">;
export type ClassroomDraft = Omit<z.infer<typeof classroomDraftInput>,"clear">;
export const STUDY_DRAFT_BYTES = 768 * 1024;
export const studyDraftPattern = /^quizzes\/study-[a-f0-9]{64}\.json$/;
export const studyDraftHash = (value:string)=>createHash("sha256").update(value).digest("hex");
export type StudyDraftIdentity = Pick<StudyDraftRecord,"kind"|"id"|"revision"> & {lesson?:string};
export const studyDraftPath = (record:StudyDraftIdentity)=>
  "quizzes/study-"+studyDraftHash(JSON.stringify([record.kind,record.id,record.revision,record.lesson??null]))+".json";

export const quizDraftRevision=(quiz:Quiz)=>studyDraftHash(JSON.stringify([quiz.id,quiz.created,quiz.title,quiz.author,quiz.questions]));
