import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { Trash2 } from "lucide-react";
import { api, type CourseDetail, type CourseProgress, type CourseRevision } from "../lib/api.ts";
import { Button, Card, ErrorNote, Loading, inputClass } from "../components/ui.tsx";
import { lessonLabels, isThaiLesson } from "../lib/lesson-language.ts";
import { Markdown } from "../components/Markdown.tsx";
import { ExternalReference } from "../components/ExternalReference.tsx";
import { chapterWindow, classroomOutline, classroomTitle } from "../lib/classroom-layout.ts";
import { rememberFieldbookLesson, usesReadingLayout } from "../lib/fieldbook-workspace.ts";
import { useStudyDraft } from "../lib/study-draft.ts";
import { useLayout } from "../lib/theme.ts";
import classroomMark from "./classroom-mark.svg";
import "@fontsource/ibm-plex-sans-thai/400.css";
import "@fontsource/ibm-plex-sans-thai/600.css";
import "@fontsource/ibm-plex-sans-thai/700.css";
import "./classroom-reading.css";
const Visual = lazy(() => import("../components/visuals/Visual.tsx").then(m => ({ default: m.Visual })));

const limit = 256 * 1024;
type Bundle = CourseDetail["bundle"];
type Selection = { format: "zip" | "json"; contents: string; request_id: string; bundle: Bundle; base?: string };

/** A local download of this revision only. Never serialize the revision wrapper, workspace or attempts. */
function downloadLessonManifest(bundle:Bundle){
 const emit=(v:Record<string,unknown>)=>{const {author:_a,created:_c,updated:_u,...authored}=v;return authored;};
 const content={...bundle,lessons:bundle.lessons.map(l=>({...l,blocks:l.blocks.map(b=>b.type==="visual"?{...b,visual:emit(b.visual)}:b),labs:l.labs.map(lab=>lab.visuals?{...lab,visuals:lab.visuals.map(v=>({...v,visual:emit(v.visual)}))}:lab)}))};
 const url=URL.createObjectURL(new Blob([JSON.stringify(content)],{type:"application/json"}));const a=document.createElement("a");a.href=url;a.download="course.json";document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function CourseActions() {
  const session = useQuery({ queryKey: ["session"], queryFn: api.session });
  const qc = useQueryClient();
  const nav = useNavigate();
  const [mode, setMode] = useState<"new"|"import"|null>(null);
  const [title,setTitle] = useState("");
  const [selection,setSelection] = useState<Selection|null>(null);
  const create = useMutation({mutationFn: () => api.newCourse(title),onSuccess: c => {
    void qc.invalidateQueries({queryKey:["learning"]}); nav("/learning/"+c.id);
  }});
  const preview = useMutation({ mutationFn: async (file: File): Promise<Selection> => {
    if (file.size > limit) throw new Error("Choose a package no larger than 256 KiB.");
    const format = file.name.toLowerCase().endsWith(".zip") ? "zip" : file.name.toLowerCase().endsWith(".json") ? "json" : null;
    if (!format) throw new Error("Choose a .json manifest or a .zip course package.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let raw = "";
    for (const byte of bytes) raw += String.fromCharCode(byte);
    const contents = btoa(raw);
    const { bundle } = await api.previewCourseFile(format, contents);
    const current = (await api.courseDrafts()).find(x => x.course_id === bundle.course_id);
    return { bundle, format, contents, request_id: "import-"+crypto.randomUUID(), base: current?.revision_id };
  }, onSuccess: setSelection });
  const stage = useMutation({mutationFn: async () => {
    if (!selection) throw new Error("Preview the package first.");
    return api.stageCourseFile(selection.format,selection.contents,selection.request_id,selection.base);
  },onSuccess: r => {
    void qc.invalidateQueries({queryKey:["classroom-drafts"]}); nav("/learning/drafts/"+r.revision_id);
  }});
  if (!session.data?.local) return null;
  return <div className="mb-5 space-y-3">
    <div className="flex flex-wrap gap-2">
      <Button onClick={() => setMode(x => x === "new" ? null : "new")}>New course</Button>
      <Button onClick={() => setMode(x => x === "import" ? null : "import")}>Import course</Button>
    </div>
    {mode === "new" && <Card className="p-4">
      <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();create.mutate();}}>
        <label className="grow">Course title <input className={inputClass} maxLength={100} required value={title} onChange={e=>setTitle(e.target.value)} /></label>
        <Button type="submit" disabled={create.isPending || !title.trim()}>Create empty course</Button>
      </form><ErrorNote error={create.error}/>
    </Card>}
    {mode === "import" && <Card className="p-4 space-y-3">
      <p>A version 1 or 2 <code>course.json</code> or ZIP containing that file only. Import creates a draft. No scripts, attachments, scores, or progress are imported.</p>
      <label className="block">Course file <input className={inputClass} type="file" accept=".zip,.json" disabled={preview.isPending || stage.isPending} onChange={e=>{
        setSelection(null); stage.reset(); const file = e.target.files?.[0]; if(file) preview.mutate(file);
      }}/></label>
      {preview.isPending && <Loading/>}
      <ErrorNote error={preview.error ?? stage.error}/>
      {selection && <div className="space-y-2" aria-live="polite">
        <p className="font-semibold">{selection.bundle.title}</p>
        <p>{selection.bundle.lessons.length} lessons · {selection.bundle.sources.length} sources</p>
        {selection.base && <p>This adds a revision. The current course remains unchanged until you publish it.</p>}
        <ol className="ml-5 list-decimal">{selection.bundle.lessons.map(l=><li key={l.id}>{l.title}</li>)}</ol>
        <Button onClick={()=>stage.mutate()} disabled={stage.isPending}>Save draft for review</Button>
      </div>}
    </Card>}
  </div>;
}

