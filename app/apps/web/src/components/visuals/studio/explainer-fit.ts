import type { Scene } from "@tesseract/core";
import type { Entity } from "./model.ts";

/** Constant for the scene's life. Explainers measure boxes from a lower corner on XY, not GL's center.
 * Include slider/keyframe extents, so camera framing does not drift as a lesson moves. */
export function fitExplainer(scene:Scene,panel:string){
 const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
 const include=(axis:number,a:number,b:number)=>{lo[axis]=Math.min(lo[axis]!,a);hi[axis]=Math.max(hi[axis]!,b);};
 for(const e of scene.entities.filter(e=>e.panel===panel))for(const [i,prop] of (["x","y","z"] as const).entries()){
  const initial=e[prop]??50; const vals=[initial,...(scene.tracks??[]).filter(t=>t.entity===e.id&&t.property===prop).flatMap(t=>t.frames.map(f=>f.value)),...(scene.controls??[]).filter(c=>c.target===e.id&&c.property===prop).flatMap(c=>[c.min,c.max])];
  const low=Math.min(...vals),high=Math.max(...vals);
  if(e.kind==="path"){const pts=(e.points??[]).map(p=>p[i]??0);if(pts.length)include(i,low+Math.min(...pts),high+Math.max(...pts));}
  else {const size=i===0?(e.width??1):i===1?(e.kind==="circle"?e.width??1:e.depth??1):e.height??1;
   const offset=e.kind==="circle"&&i<2?-size/2:e.kind==="point"?-.25:0;include(i,low+offset,high+offset+(e.kind==="point"?.5:size));}
 }
 if(!Number.isFinite(lo[0]!))return {scale:1,x:(x:number)=>x,y:(y:number)=>y,z:(z:number)=>z};
 const scale=76/Math.max(1,hi[0]!-lo[0]!,hi[1]!-lo[1]!,1.8*(hi[2]!-Math.min(0,lo[2]!)));
 return {scale,x:(x:number)=>50+(x-(lo[0]!+hi[0]!)/2)*scale,y:(y:number)=>50+(y-(lo[1]!+hi[1]!)/2)*scale,z:(z:number)=>48.3+(z-Math.min(0,lo[2]!))*scale};
}
type Points=NonNullable<Entity["points"]>;type Fit=ReturnType<typeof fitExplainer>;
const paths=new WeakMap<Fit,WeakMap<Points,Points>>();
export function toNative(entities:Entity[],f:Fit):Entity[] {
 let memo=paths.get(f);if(!memo){memo=new WeakMap();paths.set(f,memo);}const cache=memo;
 return entities.map(e=>{
  if(e.kind==="path"&&e.points){let pts=cache.get(e.points);if(!pts){pts=e.points.map(([x,y,z=0])=>[f.x(x),f.y(y),f.z(z)]);cache.set(e.points,pts);}
   // Translate the stable buffer, even when a path has an authored motion/opacity track.
   return {...e,x:e.x*f.scale,y:e.y*f.scale,z:50+e.z*f.scale,points:pts};}
  const w=e.kind==="point"?.5:e.width??1,d=e.kind==="circle"?w:e.depth??1,h=e.kind==="point"?.5:e.height??1;
  return {...e,x:f.x(e.x+(e.kind==="box"?w/2:0)),y:f.y(e.y+(e.kind==="box"?d/2:0)),z:f.z(e.z+h/2),width:w*f.scale,height:h*f.scale,depth:d*f.scale};
 });
}
