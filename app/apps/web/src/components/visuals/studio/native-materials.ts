import type { Part, Status } from "./model.ts";
type Color=[number,number,number];
const rgb=(n:number):Color=>[(n>>16)/255,((n>>8)&255)/255,(n&255)/255];
export const surfaces=[
 {base:rgb(0xc2bfb6),body:rgb(0xeae8e2),plate:rgb(0xfaf9f6),steel:rgb(0x969da0),socket:rgb(0x43505a),signal:rgb(0x697b85),grid:rgb(0xe5e3dc),shade:rgb(0xd9d8d2)},
 {base:rgb(0x111622),body:rgb(0x243049),plate:rgb(0x34435b),steel:rgb(0x808d9e),socket:rgb(0x101722),signal:rgb(0x566981),grid:rgb(0x232e3f),shade:rgb(0x080b10)}
] as const;
const semantic:Record<Exclude<Status,"idle">,Color>={active:rgb(0x10b981),warning:rgb(0xf59e0b),error:rgb(0xef4444),data:rgb(0x38bdf8)};
export const nativeColor=(role:Part["role"],status:Status,dark:boolean)=>role==="signal"&&status!=="idle"?semantic[status]:surfaces[dark?1:0][role];
/** Beveled footprint prism X/Z on the tabletop, Y up; untextured vertices are shared across every instance. */
export function nativePrism(circular=false):Float32Array {
 const q=.16;const ring=circular?Array.from({length:16},(_,i)=>[Math.cos(i*Math.PI/8),Math.sin(i*Math.PI/8)]):[[-1+q,-1],[1-q,-1],[1,-1+q],[1,1-q],[1-q,1],[-1+q,1],[-1,1-q],[-1,-1+q]];
 const data:number[]=[];
 for(const [i,a] of ring.entries()){const b=ring[(i+1)%ring.length]!;const dx=b[0]!-a[0]!,dz=b[1]!-a[1]!,length=Math.hypot(dx,dz);
  const n=[dz/length,0,-dx/length],a0=[a[0]!,-1,a[1]!],b0=[b[0]!,-1,b[1]!],a1=[a[0]!,1,a[1]!],b1=[b[0]!,1,b[1]!];
  for(const v of [a0,b0,b1,a0,b1,a1])data.push(...v,...n);
  for(const v of [[0,1,0],b1,a1])data.push(...v,0,1,0);
  for(const v of [[0,-1,0],a0,b0])data.push(...v,0,-1,0);
 }return new Float32Array(data);
}

