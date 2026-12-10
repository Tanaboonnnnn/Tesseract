import { useState } from "react";
import { Link } from "react-router";
import { ScenePlayer } from "../components/visuals/ScenePlayer.tsx";
import { cacheLesson, type CacheMode } from "../components/visuals/studio/cache-lesson.ts";
import { pointerLesson, type PointerMode } from "../components/visuals/studio/pointer-lesson.ts";
const cache={hit:cacheLesson("hit"),miss:cacheLesson("miss")},pointers={a:pointerLesson("a"),b:pointerLesson("b")};
/** Both bundled demonstrations use the same player. Viewing them never creates or changes a course. */
export function StudioLab({example="cache"}:{example?:"cache"|"pointer"}){
 const [mode,setMode]=useState<CacheMode>("hit"),[target,setTarget]=useState<PointerMode>("a"),isCache=example==="cache";
 const {scene}=isCache?cache[mode]:pointers[target];
 return <main className="mx-auto max-w-5xl space-y-3">
  <Link to="/learning" className="text-sm underline">Back to Learning</Link>
  <header><p className="text-sm muted">Studio lab · {isCache?"Computer architecture":"C memory"}</p>
   <h1 className="hud-title text-2xl">{isCache?"Where does a load go?":"What does *p read?"}</h1>
   <p className="mt-2">{isCache?"The CPU cover is cut away. The flat grid beside it enlarges the on-die L1 cache; it is not a separate chip. The long board is a DIMM. Dotted links show logical transfers, not physical cables.":"A pointer is an address, not a cable. Set p to one of two live integers, then read the stored value. The cards are a diagram of memory, not physical hardware."}</p></header>
  <nav aria-label="Studio examples" className="tess-studio-menu"><Link className="studio-action" aria-current={isCache?"page":undefined} to="/learning/studio/cache">CPU cache</Link><Link className="studio-action" aria-current={!isCache?"page":undefined} to="/learning/studio/pointer">C pointers</Link></nav>
  {isCache?<fieldset className="tess-studio-menu"><legend>Cache state before the load</legend>
   <button type="button" aria-pressed={mode==="hit"} onClick={()=>setMode("hit")}>Cache hit</button>
   <button type="button" aria-pressed={mode==="miss"} onClick={()=>setMode("miss")}>Cache miss</button></fieldset>:
   <fieldset className="tess-studio-menu"><legend>Pointer assignment</legend>{(["a","b"] as const).map(x=><button key={x} type="button" aria-pressed={x===target} onClick={()=>setTarget(x)}>p = &amp;{x}</button>)}</fieldset>}
  <ScenePlayer key={example+":"+(isCache?mode:target)} scene={scene} title={isCache?"Cache "+mode+" model":"C pointer model"}/>
 </main>;
}
