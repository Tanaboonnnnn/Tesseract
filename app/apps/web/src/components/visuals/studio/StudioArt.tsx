import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { projectExplainer } from "@tesseract/core/pure";
import { phaseAt, pointOnRoute } from "./model.ts";
import type { Entity, Flow, Part, SceneClock, Status, Vec } from "./model.ts";
import type { Form } from "./form.ts";
const xy=(x:number,y:number,z:number)=>{const [u,v]=projectExplainer([x,y,z]);return [u*40,v*40] as const;};
const facet=(pts:readonly (readonly number[])[])=>pts.map(p=>p.join(",")).join(" ");
function shape(p:Part,w:number,d:number,h:number){
 const [x,y,z]=p.at;const [a,b,c]=p.size;const q=p.shape==="chamfer"?.09:0;
 const outline=p.outline??(p.shape==="drum"?Array.from({length:16},(_,i)=>[.5+Math.cos(i*Math.PI/8)*.5,.5+Math.sin(i*Math.PI/8)*.5]):
 q?[[q,0],[1-q,0],[1,q],[1,1-q],[1-q,1],[q,1],[0,1-q],[0,q]]:[[0,0],[1,0],[1,1],[0,1]]);
 const up=(u:number,v:number,high:boolean)=>xy((x+a*u)*w,(y+b*v)*d,(z+(high?c:0))*h);
 return <g data-surface={p.role}>
  {outline.map(([u,v],i)=>{const [u2,v2]=outline[(i+1)%outline.length]!;const nx=v2!-v!,ny=u!-u2!;
   if(nx+ny<=.001)return null;
   return <polygon key={i} className={nx>ny?"studio-side-b":"studio-side-a"} points={facet([up(u!,v!,false),up(u2!,v2!,false),up(u2!,v2!,true),up(u!,v!,true)])}/>;})}
  <polygon className="studio-face" points={facet(outline.map(([u,v])=>up(u!,v!,true)))}/>
 </g>;
}
const HardwareBody=memo(function HardwareBody({form,w,d,h}:{form:Form;w:number;d:number;h:number}){
 const parts=form.parts;
 return <>{parts.map((p,i)=><g key={i}>{shape(p,w,d,h)}</g>)}</>;
});
export function Hardware({entity:e,form,status}:{entity:Entity;form:Form;status:Status}){
 const [x,y]=xy(e.x,e.y,e.z);
 return <g transform={`translate(${x} ${y})`} className="tess-hardware" data-model-form={form.id} data-hardware={form.id} data-status={status}>
  <HardwareBody form={form} w={e.width??1} d={e.depth??1} h={e.height??1}/>
 </g>;
}
/** A single subscription to the player's sampled clock; a paused or hidden lesson queues no frame of its own. */
export function SignalBead({e,flow,at,clock,reduced}:{e:Entity;flow:Flow;at:number;clock:SceneClock;reduced:boolean}){
 const mark=useRef<SVGGElement>(null);
 const route=useMemo(()=>(e.points??[]).map(([x,y,z=0]):Vec=>[x+e.x,y+e.y,z+e.z]),[e.points,e.x,e.y,e.z]);
 useLayoutEffect(()=>{
  const draw=(ms:number)=>{const v=pointOnRoute(route,phaseAt(reduced?at+flow.period:ms,at,flow.period,flow.direction));const at2=xy(...v);
   mark.current?.setAttribute("transform",`translate(${at2[0]} ${at2[1]})`);};draw(clock.read());return reduced?undefined:clock.subscribe(draw);
 },[route,flow,at,clock,reduced]);
 return <g ref={mark} data-studio-bead={e.id} data-direction={flow.direction} className="tess-signal" data-status={flow.status} aria-hidden="true">
  <circle r="6.6" className="studio-bead-halo"/><circle r="3.5" className="studio-bead-core"/>
 </g>;
}