function CourseTrashButton({kind, title, disabled, onClick}: {
  kind: "course" | "draft"; title: string; disabled: boolean; onClick: () => void;
}) {
  return <Button type="button" variant="danger"
    className="min-h-11 border border-rose-200 bg-rose-50/70 text-rose-800 hover:border-rose-400 hover:bg-rose-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-500 dark:border-rose-900/80 dark:bg-rose-950/30 dark:text-rose-200 dark:hover:bg-rose-900/50"
    disabled={disabled} aria-label={`Move ${kind} to Trash: ${title}`} onClick={onClick}>
    <Trash2 size={16} aria-hidden="true" /> Move {kind} to Trash
  </Button>;
}

export function CourseDraftList() {
  const session = useQuery({ queryKey: ["session"], queryFn: api.session });
  const local = session.data?.local === true;
  const qc = useQueryClient();
  const [status, setStatus] = useState("");
  const drafts = useQuery({ queryKey: ["classroom-drafts"], queryFn: api.courseDrafts, enabled: local, refetchInterval: 15000 });
  const trash = useQuery({ queryKey: ["classroom-trash"], queryFn: api.classroomTrash, enabled: local, refetchInterval: 15000 });
  const change = useMutation({
    mutationFn: ({kind, id, trashed}: {kind:"course"|"draft"; id:string; trashed:boolean}) =>
      api.setClassroomTrashed(kind, id, trashed),
    onSuccess: async ({trashed}, {kind}) => {
      await Promise.all(["classroom-trash", "classroom-drafts", "classroom-published", "classroom-draft",
        "classroom-course", "classroom-progress", "classroom-latest-receipt", "lesson-options", "related-learning-tasks"].map(key =>
        qc.invalidateQueries({queryKey:[key]})));
      setStatus(trashed ? (kind === "course" ? "Course moved to Trash." : "Draft moved to Trash.")
        : (kind === "course" ? "Course restored." : "Draft restored."));
    },
  });
  if (!local) return null;
  const moveToTrash = (kind:"course"|"draft", id:string, title:string) => {
    const explanation = kind === "course"
      ? "All versions and answers are kept and can be restored from Trash."
      : "The current published course is unchanged. You can restore this draft from Trash.";
    if (!window.confirm(`Move ${kind} “${title}” to Trash?

${explanation}`)) return;
    setStatus("");
    change.mutate({kind,id,trashed:true});
  };
  const trashDraft = (r:CourseRevision) => <CourseTrashButton kind="draft" title={r.title}
    disabled={change.isPending} onClick={()=>moveToTrash("draft",r.revision_id,r.title)}/>;
  const groups = new Map<string, CourseRevision[]>();
  for (const rev of drafts.data ?? []) groups.set(rev.course_id, [...(groups.get(rev.course_id) ?? []), rev]);
  return <section className="mt-8 space-y-3 border-t border-slate-500/20 pt-5">
    <div>
      <h2 className="font-semibold">Manage course versions</h2>
      <p className="text-sm muted">A review replaces the current version of the same course. Older versions and their answers stay in history.</p>
    </div>
    <ErrorNote error={drafts.error ?? trash.error ?? change.error}/>
    <p className={status ? "text-sm" : "sr-only"} role="status">{status}</p>
    {!groups.size && <p className="text-sm muted">Imported packages and drafts from ChatGPT appear here.</p>}
    {[...groups].map(([course, rows]) => {
      const current = rows.find(r => r.published);
      const pending = rows.find(r => r.latest && !r.published && !r.previously_published);
      const history = rows.filter(r => r.revision_id !== current?.revision_id && r.revision_id !== pending?.revision_id);
      const title = current?.title ?? rows[0]!.title;
      return <Card key={course} className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0"><p className="font-semibold">{title}</p>
            <p className="text-sm muted">{current ? "One published version" : "Not published yet"}{pending ? " · Draft ready to review" : ""}</p>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            {current && <Link className="underline" to={"/learning/classroom/" + course}>Open current</Link>}
            {pending && <Link className="font-semibold underline" to={"/learning/drafts/" + pending.revision_id}>Review draft</Link>}
            {pending && trashDraft(pending)}
          </div>
        </div>
        {history.length > 0 && <details className="text-sm">
          <summary>Version history ({history.length})</summary>
          <ul className="mt-2 space-y-2">{history.map(r => <li key={r.revision_id} className="flex flex-wrap items-center gap-2">
            <Link className="underline" to={"/learning/drafts/" + r.revision_id}>{new Date(r.created_at).toLocaleString()}</Link>
            <span className="muted">{r.previously_published ? "Previously published" : "Older draft"}</span>
            {!r.previously_published && trashDraft(r)}
          </li>)}</ul>
        </details>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-500/15 pt-3">
          <CourseTrashButton kind="course" title={title} disabled={change.isPending}
            onClick={()=>moveToTrash("course",course,title)}/>
          <span className="text-xs muted">Moves all versions. You can restore them from Trash.</span>
        </div>
      </Card>;
    })}
    {!!trash.data?.length && <details className="rounded-lg border border-slate-500/20 p-4 text-sm">
      <summary className="cursor-pointer font-semibold">Trash ({trash.data.length})</summary>
      <ul className="mt-2 divide-y divide-slate-500/15">{trash.data.map(item=><li key={item.kind+":"+item.id} className="flex items-center justify-between gap-3 py-2">
        <div className="min-w-0"><p className="break-words font-medium">{item.title}</p>
          <p className="muted">{item.kind === "course" ? "Course" : "Draft"} · {new Date(item.trashed_at).toLocaleString()}</p>
        </div>
        <Button type="button" variant="ghost" aria-label={`Restore ${item.kind} ${item.title}`} disabled={change.isPending}
          onClick={()=>{setStatus("");change.mutate({kind:item.kind,id:item.id,trashed:false});}}>Restore</Button>
      </li>)}</ul>
    </details>}
  </section>;
}

export function RelatedTasks({id}: {id:string}) {
  const related = useQuery({queryKey:["related-learning-tasks",id],queryFn:()=>api.relatedTasks(id)});
  if (!related.data?.length) return null;
  return <section className="mt-6 space-y-2">
    <h2 className="font-semibold">Related project tasks</h2>
    <ul>{related.data.map((t,i)=><li key={t.ref+":"+i}><Link className="underline" to={"/projects/"+t.project}>{t.projectTitle} · {t.title}</Link> ({t.status})</li>)}</ul>
  </section>;
}

// Serialize lesson changes within the desktop window so a slower save for an
// earlier chapter cannot overwrite a more recent navigation.
let resumeWrites: Promise<unknown> = Promise.resolve();
export function classroomResumeCandidate<T extends {id:string}>(lessons:readonly T[], hash:string, hasSavedCursor:boolean) {
  if (hash) return lessons.find(lesson => lesson.id === hash.slice(1));
  // Opening the course landing page merely displays its first lesson. It
  // must not replace an existing cursor, especially after a Drive restore.
  return hasSavedCursor ? undefined : lessons[0];
}

export function ClassroomPage({draft=false}:{draft?:boolean}) {
  const [layout]=useLayout();
  const {id=""} = useParams();
  const localReader=useQuery({queryKey:["session"],queryFn:api.session,networkMode:"always"}).data?.local===true;
  const query = useQuery({queryKey:[draft?"classroom-draft":"classroom-course",id],queryFn:()=>draft?api.courseDraft(id):api.publishedCourse(id),networkMode:"always"});
  const { hash, search } = useLocation();
  const qc=useQueryClient();
  const resume=useQuery({queryKey:["classroom-resume"],queryFn:api.classroomResume,networkMode:"always"});
  const rememberedVisit=useRef<string|null>(null);
  const requested = new URLSearchParams(search).get("tab");
  const tab = requested === "lab" || requested === "check" ? requested : "learn";
  useEffect(()=>{
    if(draft||!usesReadingLayout(layout)||!query.data||resume.isPending)return;
    const course = query.data.course_id;
    const visit = course + "#" + hash;
    if (rememberedVisit.current === visit) return;
    rememberedVisit.current = visit;
    const resumeEnabled = resume.data?.enabled === true;
    const lesson=classroomResumeCandidate(query.data.bundle.lessons,hash,resumeEnabled && !!resume.data?.resume);
    if (!lesson) return;
    rememberFieldbookLesson({course,lesson:lesson.id,title:classroomTitle(lesson.title)});
    if (resumeEnabled) {
      resumeWrites = resumeWrites.then(async () => {
        // A restore may finish while an implicit first-page visit is waiting
        // for earlier writes. Re-read the local cursor before initializing it.
        if (!hash && (await api.classroomResume()).resume) return;
        const state = await api.saveClassroomResume(course, lesson.id);
        qc.setQueryData(["classroom-resume"], state);
      }).catch(() => { /* never disrupt an open lesson; a later visit can retry */ });
    }
  },[draft,layout,query.data,hash,resume.data,resume.isPending,qc]);
  const revision = query.data?.revision_id ?? "";
  const progress = useQuery({
    queryKey:["classroom-progress",id,revision],
    queryFn:()=>api.courseProgress(id,revision),
    enabled:!draft && tab==="check" && !!revision,
    networkMode:"always",
  });
  const nav=useNavigate();
  const action=useMutation({
    mutationFn:(mode:"publish"|"restore")=>api.makeCourseCurrent(id,mode),
    onSuccess:()=>{void qc.invalidateQueries(); nav("/learning/classroom/"+query.data?.course_id+search+hash);}
  });
  if(query.isPending) return <Loading/>;
  if(query.error || !query.data) return <ErrorNote error={query.error}/>;
  const d=query.data;
  const label=lessonLabels(d.bundle.language);
  const thai=isThaiLesson(d.bundle.language);
  const selected = Math.max(0, d.bundle.lessons.findIndex(l => l.id === hash.slice(1)));
  const lesson = d.bundle.lessons[selected]!;
  const saved = new Map(progress.data?.filter(a=>a.lesson_id===lesson.id).map(a=>[a.question_id,a]));
  const path = draft ? "/learning/drafts/" + id : "/learning/classroom/" + id;
  const lessonLink = (topic: string, panel = tab) => path + (panel === "learn" ? "" : "?tab=" + panel) + "#" + topic;
  const sections = [{id:"learn", label:label.learn}, {id:"lab",label:thai?"แล็บ":label.lab}, {id:"check",label:thai?"แบบทดสอบ":label.check}] as const;
  const sources = d.bundle.sources.filter(s => lesson.source_ids.includes(s.id));
  const downloads = sources.filter(s => /[.](pcap|pcapng)(?:$|[?#])/i.test(s.url));
  const dayBased = d.bundle.lessons.every(l => /^day-[0-9]+$/.test(l.id));
  const dayLabel = (i: number) => (dayBased ? label.day : label.lesson) + " " + (i + 1);
  const outline=classroomOutline(lesson.blocks,lesson.id);
  const topic=classroomTitle(lesson.title);
  const allChapters=thai?"ทุกบท":"All chapters";
  const chapterNumber=(i:number)=>String(i+1).padStart(2,"0");
  const toTop=()=>document.getElementById(lesson.id)?.scrollIntoView({block:"start"});
  const options=d.bundle.lessons.map((l,i)=><option key={l.id} value={l.id}>{chapterNumber(i)} · {classroomTitle(l.title)}</option>);
  const prompt=lesson.guidance?.question ?? lesson.questions[0]?.prompt;
  return <div className="classroom-reading" lang={thai?"th":undefined}>
    <header className="classroom-reading__bar">
      <Link to="/learning" aria-label={label.back}>
        <span className="classroom-reading__mark"><img src={classroomMark} alt="" width="20" height="20"/></span>
        <span className="classroom-reading__wordmark">TESSERACT</span><span className="classroom-reading__back">{label.back}</span>
      </Link>
      <p className="classroom-reading__course">{d.title}</p>
      {localReader&&<button type="button" className="studio-action" title={thai?"ส่งออกเฉพาะเนื้อหาและเฉลย ไม่รวมประวัติหรือคำตอบของผู้เรียน":"Course content and authored answer keys only. No learner progress or history."} onClick={()=>downloadLessonManifest(d.bundle)}>{thai?"ดาวน์โหลด course.json":"Download course.json"}</button>}
    </header>
    <div className="classroom-reading__page">
      {draft && <Card className="p-4 space-y-2 mb-5">
        <p className="font-semibold">{d.published ? "Current version" : d.previously_published ? "Version history preview" : "Draft preview"}</p>
        <p className="text-sm muted">Updating replaces the current version, not the course. Unchanged questions keep their answers.</p>
        <div className="flex flex-wrap gap-2">
          {d.latest && !d.previously_published && <Button disabled={action.isPending} onClick={()=>{if(confirm("Make this reviewed draft the current course version?")) action.mutate("publish");}}>Update current course</Button>}
          {d.previously_published && !d.published && <Button disabled={action.isPending} onClick={()=>{if(confirm("Restore this previously published revision?")) action.mutate("restore");}}>Restore this version</Button>}
          {d.published && <Link className="underline" to={"/learning/classroom/" + d.course_id}>Open in Learning</Link>}
        </div><ErrorNote error={action.error}/>
      </Card>}
      <section key={lesson.id} id={lesson.id} className="classroom-reading__lesson">
        <div className="classroom-reading__hero">
          <p className="classroom-reading__kicker">{d.title} / {thai?"ห้องเรียน":"Classroom"}</p>
          <h1>{topic}</h1>
          <p className="classroom-reading__meta">{label.lesson} {chapterNumber(selected)} {label.of} {d.bundle.lessons.length}{dayBased?<> · {thai?"แผนอ่าน":"Study plan"} {dayLabel(selected)}</>:null}</p>
        </div>
        <nav aria-label={label.lessonDays} className="classroom-reading__picker">
          <div className="classroom-reading__chips">
            {chapterWindow(d.bundle.lessons.length,selected).map(i=>{
              const l=d.bundle.lessons[i]!;
              return <Link key={l.id} to={lessonLink(l.id,"learn")} title={classroomTitle(l.title)}
                aria-current={l.id===lesson.id?"step":undefined}>{chapterNumber(i)} · {classroomTitle(l.title)}</Link>;
            })}
          </div>
          <select className="classroom-reading__compact" aria-label={label.lessonDays} value={lesson.id}
            onChange={e=>nav(lessonLink(e.target.value,"learn"))}>{options}</select>
          <select className="classroom-reading__all" aria-label={allChapters} value="" onChange={e=>{if(e.target.value)nav(lessonLink(e.target.value,"learn"));}}>
            <option value="" disabled>{allChapters}</option>{options}
          </select>
        </nav>
        <nav aria-label={label.sections} className="classroom-reading__tabs">
          {sections.map(p=><Link key={p.id} to={lessonLink(lesson.id,p.id)} aria-current={p.id===tab?"page":undefined}>{p.label}</Link>)}
        </nav>
        {tab==="learn" && <>
          <div className="classroom-reading__objective classroom-reading__measure">
            <p className="classroom-reading__kicker">{thai?"ก่อนเริ่ม":"Before you start"}</p>
            <h2>{thai?"หลังจบบทนี้":"By the end of this lesson"}</h2>
            <p>{lesson.objective}</p>
          </div>
          {outline.length>(usesReadingLayout(layout)?1:0)&&<nav aria-label={label.outline} className="classroom-reading__outline">
            <h2 className="font-semibold">{label.outline}</h2>
            <ul>{outline.map((item,i)=><li key={item.id}><a href={"#"+item.id} onClick={e=>{
              e.preventDefault();const target=document.getElementById(item.id);
              target?.focus({preventScroll:true});target?.scrollIntoView({block:"start"});
            }}>{chapterNumber(i)} {item.title}</a></li>)}</ul>
          </nav>}
          <article aria-label={label.content} className="classroom-reading__article">
            {lesson.blocks.map((b,i) => b.type==="text" ? (
              <div key={i} id={lesson.id+"-part-"+(i+1)} tabIndex={-1} className="classroom-reading__text"><Markdown text={b.markdown}/></div>
            ):(
              <section key={i} id={lesson.id+"-part-"+(i+1)} aria-label={b.visual.title} className="classroom-reading__visual">
                <h3>{b.visual.title}</h3>
                <Suspense fallback={<Loading/>}><Visual visual={b.visual} language={d.bundle.language}/></Suspense>
                <details><summary>{label.steps}</summary><p>{b.fallback}</p></details>
              </section>
            ))}
          </article>
          {(prompt||lesson.labs.length>0||lesson.questions.length>0)&&<section className="classroom-reading__after">
            {prompt&&<div className="classroom-reading__measure">
              <p className="classroom-reading__kicker">{thai?"ลองตอบ":"Try it first"}</p>
              <h2 className="classroom-reading__section-title">{thai?"ลองทำนายก่อนเปิดเฉลย":"Make a prediction"}</h2>
              <p className="muted">{prompt}</p>
            </div>}
            {lesson.guidance&&<div className="classroom-reading__recap classroom-reading__measure">
              <h3 className="font-semibold">{thai?"สรุปที่ควรจำ":"Key takeaways"}</h3>
              <ul>{lesson.guidance.takeaways.map((t,i)=><li key={i}>{t}</li>)}</ul>
            </div>}
            <div className="classroom-reading__next">
              {lesson.labs.length>0&&<Link to={lessonLink(lesson.id,"lab")} onClick={toTop}>{thai?"ไปแล็บ":"Open lab"}</Link>}
              {lesson.questions.length>0&&<Link to={lessonLink(lesson.id,"check")} onClick={toTop}>{thai?"ไปแบบทดสอบ":"Open check"}</Link>}
            </div>
          </section>}
        </>}
        {tab === "lab" && <PracticeLab labs={lesson.labs} downloads={downloads} thai={thai} empty={label.noLab}/>}
        {tab === "check" && <div className="classroom-reading__panel-stack classroom-reading__check">
          <h2 className="classroom-reading__section-title">{label.knowledge}</h2>
          {!draft && lesson.questions.length>0 && (progress.error ? <ErrorNote error={progress.error}/> :
            progress.isPending ? <Loading/> : <p className="text-sm muted">{saved.size} {label.saved}</p>)}
          {lesson.questions.length===0 && <p>{label.noQuestions}</p>}
          {draft ? lesson.questions.map(q=><details key={q.id} className="classroom-reading__panel"><summary>{q.prompt}</summary>{q.type==="explain" ? <><p>{q.model_answer}</p><ul className="list-disc ml-5">{q.rubric.map((r,i)=><li key={i}>{r}</li>)}</ul></> :
            <><ul className="list-disc ml-5">{q.choices.map((choice,i)=><li key={i}>{choice}{q.correct.includes(i) ? " (correct)" : ""}</li>)}</ul><p>{q.explanation}</p></>}</details>) :
            progress.isSuccess && lesson.questions.length>0 && <ClassroomChecks key={d.revision_id+":"+lesson.id} course={d} lesson={lesson} saved={saved}/>}
        </div>}
        {tab !== "check" && sources.length>0 && <details className="classroom-reading__sources">
          <summary>{label.sources}</summary>
          <ul className="mt-2 space-y-1">{sources.map(s=><li key={s.id}><ExternalReference href={s.url} className="underline break-words">{s.title}</ExternalReference></li>)}</ul>
        </details>}
      </section>
      {!draft && <RelatedTasks id={d.course_id}/>}
    </div>
  </div>;
}


function PracticeLab({labs,downloads,thai,empty}:{
  labs:Bundle["lessons"][number]["labs"]; downloads:Bundle["sources"]; thai:boolean; empty:string;
}){
  const words=thai?{
    practice:"\u0e41\u0e25\u0e47\u0e1a\u0e1b\u0e23\u0e30\u0e08\u0e33\u0e1a\u0e17",setup:"\u0e01\u0e48\u0e2d\u0e19\u0e40\u0e23\u0e34\u0e48\u0e21", steps:"\u0e02\u0e31\u0e49\u0e19\u0e15\u0e2d\u0e19", expected:"\u0e1c\u0e25\u0e17\u0e35\u0e48\u0e04\u0e27\u0e23\u0e40\u0e2b\u0e47\u0e19",
    cleanup:"\u0e40\u0e01\u0e47\u0e1a\u0e07\u0e32\u0e19",files:"\u0e44\u0e1f\u0e25\u0e4c\u0e1d\u0e36\u0e01", offline:"\u0e44\u0e21\u0e48\u0e15\u0e49\u0e2d\u0e07\u0e15\u0e48\u0e2d\u0e40\u0e19\u0e47\u0e15",online:"\u0e15\u0e49\u0e2d\u0e07\u0e15\u0e48\u0e2d\u0e40\u0e19\u0e47\u0e15",lab:"\u0e41\u0e25\u0e47\u0e1a",
  }:{practice:"Practice lab",setup:"Before you start",steps:"Steps",expected:"What you should see",cleanup:"Cleanup",files:"Practice files",offline:"Offline",online:"Internet required",lab:"Lab"};
  const title=(lab:typeof labs[number],i:number)=>lab.title??(lab.prerequisites.length>1?lab.prerequisites[0]:undefined)??(words.lab+" "+(i+1));
  return <section className="classroom-lab" data-has-files={downloads.length>0||undefined} aria-label={words.practice}>
    {downloads.length>0&&<aside className="classroom-lab__files" aria-label={words.files}>
      <h3>{words.files}</h3>
      <ul>{downloads.map(s=><li key={s.id}><ExternalReference href={s.url}>{s.title}</ExternalReference></li>)}</ul>
    </aside>}
    <div className="classroom-lab__main">
    {!labs.length&&<div><h2 className="classroom-reading__section-title">{words.practice}</h2><p className="muted">{empty}</p></div>}
    {labs.length>1&&<nav className="classroom-reading__outline classroom-lab__index" aria-label={words.practice}>
      <h2 className="font-semibold">{words.practice}</h2>
      <ul>{labs.map((lab,i)=><li key={i}><a href={"#practice-"+(i+1)} onClick={event=>{
        event.preventDefault();const item=document.getElementById("practice-"+(i+1));
        item?.focus({preventScroll:true});item?.scrollIntoView({block:"start"});
      }}>{String(i+1).padStart(2,"0")}. {title(lab,i)}</a></li>)}</ul>
    </nav>}
    {labs.map((lab,i)=>{
      const prep=lab.title||lab.prerequisites.length<2?lab.prerequisites:lab.prerequisites.slice(1);
      return <article key={i} id={"practice-"+(i+1)} tabIndex={-1} className="classroom-lab__article">
        <header>
          <p className="classroom-reading__kicker">{words.practice}{labs.length>1?" "+String(i+1).padStart(2,"0"):""}</p>
          <h2 className="classroom-reading__section-title">{title(lab,i)}</h2>
          <p className="muted">{lab.platform==="both"?"Windows / Linux":lab.platform==="windows"?"Windows":"Linux"}{" \u00b7 "}{words[lab.environment]}</p>
        </header>
        {prep.length>0&&<section data-lab-section="setup" aria-label={words.setup} className="classroom-lab__setup">
          <h3>{words.setup}</h3><ul className="classroom-lab__prereqs">{prep.map((x,j)=><li key={j}>{x}</li>)}</ul>
        </section>}
        <section data-lab-section="steps" aria-label={words.steps}>
          <h3>{words.steps}</h3>
          <ol className="classroom-lab__steps">{lab.steps.map((step,j)=>{
            const [lead,...lines]=step.split(/\r?\n/);
            const media=lab.visuals?.find(x=>x.after_step===j+1);
            return <li key={j}><div className="classroom-lab__step-text">
              <p>{lead}</p>
              {lines.filter(line=>line.trim()).map((line,k)=><p key={k} className="muted">{line}</p>)}
            </div>{media&&<section className="classroom-reading__visual classroom-lab__step-media" aria-label={media.visual.title}>
              <h3>{media.visual.title}</h3>
              <Suspense fallback={<Loading/>}><Visual visual={media.visual} language={thai?"th":"en"}/></Suspense>
              <details><summary>{thai?"\u0e2d\u0e48\u0e32\u0e19\u0e04\u0e33\u0e2d\u0e18\u0e34\u0e1a\u0e32\u0e22\u0e41\u0e17\u0e19\u0e20\u0e32\u0e1e":"Read the visual description"}</summary><p>{media.fallback}</p></details>
            </section>}</li>;
          })}</ol>
        </section>
        <section data-lab-section="expected" className="classroom-lab__result">
          <h3>{words.expected}</h3><p>{lab.expected}</p>
        </section>
        {lab.cleanup&&<section data-lab-section="cleanup"><h3>{words.cleanup}</h3><p className="muted">{lab.cleanup}</p></section>}
      </article>;
    })}
    </div>
  </section>;
}

type StudyAnswer = string | number[];
type CheckLesson = Bundle["lessons"][number];
const isChoices=(value:unknown):value is number[]=>Array.isArray(value) && value.every(i=>Number.isSafeInteger(i) && i>=0);
export function readableClassroomAnswer(type:CheckLesson["questions"][number]["type"], saved:CourseProgress|undefined, draft:StudyAnswer|undefined):StudyAnswer {
  if (type==="explain") return saved ? saved.answer : typeof draft==="string"?draft:"";
  if (!saved) return isChoices(draft)?draft:[];
  try {const value:unknown=JSON.parse(saved.answer);return isChoices(value)?value:[];} catch {return [];}
}

function ClassroomChecks({course,lesson,saved}:{course:CourseDetail;lesson:CheckLesson;saved:Map<string,CourseProgress>}) {
  const qc=useQueryClient();
  const label=lessonLabels(course.bundle.language), thai=isThaiLesson(course.bundle.language);
  const {course_id:id,revision_id:revision}=course;
  const draftKey=["classroom-answer-draft",id,revision,lesson.id] as const;
  const progressKey=["classroom-progress",id,revision] as const;
  const draft=useStudyDraft({key:draftKey,load:signal=>api.classroomAnswerDraft(id,revision,lesson.id,signal),
    save:record=>api.storeClassroomAnswerDraft(id,record)});
  const section=useRef<HTMLDivElement|null>(null), restored=useRef(false), lock=useRef(false);
  const [clearing,setClearing]=useState(false);
  const [attempts]=useState(()=>new Map<string,{id:string;answer:StudyAnswer}>());
  const index=draft.draft?.index;
  const canResume=typeof index==="number" && Number.isInteger(index) && index>=0 && index<lesson.questions.length;
  const jump=(i:number)=>section.current?.querySelector('[data-check-index="'+i+'"]')?.scrollIntoView?.({block:"start"});
  useEffect(()=>{
    if (!draft.ready||restored.current) return;
    restored.current=true;
    if (canResume) jump(index);
  },[draft.ready,canResume,index]);
  const grade=useMutation({
    networkMode:"always",
    mutationFn:async ({question,answer,attempt}:{question:string;answer:StudyAnswer;attempt:string})=>{
      if (!await draft.flush()) throw new Error(thai?"กรุณาบันทึกร่างก่อนตรวจคำตอบ":"Save your draft before checking the answer.");
      const latest=draft.readLatest();
      if (!latest || latest.revision!==revision || JSON.stringify(latest.answers[question])!==JSON.stringify(answer)) {
        throw new Error(thai?"ร่างคำตอบเปลี่ยนไป กรุณาตรวจสอบอีกครั้ง":"The saved draft changed. Review it before checking the answer.");
      }
      return api.submitCourseAnswer(id,{revision_id:revision,lesson_id:lesson.id,question_id:question,attempt_id:attempt,answer,
        draftToken:latest.token,draftRevision:latest.revision});
    },
    onSuccess:async ({score},{question,attempt,answer})=>{
      await qc.cancelQueries({queryKey:progressKey,exact:true});
      qc.setQueryData<CourseProgress[]>(progressKey,old=>[...(old??[]).filter(a=>a.lesson_id!==lesson.id||a.question_id!==question),
        {attempt_id:attempt,revision_id:revision,lesson_id:lesson.id,question_id:question,score,
          answer:typeof answer==="string"?answer.trim():JSON.stringify([...answer].sort((a,b)=>a-b))}]);
    },
    onSettled:async ()=>{
      // An uncertain response can still have committed the attempt. Both
      // caches must reflect the host before an older draft may be edited.
      await Promise.all([qc.invalidateQueries({queryKey:progressKey,exact:true}),qc.invalidateQueries({queryKey:draftKey,exact:true})]);
    },
  });
  const blocked=!draft.ready||clearing||grade.isPending||!!draft.problem;
  const editable=(question:string)=>!blocked&&!lock.current&&!saved.has(question);
  const ungraded=(answers:Record<string,StudyAnswer>)=>Object.fromEntries(Object.entries(answers).filter(([q])=>!saved.has(q)));
  const edit=(question:string,i:number,change:(previous:StudyAnswer|undefined)=>StudyAnswer)=>{
    if (!editable(question)) return;
    draft.update(prior=>{
      const answers=ungraded(prior.answers), answer=change(answers[question]);
      if (answer.length) answers[question]=answer; else delete answers[question];
      return {...prior,clear:undefined,index:i,answers};
    });
  };
  const submit=(question:string,answer:StudyAnswer)=>{
    if (!editable(question)) return;
    let attempt=attempts.get(question);
    if (!attempt || JSON.stringify(attempt.answer)!==JSON.stringify(answer)) {
      attempt={id:crypto.randomUUID(),answer}; attempts.set(question,attempt);
    }
    lock.current=true;
    void grade.mutateAsync({question,answer,attempt:attempt.id}).catch(()=>{}).finally(()=>{lock.current=false;});
  };
  const clear=()=>{
    if (blocked||lock.current||!window.confirm(thai?"ล้างเฉพาะคำตอบที่ยังไม่ได้ตรวจในบทนี้ใช่ไหม?":"Clear only unfinished answers in this lesson?")) return;
    lock.current=true; setClearing(true);
    draft.update(prior=>({...prior,clear:true,index:null,answers:{}}));
    void draft.flush().finally(()=>{setClearing(false);lock.current=false;});
  };
  const hasUnfinished=Object.keys(draft.draft?.answers??{}).some(q=>!saved.has(q));
  return <div className="classroom-reading__panel-stack" ref={section}>
    {draft.loadFailed ? <div role="alert"><p>{thai?"โหลดร่างคำตอบไม่ได้":"Could not load unfinished answers."}</p>
      <Button variant="ghost" onClick={draft.checkAgain}>{thai?"ลองใหม่":"Try again"}</Button></div> :
      !draft.ready ? <Loading/> : <div className="flex flex-wrap items-center gap-2 text-sm muted">
        <p role="status">{draft.saving ? (thai?"กำลังบันทึกร่าง…":"Saving unfinished answers…") :
          hasUnfinished&&!draft.problem ? (thai?"บันทึกร่างในเครื่องแล้ว ยังไม่ได้ตรวจคำตอบ":"Draft saved on this device. Not graded.") : null}</p>
        {canResume && <Button variant="ghost" onClick={()=>jump(index)}>{thai?"กลับไปข้อ ":"Resume question "}{index+1}</Button>}
        {(hasUnfinished||canResume) && <Button variant="ghost" disabled={blocked} onClick={clear}>{thai?"ล้างร่างคำตอบ":"Clear unfinished answers"}</Button>}
      </div>}
    {draft.problem==="save" && <div role="alert"><p>{thai?"บันทึกร่างไม่สำเร็จ คำตอบยังอยู่บนหน้าจอนี้":"Draft not saved. Keep this app open and retry."}</p>
      <Button variant="ghost" disabled={draft.saving} onClick={draft.retry}>{thai?"ลองบันทึกอีกครั้ง":"Retry save"}</Button></div>}
    {draft.problem==="conflict" && <div role="alert"><p>{thai?"มีร่างอีกฉบับ คำตอบที่ยังไม่ได้บันทึกยังอยู่บนหน้าจอนี้":"A saved copy changed. Your unsaved edits are still shown here."}</p>
      <Button variant="ghost" onClick={()=>{if(window.confirm(thai?"ใช้ร่างที่บันทึกไว้แทนคำตอบที่ยังไม่ได้บันทึกใช่ไหม?":"Discard these unsaved edits and load the saved copy?")) void draft.useSaved();}}>
        {thai?"ใช้ร่างที่บันทึกไว้":"Use saved draft"}</Button></div>}
    {(draft.ready||saved.size>0) && lesson.questions.map((q,i)=>{
      const record=saved.get(q.id), answer=readableClassroomAnswer(q.type,record,draft.draft?.answers[q.id]);
      return <div key={q.id} data-check-index={i} className="classroom-reading__panel space-y-2">
        <p className="font-semibold">{q.prompt}</p>
        {q.type==="explain" ? <textarea aria-label={label.entry} className={inputClass} maxLength={4000} disabled={!!record||blocked}
          value={typeof answer==="string"?answer:""} onChange={e=>{const value=e.target.value;edit(q.id,i,()=>value);}}/> :
          q.choices.map((choice,j)=><label className="classroom-reading__choice" key={j}><input type={q.type==="single"?"radio":"checkbox"}
            name={"check-"+q.id} disabled={!!record||blocked} checked={isChoices(answer)&&answer.includes(j)}
            onChange={()=>edit(q.id,i,previous=>{
              const choices=isChoices(previous)?previous:[];
              return q.type==="single"?[j]:choices.includes(j)?choices.filter(x=>x!==j):[...choices,j];
            })}/> {choice}</label>)}
        {grade.variables?.question===q.id && <ErrorNote error={grade.error}/>}
        {!record && <Button className="classroom-reading__action" disabled={blocked||(typeof answer==="string"?!answer.trim():!answer.length)}
          onClick={()=>submit(q.id,answer)}>{label.submit}</Button>}
        {record && <div aria-live="polite">{q.type==="explain" ? <><p>{q.model_answer}</p><ul className="list-disc ml-5">{q.rubric.map((r,j)=><li key={j}>{r}</li>)}</ul></> :
          <p>{record.score===1?label.correct:label.incorrect}{q.explanation}</p>}</div>}
      </div>;
    })}
  </div>;
}
