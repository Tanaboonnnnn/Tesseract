/** Only structured domain references. Never follow paths/commands/URLs from record prose. */
import { requireImport as check } from "./desktop-import-db.ts";
import type { Adjustment, Assessment, Domain, Goal, Learning, Note, Project, ProjectMap, Quiz, ScheduleEvent, Task, Topic } from "./schemas.ts";
import type { Visual } from "./visuals.ts";
import { studyDraftPath, studyDraftPattern, type StudyDraftRecord } from "./study-draft-format.ts";
export class ManagedLinks {
  readonly available=new Set<string>();
  readonly wanted=new Set<string>();
  add(rel:string,value:unknown){
    if(studyDraftPattern.test(rel)){
      check(studyDraftPath(value as StudyDraftRecord)===rel,"INVALID_RECORD_ID");
      return;
    }
    const [kind,key]=rel.split("/");
    const id=key?.replace(/\.(md|yaml)$/,"");
    const provides=(v:string)=>{this.available.add(v);};
    const needs=(v:string)=>{this.wanted.add(v);};
    const entity=(fileId:string)=>{check(fileId===id,"INVALID_RECORD_ID");provides(kind+"/"+id);};
    if(kind==="goals")entity((value as Goal).id);
    if(kind==="notes"){const item=value as Note;entity(item.id);item.links.forEach(needs);}
    if(kind==="projects"){
      if(rel.endsWith("/project.md")){const p=value as Project;entity(p.id);if(p.goal)needs("goals/"+p.goal);
        p.phases.forEach(v=>provides("projects/"+id+"#phase:"+v));}
      if(rel.endsWith("/tasks.yaml"))for(const t of value as Task[]){
        // Task lesson references may link to the separate Classroom DB or
        // outlive a replaced/trashed lesson. They are metadata, not file paths.
        provides("projects/"+id+"#task:"+t.id);
        if(t.phase)needs("projects/"+id+"#phase:"+t.phase);}
      if(rel.endsWith("/map.yaml"))for(const n of (value as ProjectMap).nodes) for(const t of n.tasks)needs("projects/"+id+"#task:"+t);
    }
    if(kind==="learning"){
      if(rel.endsWith("/learning.md")){const l=value as Learning;entity(l.id);if(l.goal)needs("goals/"+l.goal);
        l.phases.forEach(v=>provides("learning/"+id+"#phase:"+v));}
      if(rel.endsWith("/topics.yaml")) for(const t of value as Topic[]){
        provides("learning/"+id+"#"+t.id); needs("learning/"+id+"#phase:"+t.phase);
        t.skills.forEach(sk=>needs("skills/"+sk));t.depends_on.forEach(d=>needs("learning/"+id+"#"+d));
      }
      if(rel.includes("/visuals/")){
        const v=value as Visual;check(rel.endsWith("/"+v.id+".yaml"),"INVALID_RECORD_ID");
        if(v.topic)needs("learning/"+id+"#"+v.topic);
      }
    }
    if(rel==="skills/taxonomy.yaml") for(const d of value as Domain[]){
      provides("skills/"+d.id);d.skills.forEach(s=>provides("skills/"+s.id));
    }
    if(rel==="skills/adjustments.yaml") for(const a of value as Adjustment[]){
      // The store preserves historical evidence citations after deletion.
      needs("skills/"+a.skill);
    }
    if(kind==="assessments"||kind==="quizzes"){
      const item=value as Assessment|Quiz; entity(item.id);
      // Store.deleteEntity keeps graded work and its original topic references.
      // Only an open quiz needs a topic to update on later submission.
      if("status" in item&&item.status==="open")item.topic_refs.forEach(needs);
      for(const s of Object.keys(item.skills))needs("skills/"+s);
      if("assessment" in item&&item.assessment)needs("assessments/"+item.assessment);
    }
    if(rel==="schedule/events.yaml")for(const event of value as ScheduleEvent[])event.links.forEach(needs);
  }
  verify(){for(const ref of this.wanted)check(this.available.has(ref),"MISSING_REFERENCE");}
}
