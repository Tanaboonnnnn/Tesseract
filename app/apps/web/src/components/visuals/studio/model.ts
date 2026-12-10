import type { Scene } from "@tesseract/core";

export type Vec = readonly [number,number,number];
export type Entity = Scene["entities"][number] & {opacity:number;z:number};
export type Variant = "client-edge"|"server-blade"|"network-node"|"storage-stack"|"cache-module"|"memory-cell";
export type Status = "idle"|"active"|"warning"|"error"|"data";
export type Flow = {id:string; direction:"forward"|"reverse"; period:number; status:Status};
export type StepInfo = {nodes:Readonly<Record<string,{state:Status;reading:string}>>; telemetry:string; flows?:readonly Flow[]};
export type Studio = {nodes:Readonly<Record<string,{variant:Variant;detail:string}>>; steps:Readonly<Record<string,StepInfo>>};
/** An author can use a box named "Server" in a math exercise. Never inspect free text or infer traffic. */
export function hardwareFor(e:Pick<Scene["entities"][number],"id"|"kind"|"appearance">,studio?:Studio):Variant|undefined {
 if(e.kind!=="box")return;
 return studio?.nodes[e.id]?.variant??({display:"client-edge","equipment-rack":"server-blade",splitter:"network-node",slab:undefined} as const)[e.appearance??"slab"];
}
export type Part = {shape:"chamfer"|"box"|"drum"; role:"base"|"body"|"plate"|"steel"|"socket"|"signal"; at:Vec;size:Vec};
const part=(role:Part["role"],at:Vec,size:Vec,shape:Part["shape"]="box"):Part=>({role,at,size,shape});
/** Local lower corners and extents, X/Y on table, Z up. Face sockets end at the authored footprint. */
function make(v:Variant):readonly Part[] {
 const base:Part[]=[part("base",[.03,.03,0],[.94,.94,.115],"chamfer"),part("body",[.015,.015,.115],[.97,.97,.61],"chamfer"),
  part("plate",[.055,.055,.725],[.89,.89,.075],"chamfer"),part("steel",[0,.39,.30],[.045,.22,.21]),
  part("socket",[0,.415,.335],[.055,.17,.12]),part("steel",[.955,.39,.30],[.045,.22,.21]),
  part("socket",[.963,.415,.335],[.037,.17,.12]),part("signal",[.12,.972,.52],[.34,.015,.06])];
 if(v==="server-blade")for(const y of [.18,.30,.42,.54,.66,.78])base.push(part("steel",[.18,y,.80],[.64,.045,.19]));
 if(v==="cache-module"||v==="memory-cell")for(const x of [.16,.40,.64]){base.push(part("socket",[x,.20,.80],[.18,.52,.16],"chamfer"));if(v==="memory-cell")base.push(part("steel",[x,.15,.80],[.18,.025,.05]));}
 if(v==="network-node")for(const x of [.13,.34,.55,.76])base.push(part("socket",[x,.96,.20],[.12,.032,.13]),part("steel",[x,.23,.80],[.025,.52,.12]));
 if(v==="storage-stack")for(const z of [.79,.865,.94])base.push(part("steel",[.18,.18,z],[.64,.64,.05],"drum"));
 if(v==="client-edge")base.push(part("socket",[.14,.18,.80],[.72,.48,.105],"chamfer"),part("plate",[.19,.23,.905],[.62,.38,.035],"chamfer"),part("steel",[.22,.74,.80],[.56,.045,.065]));
 return base;
}
const cache=new Map<Variant,readonly Part[]>();
export function hardwareParts(v:Variant){let p=cache.get(v);if(!p){p=make(v);cache.set(v,p);}return p;}
export const statusLabel:Record<Status,string>={idle:"Standby",active:"Active",warning:"Warning",error:"Fault",data:"Signal"};
export function phaseAt(time:number,start:number,period:number,direction:Flow["direction"]){
 const phase=Math.min(1,Math.max(0,(time-start)/Math.max(1,period)));
 return direction==="reverse"?1-phase:phase;
}
type Route={pts:readonly Vec[];ends:number[];length:number};
const routeLengths=new WeakMap<readonly Vec[],Route>();
function measure(pts:readonly Vec[]):Route{const known=routeLengths.get(pts);if(known)return known;
 const ends=[0];for(let i=1;i<pts.length;i++){const a=pts[i-1]!,b=pts[i]!;ends.push(ends[i-1]!+Math.hypot(b[0]-a[0],b[1]-a[1],b[2]-a[2]));}
 const result={pts,ends,length:ends.at(-1)??0};routeLengths.set(pts,result);return result;}
export function pointOnRoute(pts:readonly Vec[],phase:number):[number,number,number] {
 if(!pts.length)return [0,0,0];const {ends,length}=measure(pts);const distance=Math.min(1,Math.max(0,phase))*length;
 if(distance<=0||!length)return [...pts[0]!];const j=ends.findIndex(x=>x>=distance);const i=Math.max(1,j);const a=pts[i-1]!,b=pts[i]!;
 const t=(distance-ends[i-1]!)/(ends[i]!-ends[i-1]!||1);return [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];
}
export type SceneClock = {read:()=>number;subscribe:(fn:(ms:number)=>void)=>()=>void};
export function createSceneClock():SceneClock & {publish:(ms:number)=>void} {
 const listeners=new Set<(ms:number)=>void>();let ms=0;
 return {read:()=>ms,subscribe:fn=>{listeners.add(fn);return ()=>{listeners.delete(fn);};},publish:next=>{ms=next;for(const fn of listeners)fn(next);}};
}

