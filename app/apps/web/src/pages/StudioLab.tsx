import { useState } from "react";
import { Link } from "react-router";
import { ScenePlayer } from "../components/visuals/ScenePlayer.tsx";
import { cacheLesson } from "../components/visuals/studio/cache-lesson.ts";
import type { CacheMode } from "../components/visuals/studio/cache-lesson.ts";
const lessons={hit:cacheLesson("hit"),miss:cacheLesson("miss")};
/** Read-only, bundled model. Viewing a sample must never create or mutate a course/revision. */
export function StudioLab(){
 const [mode,setMode]=useState<CacheMode>("hit");const {scene,studio}=lessons[mode];
 return <main className="mx-auto max-w-5xl space-y-3">
  <Link to="/learning" className="text-sm underline">Back to Learning</Link>
  <header><p className="text-sm muted">Studio lab · Computer architecture</p>
   <h1 className="hud-title text-2xl">Where does a load go?</h1>
   <p className="mt-2">Follow the same CPU load through two outcomes. Watch which wires carry the request and which stay quiet.</p></header>
  <fieldset className="tess-studio-menu"><legend>Cache state before the load</legend>
   <button type="button" aria-pressed={mode==="hit"} onClick={()=>setMode("hit")}>Cache hit</button>
   <button type="button" aria-pressed={mode==="miss"} onClick={()=>setMode("miss")}>Cache miss</button></fieldset>
  <ScenePlayer key={mode} scene={scene} studio={studio} title={mode==="hit"?"Cache hit model":"Cache miss model"}/>
 </main>;
}

